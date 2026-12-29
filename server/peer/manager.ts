import type { PeerRow } from "../db/repositories";
import type { GatewayPeerDescriptor } from "../../common/gateway";
import type { Runtime } from "../runtime";
import { hasScope, type ApiScope } from "../services/api-tokens";
import type { NodeIdentityService } from "../services/node-identity";
import {
    PEER_CAPABILITIES,
    parseStoredAddresses,
    parseStoredPeerScopes,
    normalizePeerCapabilities,
    validatePeerName,
    filterPeerListForUser,
    type LocalNodeInfo,
    type PeerInfo,
    type PeerService,
    type PeerStatus,
} from "../services/peers";
import { log } from "../log";
import type { ClientSession } from "../ws/session";
import type { RpcContext, RpcHandler } from "../ws/context";
import { stackHandlers } from "../ws/handlers/stacks";
import { gatewayHandlers } from "../ws/handlers/gateway";
import { gatewayAnnouncementHandlers } from "../ws/handlers/gateway-announcements";
import { certStoreHandlers } from "../ws/handlers/cert-store";
import { fileHandlers } from "../ws/handlers/files";
import { stackDataHandlers } from "../ws/handlers/stack-data";
import { stackImportHandlers } from "../ws/handlers/stack-import";
import { snapshotStoreHandlers } from "../ws/handlers/snapshot-store";
import { snapshotHandlers } from "../ws/handlers/snapshots";
import { migrationHandlers } from "../ws/handlers/migration";
import { terminalHandlers } from "../ws/handlers/terminals";
import { nodeInventoryHandlers } from "../ws/handlers/ops-inventory";
import { nodeOpsHandlers } from "../ws/handlers/ops";
import { nodePortsHandlers } from "../ws/handlers/ops-ports";
import { executeMcpToolForPeer, mcpToolScopeForPeer } from "../mcp/tools";
import { verifyGatewayPeerDescriptor } from "./crypto";
import { PeerSession } from "./session";
import { requiredPeerScope } from "./scopes";
import { normalizeWebSocketClose } from "./transport";
import { PeerTunnel, type PeerPublicIdentity, type PeerRpcFrame, type PeerTransport } from "./tunnel";

export interface PeerManagerOptions {
    peerService: PeerService;
    identity: NodeIdentityService;
}

/** Exponential backoff delays for failed dial rounds (capped, with jitter). */
export const PEER_DIAL_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000] as const;

const PEER_PING_TIMEOUT_MS = 5000;
const PEER_HANDSHAKE_TIMEOUT_MS = 10_000;
const PEER_LIST_DEBOUNCE_MS = 20;
/** Small delay before redialing after a ready tunnel closes, to avoid tight loops. */
const PEER_REDIAL_DELAY_MS = 250;
const PEER_WS_PATH = "/ws/peer";

export function peerBackoffDelay(attempt: number): number {
    const base = PEER_DIAL_BACKOFF_MS[Math.min(Math.max(attempt, 0), PEER_DIAL_BACKOFF_MS.length - 1)];
    const jitter = Math.floor(base * 0.1 * Math.random());
    return base + jitter;
}

/** Turn a stored base URL (or host:port) into the peer WebSocket endpoint URL. */
export function toPeerWebSocketUrl(base: string): string | null {
    const trimmed = base.trim();
    if (!trimmed) {
        return null;
    }
    let url: URL;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : "http://" + trimmed);
    } catch {
        return null;
    }
    let protocol: string;
    if (url.protocol === "http:") {
        protocol = "ws:";
    } else if (url.protocol === "https:") {
        protocol = "wss:";
    } else if (url.protocol === "ws:" || url.protocol === "wss:") {
        protocol = url.protocol;
    } else {
        return null;
    }
    if (!url.host) {
        return null;
    }
    const path = url.pathname.replace(/\/+$/, "");
    try {
        return new URL(protocol + "//" + url.host + path + PEER_WS_PATH).toString();
    } catch {
        return null;
    }
}

interface PendingCall {
    tunnel: PeerTunnel;
    onReply: (replyArgs: unknown[]) => void;
    timer?: ReturnType<typeof setTimeout>;
}

interface PendingPing {
    tunnel: PeerTunnel;
    startedAt: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (latencyMs: number) => void;
    reject: (error: Error) => void;
}

interface DialAttempt {
    tunnel?: PeerTunnel;
    close: () => void;
}

interface PeerState {
    peer: PeerRow;
    ready: PeerTunnel | null;
    session: PeerSession | null;
    tunnels: Set<PeerTunnel>;
    dialTimer?: ReturnType<typeof setTimeout>;
    dialing: boolean;
    attempting: boolean;
    attempts: number;
    stopped: boolean;
    attempt?: DialAttempt;
}

/**
 * Process-wide peer mesh manager: runs one encrypted persistent tunnel per
 * paired node (dialing outbound, accepting inbound), enforces peer scopes for
 * events received over tunnels and routes browser node calls to peers.
 */
export class PeerManager {
    private readonly peerService: PeerService;
    private readonly identity: NodeIdentityService;
    private readonly states = new Map<string, PeerState>();
    private readonly tunnels = new Set<PeerTunnel>();
    private readonly pendingCalls = new Map<number, PendingCall>();
    private readonly pendingPings = new Map<number, PendingPing>();
    private readonly pendingPushSessions = new Set<ClientSession>();
    private nextRequestId = 1;
    private localNodeIdCache = "";
    private gatewayDescriptor: GatewayPeerDescriptor | null = null;
    private started = false;
    private disposed = false;
    private pushTimer?: ReturnType<typeof setTimeout>;
    private pushAllSessions = false;

    constructor(
        private readonly runtime: Runtime,
        options: PeerManagerOptions,
    ) {
        this.peerService = options.peerService;
        this.identity = options.identity;
    }

    /** Node id of this instance, cached from the node identity. */
    get localNodeId(): string {
        if (!this.localNodeIdCache) {
            this.localNodeIdCache = this.identity.getLocalInfo().nodeId;
        }
        return this.localNodeIdCache;
    }

    start(): void {
        if (this.started || this.disposed) {
            return;
        }
        this.started = true;
        this.localNodeIdCache = this.identity.getLocalInfo().nodeId;
        void this.refreshLocalGatewayInfo().catch((error) => {
            log.debug("peer", "Failed to refresh local gateway descriptor: " + (error instanceof Error ? error.message : String(error)));
        });
        for (const row of this.peerService.list()) {
            const state = this.getOrCreateState(row);
            this.scheduleDial(state, 0);
        }
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.pushTimer) {
            clearTimeout(this.pushTimer);
            this.pushTimer = undefined;
        }
        this.pendingPushSessions.clear();
        this.pushAllSessions = false;

        for (const state of this.states.values()) {
            state.stopped = true;
            if (state.dialTimer) {
                clearTimeout(state.dialTimer);
                state.dialTimer = undefined;
            }
            if (state.attempt) {
                const attempt = state.attempt;
                state.attempt = undefined;
                attempt.close();
            }
        }
        for (const tunnel of Array.from(this.tunnels)) {
            try {
                tunnel.close(1001, "shutdown");
            } catch {
                // ignore
            }
        }
        this.tunnels.clear();
        for (const state of this.states.values()) {
            state.ready = null;
            state.session?.markDisconnected();
            state.session = null;
            state.tunnels.clear();
        }
        this.states.clear();
        this.rejectAllPending("Node disconnected");
    }

    // ------------------------------------------------------------------
    // Peer lifecycle
    // ------------------------------------------------------------------

    addPeer(peer: PeerRow): void {
        if (this.disposed) {
            return;
        }
        let state = this.states.get(peer.node_id);
        if (state) {
            state.peer = peer;
            state.stopped = false;
        } else {
            state = this.getOrCreateState(peer);
        }
        if (this.started) {
            this.scheduleDial(state, 0);
        }
        this.pushList();
    }

    removePeer(nodeId: string, options: { notifyPeer?: boolean } = {}): void {
        const state = this.states.get(nodeId);
        this.states.delete(nodeId);
        if (state) {
            state.stopped = true;
            if (state.dialTimer) {
                clearTimeout(state.dialTimer);
                state.dialTimer = undefined;
            }
            if (state.attempt) {
                const attempt = state.attempt;
                state.attempt = undefined;
                attempt.close();
            }
            const tunnels = new Set<PeerTunnel>(state.tunnels);
            if (state.ready) {
                tunnels.add(state.ready);
                if (options.notifyPeer) {
                    try {
                        state.ready.sendFrame({ t: "revoke" });
                    } catch {
                        // best effort: the tunnel may already be gone
                    }
                }
            }
            state.session?.markDisconnected();
            state.session = null;
            state.ready = null;
            for (const tunnel of tunnels) {
                try {
                    tunnel.close(1000, "revoked");
                } catch {
                    // ignore
                }
            }
        }
        try {
            this.peerService.remove(nodeId);
        } catch (error) {
            log.error("peer", "Failed to remove peer: " + (error instanceof Error ? error.message : String(error)));
        }
        try {
            // Drop per-user instance grants and stack tags that referenced the
            // revoked peer so they cannot resurface if the node is re-paired.
            this.runtime.accessControl?.cleanupEndpoint(nodeId);
        } catch (error) {
            log.error("peer", "Failed to clean access grants: " + (error instanceof Error ? error.message : String(error)));
        }
        try {
            this.runtime.terminalService.leaveAllSink("peer:" + nodeId);
        } catch (error) {
            log.debug("peer", "Failed to clean terminal sinks: " + (error instanceof Error ? error.message : String(error)));
        }
        if (!this.disposed) {
            this.pushList();
        }
    }

    updatePeer(nodeId: string, patch: { name?: string; scopes?: ApiScope[] }): PeerInfo {
        const row = this.peerService.update(nodeId, patch);
        const state = this.states.get(nodeId);
        if (state) {
            state.peer = row;
        }
        this.pushList();
        return this.peerService.toInfo(row, this.getStatus(nodeId), this.getVersion(nodeId));
    }

    /** Refresh a peer row after discovery updated its candidate addresses and dial it soon. */
    notifyPeerAddressesChanged(nodeId: string): void {
        const row = this.peerService.get(nodeId);
        const state = this.states.get(nodeId);
        if (!row || !state) {
            return;
        }
        state.peer = row;
        if (this.started && !this.disposed && !state.stopped && !state.ready) {
            state.attempts = 0;
            if (state.dialTimer) {
                clearTimeout(state.dialTimer);
                state.dialTimer = undefined;
            }
            if (!state.dialing) {
                this.scheduleDial(state, 250);
            }
        }
        this.pushList();
    }

    getStatus(nodeId: string): PeerStatus {
        const state = this.states.get(nodeId);
        if (state?.ready?.isReady()) {
            return "online";
        }
        if (state && (state.attempting || state.dialing)) {
            return "connecting";
        }
        return "offline";
    }

    getVersion(nodeId: string): string | null {
        const state = this.states.get(nodeId);
        if (state) {
            return state.peer.remote_version;
        }
        return this.peerService.get(nodeId)?.remote_version ?? null;
    }

    hasPeer(nodeId: string): boolean {
        return this.states.has(nodeId);
    }

    listPayload(): { local: LocalNodeInfo; peers: PeerInfo[] } {
        return {
            local: this.identity.getLocalInfo(),
            peers: this.peerService.listInfos((nodeId) => ({ status: this.getStatus(nodeId), version: this.getVersion(nodeId) })),
        };
    }

    /** Push `peerList` to the given browser sessions (or all logged-in ones), debounced. */
    pushList(sessions?: ClientSession[]): void {
        if (this.disposed) {
            return;
        }
        if (sessions && sessions.length > 0) {
            for (const session of sessions) {
                this.pendingPushSessions.add(session);
            }
        } else {
            this.pushAllSessions = true;
        }
        if (this.pushTimer) {
            return;
        }
        this.pushTimer = setTimeout(() => {
            this.pushTimer = undefined;
            this.flushPeerList();
        }, PEER_LIST_DEBOUNCE_MS);
        this.pushTimer.unref?.();
    }

    private flushPeerList(): void {
        const targets: ClientSession[] = [];
        if (this.pushAllSessions) {
            for (const session of this.runtime.sessions.values()) {
                if (session.userID) {
                    targets.push(session);
                }
            }
        } else {
            for (const session of this.pendingPushSessions) {
                targets.push(session);
            }
        }
        this.pushAllSessions = false;
        this.pendingPushSessions.clear();
        if (targets.length === 0) {
            return;
        }
        const basePayload = this.listPayload();
        for (const session of targets) {
            try {
                const payload = filterPeerListForUser(basePayload, this.runtime.authz, session.userID);
                session.sendEvent("peerList", { ok: true, ...payload });
            } catch (error) {
                log.debug("peer", "Failed to push peer list: " + (error instanceof Error ? error.message : String(error)));
            }
        }
    }

    // ------------------------------------------------------------------
    // Stack list push to online peers
    // ------------------------------------------------------------------

    hasReadyPeerWithScope(scope: ApiScope): boolean {
        for (const state of this.states.values()) {
            if (!state.ready?.isReady()) {
                continue;
            }
            if (hasScope(this.scopesOf(state.peer), scope)) {
                return true;
            }
        }
        return false;
    }

    /** Push our stack list (endpoint = local node id) to every online peer with read scope. */
    pushStackList(stackList: Record<string, object>): void {
        const args = [{ ok: true, stackList, endpoint: this.localNodeId }];
        for (const state of this.states.values()) {
            if (!state.ready?.isReady()) {
                continue;
            }
            if (!hasScope(this.scopesOf(state.peer), "read")) {
                continue;
            }
            state.ready.sendFrame({ t: "agentEvent", event: "stackList", args });
        }
    }

    /** Send our local info frame to every ready peer (e.g. after a local rename). */
    pushInfo(): void {
        for (const state of this.states.values()) {
            if (state.ready?.isReady()) {
                this.sendInfoFrame(state.ready);
            }
        }
    }

    // ------------------------------------------------------------------
    // Remote calls and control frames
    // ------------------------------------------------------------------

    call(peerNodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void, timeoutMs?: number): void {
        const tunnel = this.states.get(peerNodeId)?.ready;
        if (!tunnel || !tunnel.isReady()) {
            this.replyAsync(onReply, [{ ok: false, msg: "Node is offline" }]);
            return;
        }
        const id = this.nextRequestId++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (typeof timeoutMs === "number" && timeoutMs > 0) {
            timer = setTimeout(() => {
                if (!this.pendingCalls.has(id)) {
                    return;
                }
                this.pendingCalls.delete(id);
                this.replyAsync(onReply, [{ ok: false, msg: "Node call timed out" }]);
            }, timeoutMs);
            timer.unref?.();
        }
        this.pendingCalls.set(id, { tunnel, onReply, timer });
        if (!tunnel.sendFrame({ t: "call", id, event, args })) {
            if (timer) {
                clearTimeout(timer);
            }
            this.pendingCalls.delete(id);
            this.replyAsync(onReply, [{ ok: false, msg: "Node is offline" }]);
        }
    }

    /** ALL_ENDPOINTS: a fire-and-forget call to every ready peer. */
    broadcast(event: string, args: unknown[]): void {
        for (const state of this.states.values()) {
            const tunnel = state.ready;
            if (!tunnel || !tunnel.isReady()) {
                continue;
            }
            const id = this.nextRequestId++;
            tunnel.sendFrame({ t: "call", id, event, args });
        }
    }

    ping(nodeId: string): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            const tunnel = this.states.get(nodeId)?.ready;
            if (!tunnel || !tunnel.isReady()) {
                reject(new Error("Node is offline"));
                return;
            }
            const id = this.nextRequestId++;
            const timer = setTimeout(() => {
                this.pendingPings.delete(id);
                reject(new Error("Ping timed out"));
            }, PEER_PING_TIMEOUT_MS);
            timer.unref?.();
            this.pendingPings.set(id, { tunnel, startedAt: Date.now(), timer, resolve, reject });
            if (!tunnel.sendFrame({ t: "ping", id })) {
                clearTimeout(timer);
                this.pendingPings.delete(id);
                reject(new Error("Node is offline"));
            }
        });
    }

    /** Create a responder tunnel for an inbound `/ws/peer` connection. */
    acceptInbound(transport: PeerTransport): PeerTunnel {
        const local = this.identity.getLocalPeerIdentity();
        let tunnel!: PeerTunnel;
        tunnel = new PeerTunnel({
            transport,
            local,
            responder: {
                resolvePeer: (nodeId: string) => {
                    const state = this.states.get(nodeId);
                    const existing = state?.ready;
                    // The peer is trying to replace a preferred outbound tunnel we
                    // already hold: fail the handshake early so the dialer backs off
                    // instead of reaching ready and being closed as replaced.
                    if (existing?.isReady() && existing.role === "initiator" && this.localNodeId < nodeId) {
                        log.debug("peer", "Rejecting inbound tunnel from " + nodeId + ": preferred outbound tunnel is ready");
                        return undefined;
                    }
                    const row = this.peerService.get(nodeId) ?? state?.peer;
                    if (!row) {
                        return undefined;
                    }
                    return { nodeId: row.node_id, edPublicKey: row.ed_public_key, xPublicKey: row.x_public_key };
                },
            },
            onReady: (peer) => {
                this.handleTunnelReady(tunnel, peer);
            },
            onFrame: (frame) => {
                const nodeId = tunnel.peer?.nodeId;
                if (nodeId) {
                    this.handleTunnelFrame(tunnel, nodeId, frame);
                }
            },
            onClose: () => {
                this.handleTunnelClose(tunnel, tunnel.peer?.nodeId ?? null);
            },
            handshakeTimeoutMs: PEER_HANDSHAKE_TIMEOUT_MS,
        });
        this.tunnels.add(tunnel);
        tunnel.start();
        return tunnel;
    }

    // ------------------------------------------------------------------
    // Tunnel callbacks
    // ------------------------------------------------------------------

    private handleTunnelReady(tunnel: PeerTunnel, peer: PeerPublicIdentity): void {
        if (this.disposed) {
            tunnel.close(1001, "shutdown");
            return;
        }
        const nodeId = peer.nodeId;
        const row = this.peerService.get(nodeId) ?? this.states.get(nodeId)?.peer;
        if (!row) {
            log.warn("peer", "Rejecting tunnel from unknown peer: " + nodeId);
            tunnel.close(1008, "unknown-peer");
            return;
        }
        const state = this.getOrCreateState(row);
        state.tunnels.add(tunnel);
        if (state.dialTimer) {
            clearTimeout(state.dialTimer);
            state.dialTimer = undefined;
        }
        const existing = state.ready;
        if (existing && existing !== tunnel) {
            if (!this.isPreferredTunnel(tunnel, existing, nodeId)) {
                log.debug("peer", "Closing replaced tunnel for " + nodeId);
                tunnel.close(1000, "replaced");
                return;
            }
        }
        state.session?.markDisconnected();
        state.ready = tunnel;
        state.session = new PeerSession(this.runtime, nodeId, (frame) => {
            tunnel.sendFrame(frame);
        });
        state.attempting = false;
        state.attempts = 0;
        if (existing && existing !== tunnel) {
            existing.close(1000, "replaced");
        }
        log.info("peer", "Peer connected: " + nodeId);
        this.sendInfoFrame(tunnel);
        this.touchPeer(nodeId);
        this.pushList();
        this.requestStackRefresh();
        this.notifyGatewayPeerReady(nodeId);
        try {
            this.runtime.certStore?.handlePeerReady(nodeId);
        } catch (error) {
            log.debug("peer", "Certificate store peer-ready hook failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private handleTunnelClose(tunnel: PeerTunnel, peerNodeId: string | null): void {
        this.tunnels.delete(tunnel);
        this.rejectTunnelPending(tunnel);
        if (!peerNodeId) {
            return;
        }
        const state = this.states.get(peerNodeId);
        if (!state) {
            return;
        }
        state.tunnels.delete(tunnel);
        if (state.attempt?.tunnel === tunnel) {
            state.attempt = undefined;
        }
        if (state.ready !== tunnel) {
            return;
        }
        state.ready = null;
        state.session?.markDisconnected();
        state.session = null;
        if (this.disposed) {
            return;
        }
        try {
            this.runtime.terminalService.leaveAllSink("peer:" + peerNodeId);
        } catch (error) {
            log.debug("peer", "Failed to clean terminal sinks: " + (error instanceof Error ? error.message : String(error)));
        }
        if (!state.stopped) {
            this.scheduleDial(state, PEER_REDIAL_DELAY_MS);
        }
        log.info("peer", "Peer disconnected: " + peerNodeId);
        this.pushList();
        this.notifyGatewayPeerOffline(peerNodeId);
    }

    private handleTunnelFrame(tunnel: PeerTunnel, peerNodeId: string, frame: PeerRpcFrame): void {
        switch (frame.t) {
            case "call":
                void this.handlePeerCall(tunnel, peerNodeId, frame);
                return;
            case "ack":
                this.handleAck(tunnel, frame);
                return;
            case "agentEvent":
                this.forwardPeerEvent(frame, true, peerNodeId);
                return;
            case "event":
                this.forwardPeerEvent(frame, false, peerNodeId);
                return;
            case "info":
                this.handleInfo(peerNodeId, frame);
                return;
            case "revoke":
                log.info("peer", "Peer revoked this node: " + peerNodeId);
                this.removePeer(peerNodeId, { notifyPeer: false });
                return;
            case "ping":
                if (typeof frame.id === "number") {
                    tunnel.sendFrame({ t: "pong", id: frame.id });
                }
                return;
            case "pong":
                this.handlePong(tunnel, frame);
                return;
            default:
                log.debug("peer", "Ignoring unknown peer frame type: " + String(frame.t));
        }
    }

    private async handlePeerCall(tunnel: PeerTunnel, peerNodeId: string, frame: PeerRpcFrame): Promise<void> {
        const id = frame.id;
        if (typeof id !== "number") {
            return;
        }
        const sendAck = (ackArgs: unknown[]) => {
            tunnel.sendFrame({ t: "ack", id, args: ackArgs });
        };
        const event = frame.event;
        if (typeof event !== "string") {
            sendAck([{ ok: false, msg: "Invalid event" }]);
            return;
        }
        const args = Array.isArray(frame.args) ? frame.args : [];
        let required: ApiScope | undefined;
        let mcpToolName: string | null = null;
        if (event === "mcpCall") {
            const candidate = args[0];
            if (typeof candidate !== "string" || candidate.length === 0) {
                sendAck([{ ok: false, msg: "MCP tool name is required" }]);
                return;
            }
            required = mcpToolScopeForPeer(candidate);
            mcpToolName = candidate;
        } else {
            required = requiredPeerScope(event);
        }
        if (!required) {
            log.warn("peer", "Denied peer event " + event + " from " + peerNodeId + ": not allowed");
            sendAck([
                {
                    ok: false,
                    msg: mcpToolName ? "Tool not allowed over peer tunnel: " + mcpToolName : "Event not allowed over peer tunnel: " + event,
                },
            ]);
            return;
        }
        const row = this.states.get(peerNodeId)?.peer ?? this.peerService.get(peerNodeId);
        if (!row || !hasScope(this.scopesOf(row), required)) {
            log.warn("peer", "Denied peer event " + event + " from " + peerNodeId + ": missing scope " + required);
            sendAck([{ ok: false, msg: "Peer lacks required scope: " + required }]);
            return;
        }
        if (mcpToolName) {
            const result = await executeMcpToolForPeer(this.runtime, mcpToolName, args[1]);
            sendAck([result]);
            return;
        }
        const handler: RpcHandler | undefined =
            stackHandlers[event] ??
            gatewayHandlers[event] ??
            gatewayAnnouncementHandlers[event] ??
            certStoreHandlers[event] ??
            fileHandlers[event] ??
            stackDataHandlers[event] ??
            stackImportHandlers[event] ??
            snapshotStoreHandlers[event] ??
            snapshotHandlers[event] ??
            migrationHandlers[event] ??
            terminalHandlers[event] ??
            nodeInventoryHandlers[event] ??
            nodePortsHandlers[event] ??
            nodeOpsHandlers[event];
        if (!handler) {
            sendAck([{ ok: false, msg: "Event not allowed over peer tunnel: " + event }]);
            return;
        }
        const state = this.states.get(peerNodeId);
        const session =
            state && state.ready === tunnel && state.session
                ? state.session
                : new PeerSession(this.runtime, peerNodeId, (replyFrame) => {
                      tunnel.sendFrame(replyFrame);
                  });
        const context: RpcContext = { runtime: this.runtime, session };
        let replied = false;
        const reply = (...ackArgs: unknown[]) => {
            if (replied) {
                return;
            }
            replied = true;
            sendAck(ackArgs);
        };
        try {
            await handler(context, args, reply);
            if (!replied) {
                reply();
            }
        } catch (error) {
            log.error(
                "peer",
                "Peer event " + event + " from " + peerNodeId + " failed: " + (error instanceof Error ? error.message : String(error)),
            );
            if (!replied) {
                reply({ ok: false, msg: error instanceof Error ? error.message : "Event failed" });
            }
        }
    }

    private handleAck(tunnel: PeerTunnel, frame: PeerRpcFrame): void {
        const id = frame.id;
        if (typeof id !== "number") {
            return;
        }
        const pending = this.pendingCalls.get(id);
        if (!pending || pending.tunnel !== tunnel) {
            return;
        }
        this.pendingCalls.delete(id);
        if (pending.timer) {
            clearTimeout(pending.timer);
        }
        const replyArgs = Array.isArray(frame.args) ? frame.args : [];
        try {
            pending.onReply(replyArgs);
        } catch (error) {
            log.error("peer", "Peer call callback failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private forwardPeerEvent(frame: PeerRpcFrame, agentEvent: boolean, peerNodeId: string): void {
        const event = frame.event;
        if (typeof event !== "string") {
            return;
        }
        const args = Array.isArray(frame.args) ? frame.args : [];
        for (const session of Array.from(this.runtime.sessions.values())) {
            if (!session.userID) {
                continue;
            }
            if (agentEvent && !this.canDeliverPeerAgentEvent(session, peerNodeId, event, args)) {
                continue;
            }
            try {
                if (agentEvent) {
                    session.sendAgentEvent(event, ...args);
                } else {
                    session.sendEvent(event, ...args);
                }
            } catch (error) {
                log.debug("peer", "Failed to forward peer event: " + (error instanceof Error ? error.message : String(error)));
            }
        }
    }

    /**
     * Peer terminal output is only for users who may manage the owning stack
     * on the peer instance. Stack lists are still filtered by ClientSession,
     * which injects tags and applies the same instance/tag grants.
     */
    private canDeliverPeerAgentEvent(session: ClientSession, peerNodeId: string, event: string, args: unknown[]): boolean {
        if (event === "stackList") {
            return true;
        }
        const authz = this.runtime.authz;
        const user = authz.findActiveUser(session.userID);
        if (!user) {
            return false;
        }
        if (user.role === "admin") {
            return true;
        }
        if (!authz.canAccessInstance(user, peerNodeId)) {
            return false;
        }
        if (event === "terminalWrite" || event === "terminalExit") {
            const terminalName = args[0];
            if (typeof terminalName !== "string") {
                return false;
            }
            const context = this.runtime.getTerminalStack(terminalName);
            if (!context || context.endpoint !== peerNodeId) {
                return false;
            }
            return authz.canManageStack(user, context.endpoint, context.stackName);
        }
        // Only stackList and terminal events are produced by the stack/terminal
        // peer handlers today; fail closed for anything else.
        return false;
    }

    private handleInfo(peerNodeId: string, frame: PeerRpcFrame): void {
        const version = typeof frame.version === "string" ? frame.version : null;
        this.touchPeer(peerNodeId, version);
        try {
            const row = this.peerService.applyRemoteCapabilities(peerNodeId, normalizePeerCapabilities(frame.capabilities));
            if (row) {
                const state = this.states.get(peerNodeId);
                if (state) {
                    state.peer = row;
                }
            }
        } catch (error) {
            log.warn(
                "peer",
                "Ignoring invalid remote capabilities from " + peerNodeId + ": " + (error instanceof Error ? error.message : String(error)),
            );
        }
        this.applyRemoteGatewayDescriptor(peerNodeId, frame.gateway);
        if (typeof frame.name === "string") {
            try {
                const remoteName = validatePeerName(frame.name);
                const row = this.peerService.applyRemoteName(peerNodeId, remoteName);
                if (row) {
                    const state = this.states.get(peerNodeId);
                    if (state) {
                        state.peer = row;
                    }
                }
            } catch (error) {
                log.warn(
                    "peer",
                    "Ignoring invalid remote name from " + peerNodeId + ": " + (error instanceof Error ? error.message : String(error)),
                );
            }
        }
        this.pushList();
        this.notifyGatewayPeerChanged(peerNodeId);
    }

    private handlePong(tunnel: PeerTunnel, frame: PeerRpcFrame): void {
        const id = frame.id;
        if (typeof id !== "number") {
            return;
        }
        const pending = this.pendingPings.get(id);
        if (!pending || pending.tunnel !== tunnel) {
            return;
        }
        this.pendingPings.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(Math.max(0, Date.now() - pending.startedAt));
    }

    // ------------------------------------------------------------------
    // Dialing
    // ------------------------------------------------------------------

    private getOrCreateState(row: PeerRow): PeerState {
        let state = this.states.get(row.node_id);
        if (!state) {
            state = {
                peer: row,
                ready: null,
                session: null,
                tunnels: new Set(),
                dialing: false,
                attempting: false,
                attempts: 0,
                stopped: false,
            };
            this.states.set(row.node_id, state);
        } else {
            state.peer = row;
            state.stopped = false;
        }
        return state;
    }

    private scheduleDial(state: PeerState, delayMs: number): void {
        if (this.disposed || state.stopped || state.ready || state.dialTimer) {
            return;
        }
        if (this.dialUrls(state.peer).length === 0) {
            return;
        }
        state.dialTimer = setTimeout(() => {
            state.dialTimer = undefined;
            void this.dialLoop(state).catch((error) => {
                log.error("peer", "Dial loop failed: " + (error instanceof Error ? error.message : String(error)));
            });
        }, delayMs);
        state.dialTimer.unref?.();
    }

    private dialUrls(peer: PeerRow): string[] {
        const candidates: string[] = [];
        if (peer.url) {
            candidates.push(peer.url);
        }
        try {
            candidates.push(...parseStoredAddresses(peer.addresses));
        } catch {
            // ignore malformed stored addresses
        }
        const urls: string[] = [];
        for (const candidate of candidates) {
            const url = toPeerWebSocketUrl(candidate);
            if (url && !urls.includes(url)) {
                urls.push(url);
            }
        }
        return urls;
    }

    private async dialLoop(state: PeerState): Promise<void> {
        if (this.disposed || state.stopped || state.ready || state.dialing) {
            return;
        }
        state.dialing = true;
        try {
            let ready = false;
            const urls = this.dialUrls(state.peer);
            for (const url of urls) {
                if (this.disposed || state.stopped || state.ready) {
                    break;
                }
                const result = await this.tryDial(state, url);
                if (result === "ready") {
                    ready = true;
                    break;
                }
            }
            if (this.disposed || state.stopped || ready || state.ready) {
                return;
            }
            const delay = peerBackoffDelay(state.attempts);
            state.attempts += 1;
            this.pushList();
            this.scheduleDial(state, delay);
        } finally {
            state.dialing = false;
            state.attempting = false;
            if (!this.disposed && !state.stopped && !state.ready && !state.dialTimer) {
                this.scheduleDial(state, PEER_REDIAL_DELAY_MS);
            }
        }
    }

    private tryDial(state: PeerState, url: string): Promise<"ready" | "failed"> {
        return new Promise((resolve) => {
            if (this.disposed || state.stopped) {
                resolve("failed");
                return;
            }
            const WebSocketCtor = globalThis.WebSocket;
            if (typeof WebSocketCtor !== "function") {
                resolve("failed");
                return;
            }
            let settled = false;
            let tunnel: PeerTunnel | undefined;
            let ws: WebSocket | undefined;
            const attempt: DialAttempt = {
                close: () => {
                    try {
                        tunnel?.close(1000, "cancelled");
                    } catch {
                        // ignore
                    }
                    try {
                        ws?.close(1000, "cancelled");
                    } catch {
                        // ignore
                    }
                },
            };
            const finish = (result: "ready" | "failed") => {
                if (settled) {
                    return;
                }
                settled = true;
                if (state.attempt === attempt) {
                    state.attempt = undefined;
                }
                if (state.attempting) {
                    state.attempting = false;
                    this.pushList();
                }
                resolve(result);
            };
            try {
                ws = new WebSocketCtor(url);
            } catch {
                finish("failed");
                return;
            }
            const wsRef = ws;
            state.attempt = attempt;
            state.attempting = true;
            this.pushList();
            wsRef.addEventListener("open", () => {
                if (settled) {
                    try {
                        wsRef.close();
                    } catch {
                        // ignore
                    }
                    return;
                }
                if (this.disposed || state.stopped || state.ready) {
                    try {
                        wsRef.close();
                    } catch {
                        // ignore
                    }
                    finish("failed");
                    return;
                }
                const transport: PeerTransport = {
                    send: (text: string) => {
                        try {
                            if (wsRef.readyState === 1) {
                                wsRef.send(text);
                            }
                        } catch {
                            // the tunnel observes the transport close
                        }
                    },
                    close: (code?: number, reason?: string) => {
                        const safe = normalizeWebSocketClose(code, reason);
                        try {
                            wsRef.close(safe.code, safe.reason);
                        } catch {
                            // ignore
                        }
                    },
                };
                let nodeId = state.peer.node_id;
                const pinned: PeerPublicIdentity = {
                    nodeId,
                    edPublicKey: state.peer.ed_public_key,
                    xPublicKey: state.peer.x_public_key,
                };
                tunnel = new PeerTunnel({
                    transport,
                    local: this.identity.getLocalPeerIdentity(),
                    initiator: { peer: pinned },
                    onReady: (readyPeer) => {
                        if (!tunnel) {
                            return;
                        }
                        nodeId = readyPeer.nodeId;
                        this.handleTunnelReady(tunnel, readyPeer);
                        if (state.ready === tunnel) {
                            finish("ready");
                        }
                    },
                    onFrame: (frame) => {
                        if (tunnel) {
                            this.handleTunnelFrame(tunnel, nodeId, frame);
                        }
                    },
                    onClose: () => {
                        if (tunnel) {
                            this.handleTunnelClose(tunnel, nodeId);
                        }
                        finish("failed");
                    },
                    handshakeTimeoutMs: PEER_HANDSHAKE_TIMEOUT_MS,
                });
                attempt.tunnel = tunnel;
                this.tunnels.add(tunnel);
                tunnel.start();
            });
            wsRef.addEventListener("message", (event) => {
                if (tunnel) {
                    tunnel.handleMessage((event as { data?: unknown }).data);
                }
            });
            wsRef.addEventListener("error", () => {
                if (tunnel) {
                    tunnel.close(1000, "transport-error");
                } else {
                    try {
                        wsRef.close();
                    } catch {
                        // ignore
                    }
                    finish("failed");
                }
            });
            wsRef.addEventListener("close", () => {
                if (tunnel) {
                    tunnel.close(1000, "transport-closed");
                }
                finish("failed");
            });
        });
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private isPreferredTunnel(candidate: PeerTunnel, existing: PeerTunnel, peerNodeId: string): boolean {
        const candidateInitiator = candidate.role === "initiator" ? this.localNodeId : peerNodeId;
        const existingInitiator = existing.role === "initiator" ? this.localNodeId : peerNodeId;
        if (candidateInitiator === existingInitiator) {
            // Two inbound tunnels from the same peer: keep the newer reconnect.
            // Two outbound attempts from this node: keep the existing one.
            return candidate.role === "responder";
        }
        return candidateInitiator < existingInitiator;
    }

    private scopesOf(row: PeerRow): ApiScope[] {
        try {
            return parseStoredPeerScopes(row.scopes);
        } catch {
            return [];
        }
    }

    private sendInfoFrame(tunnel: PeerTunnel): void {
        try {
            const local = this.identity.getLocalInfo();
            tunnel.sendFrame({
                t: "info",
                name: local.name,
                version: this.runtime.packageVersion,
                url: local.url,
                capabilities: [...PEER_CAPABILITIES],
                ...(this.gatewayDescriptor ? { gateway: this.gatewayDescriptor } : {}),
            });
        } catch (error) {
            log.error("peer", "Failed to send peer info: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    /**
     * Recompute the local gateway data plane descriptor and push a fresh info
     * frame to every ready peer when it changed (rotation or port allocation).
     */
    async refreshLocalGatewayInfo(): Promise<void> {
        const gateway = this.runtime.gateway;
        if (!gateway || typeof gateway.getLocalGatewayDescriptor !== "function") {
            return;
        }
        let descriptor: GatewayPeerDescriptor | null = null;
        try {
            descriptor = await gateway.getLocalGatewayDescriptor();
        } catch (error) {
            log.debug("peer", "Failed to compute local gateway descriptor: " + (error instanceof Error ? error.message : String(error)));
            return;
        }
        if (this.disposed) {
            return;
        }
        if (JSON.stringify(descriptor) === JSON.stringify(this.gatewayDescriptor)) {
            return;
        }
        this.gatewayDescriptor = descriptor;
        for (const state of this.states.values()) {
            if (state.ready) {
                this.sendInfoFrame(state.ready);
            }
        }
        if (typeof gateway.requestReconcile === "function") {
            gateway.requestReconcile("gateway-descriptor");
        }
    }

    private notifyGatewayPeerReady(nodeId: string): void {
        try {
            const gateway = this.runtime.gateway;
            if (gateway && typeof gateway.handlePeerReady === "function") {
                gateway.handlePeerReady(nodeId);
            }
        } catch (error) {
            log.debug("peer", "Gateway peer-ready hook failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private notifyGatewayPeerOffline(nodeId: string): void {
        try {
            const gateway = this.runtime.gateway;
            if (gateway && typeof gateway.handlePeerOffline === "function") {
                gateway.handlePeerOffline(nodeId);
            }
        } catch (error) {
            log.debug("peer", "Gateway peer-offline hook failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private notifyGatewayPeerChanged(nodeId: string): void {
        try {
            const gateway = this.runtime.gateway;
            if (gateway && typeof gateway.handlePeerChanged === "function") {
                gateway.handlePeerChanged(nodeId);
            }
        } catch (error) {
            log.debug("peer", "Gateway peer-changed hook failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private applyRemoteGatewayDescriptor(peerNodeId: string, raw: unknown): void {
        const row = this.peerService.get(peerNodeId);
        if (!row) {
            return;
        }
        let descriptor: GatewayPeerDescriptor | null = null;
        if (raw !== undefined && raw !== null) {
            const verified = verifyGatewayPeerDescriptor(raw, {
                expectedNodeId: peerNodeId,
                identityEdPublicKey: row.ed_public_key,
            });
            if (verified.ok) {
                descriptor = verified.descriptor;
            } else {
                log.debug("peer", "Ignoring invalid gateway descriptor from " + peerNodeId + ": " + (verified.reason ?? "invalid"));
            }
        }
        try {
            const updated = this.peerService.applyRemoteGatewayDescriptor(peerNodeId, descriptor);
            if (updated) {
                const state = this.states.get(peerNodeId);
                if (state) {
                    state.peer = updated;
                }
            }
        } catch (error) {
            log.warn(
                "peer",
                "Ignoring gateway descriptor from " + peerNodeId + ": " + (error instanceof Error ? error.message : String(error)),
            );
        }
    }

    private touchPeer(nodeId: string, version?: string | null): void {
        const state = this.states.get(nodeId);
        const row = state?.peer ?? this.peerService.get(nodeId);
        if (!row) {
            return;
        }
        const nextVersion = version === undefined ? row.remote_version : version;
        const lastSeenAt = new Date().toISOString();
        try {
            this.peerService.touch(nodeId, { version: nextVersion, lastSeenAt });
        } catch (error) {
            log.error("peer", "Failed to update peer last seen: " + (error instanceof Error ? error.message : String(error)));
        }
        if (state) {
            state.peer = { ...row, remote_version: nextVersion, last_seen_at: lastSeenAt };
        }
    }

    private requestStackRefresh(): void {
        if (typeof this.runtime.sendStackList !== "function") {
            return;
        }
        try {
            void Promise.resolve(this.runtime.sendStackList()).catch((error) => {
                log.error("peer", "Failed to push stack list: " + (error instanceof Error ? error.message : String(error)));
            });
        } catch (error) {
            log.error("peer", "Failed to push stack list: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private replyAsync(onReply: (replyArgs: unknown[]) => void, replyArgs: unknown[]): void {
        queueMicrotask(() => {
            try {
                onReply(replyArgs);
            } catch (error) {
                log.error("peer", "Peer call callback failed: " + (error instanceof Error ? error.message : String(error)));
            }
        });
    }

    private rejectTunnelPending(tunnel: PeerTunnel): void {
        for (const [id, pending] of this.pendingCalls) {
            if (pending.tunnel !== tunnel) {
                continue;
            }
            this.pendingCalls.delete(id);
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            try {
                pending.onReply([{ ok: false, msg: "Node disconnected" }]);
            } catch (error) {
                log.error("peer", "Peer call callback failed: " + (error instanceof Error ? error.message : String(error)));
            }
        }
        for (const [id, pending] of this.pendingPings) {
            if (pending.tunnel !== tunnel) {
                continue;
            }
            this.pendingPings.delete(id);
            clearTimeout(pending.timer);
            try {
                pending.reject(new Error("Node disconnected"));
            } catch {
                // ignore
            }
        }
    }

    private rejectAllPending(message: string): void {
        for (const [id, pending] of this.pendingCalls) {
            this.pendingCalls.delete(id);
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            try {
                pending.onReply([{ ok: false, msg: message }]);
            } catch {
                // ignore
            }
        }
        for (const [id, pending] of this.pendingPings) {
            this.pendingPings.delete(id);
            clearTimeout(pending.timer);
            try {
                pending.reject(new Error(message));
            } catch {
                // ignore
            }
        }
    }
}
