import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayPeerDescriptor } from "../../common/gateway";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import type { ApiScope } from "../services/api-tokens";
import type { NodeIdentityService } from "../services/node-identity";
import {
    PEER_CAPABILITY_MOVE_V2,
    PEER_CAPABILITIES,
    parseStoredPeerCapabilities,
    parseStoredPeerScopes,
    type LocalNodeInfo,
    type PeerInfo,
    type PeerService,
    type PeerStatus,
} from "../services/peers";
import type { ClientSession } from "../ws/session";
import { stackHandlers } from "../ws/handlers/stacks";
import { fileHandlers } from "../ws/handlers/files";
import { stackDataHandlers } from "../ws/handlers/stack-data";
import { stackImportHandlers } from "../ws/handlers/stack-import";
import { snapshotStoreHandlers } from "../ws/handlers/snapshot-store";
import { snapshotHandlers } from "../ws/handlers/snapshots";
import { migrationHandlers } from "../ws/handlers/migration";
import { terminalHandlers } from "../ws/handlers/terminals";
import { nodeInventoryHandlers } from "../ws/handlers/ops-inventory";
import { nodePortsHandlers } from "../ws/handlers/ops-ports";
import { nodeOpsHandlers } from "../ws/handlers/ops";
import { gatewayAnnouncementHandlers } from "../ws/handlers/gateway-announcements";
import { certStoreHandlers } from "../ws/handlers/cert-store";
import { generateNodeKeys, issueGatewayCredential, type LocalPeerIdentity, type NodeKeyPair } from "./crypto";
import { PeerManager, peerBackoffDelay, toPeerWebSocketUrl } from "./manager";
import { PeerSession } from "./session";
import { PEER_DEFAULT_SCOPES, PEER_EVENT_SCOPES, requiredPeerScope } from "./scopes";
import { createMemoryTransportPair, PeerTunnel, type PeerRpcFrame, type PeerTunnelCloseInfo, type PeerTransport } from "./tunnel";

const NOW = "2026-01-01T00:00:00.000Z";
const ALL_SCOPES: ApiScope[] = ["read", "write", "admin"];

const managers: PeerManager[] = [];
const rawTunnels: PeerTunnel[] = [];

interface FakeIdentity {
    info: LocalNodeInfo;
    keys: NodeKeyPair;
    getIdentity(): { node_id: string; name: string; url: string | null };
    getLocalInfo(): LocalNodeInfo;
    getLocalPeerIdentity(): LocalPeerIdentity;
    updateName(name: string): void;
    setUrl(url: string): void;
}

function makeIdentity(nodeId: string, name: string): FakeIdentity {
    const keys = generateNodeKeys();
    const info: LocalNodeInfo = { nodeId, name, url: null, fingerprint: "FP-" + nodeId };
    return {
        info,
        keys,
        getIdentity: () => ({ node_id: nodeId, name: info.name, url: info.url }),
        getLocalInfo: () => ({ ...info }),
        getLocalPeerIdentity: () => ({
            nodeId,
            edPublicKey: keys.edPublicKey,
            xPublicKey: keys.xPublicKey,
            edPrivateKey: keys.edPrivateKey,
            xPrivateKey: keys.xPrivateKey,
        }),
        updateName: (value: string) => {
            info.name = value;
        },
        setUrl: (value: string) => {
            info.url = value;
        },
    };
}

class FakePeerService {
    rows = new Map<string, PeerRow>();
    touched: Array<{ nodeId: string; version: string | null; lastSeenAt: string }> = [];

    add(row: PeerRow) {
        this.rows.set(row.node_id, row);
    }

    list(): PeerRow[] {
        return Array.from(this.rows.values());
    }

    get(nodeId: string): PeerRow | undefined {
        return this.rows.get(nodeId);
    }

    listInfos(statusOf: (nodeId: string) => { status: PeerStatus; version?: string | null }): PeerInfo[] {
        return this.list().map((row) => {
            const current = statusOf(row.node_id);
            return this.toInfo(row, current.status, current.version ?? row.remote_version);
        });
    }

    toInfo(row: PeerRow, status: PeerStatus, version: string | null = row.remote_version): PeerInfo {
        return {
            nodeId: row.node_id,
            name: row.name,
            url: row.url,
            addresses: JSON.parse(row.addresses) as string[],
            status,
            version,
            scopes: parseStoredPeerScopes(row.scopes),
            capabilities: parseStoredPeerCapabilities(row.capabilities),
            fingerprint: "FP-" + row.node_id,
            pairingSas: row.pairing_sas,
            lastSeenAt: row.last_seen_at,
            createdAt: row.created_at,
        };
    }

    update(nodeId: string, patch: { name?: string; scopes?: ApiScope[] }): PeerRow {
        const row = this.rows.get(nodeId);
        if (!row) {
            throw new Error("Unknown peer: " + nodeId);
        }
        const next: PeerRow = {
            ...row,
            name: patch.name ?? row.name,
            scopes: patch.scopes ? JSON.stringify(patch.scopes) : row.scopes,
            updated_at: NOW,
        };
        this.rows.set(nodeId, next);
        return next;
    }

    remove(nodeId: string): PeerRow | undefined {
        const row = this.rows.get(nodeId);
        this.rows.delete(nodeId);
        return row;
    }

    applyRemoteName(nodeId: string, remoteName: string): PeerRow | undefined {
        const row = this.rows.get(nodeId);
        if (!row) {
            return undefined;
        }
        const currentName = row.name;
        const previousRemoteName = row.remote_name ?? null;
        const next: PeerRow = {
            ...row,
            remote_name: remoteName,
            name:
                currentName.trim().length === 0 || (previousRemoteName !== null && currentName === previousRemoteName)
                    ? remoteName
                    : row.name,
            updated_at: NOW,
        };
        this.rows.set(nodeId, next);
        return next;
    }

    applyRemoteCapabilities(nodeId: string, capabilities: unknown): PeerRow | undefined {
        const row = this.rows.get(nodeId);
        if (!row) {
            return undefined;
        }
        const next: PeerRow = {
            ...row,
            capabilities: JSON.stringify(Array.isArray(capabilities) ? capabilities : []),
            updated_at: NOW,
        };
        this.rows.set(nodeId, next);
        return next;
    }

    applyRemoteGatewayDescriptor(nodeId: string, descriptor: unknown): PeerRow | undefined {
        const row = this.rows.get(nodeId);
        if (!row) {
            return undefined;
        }
        const next: PeerRow = {
            ...row,
            gateway_data: descriptor ? JSON.stringify(descriptor) : null,
            updated_at: NOW,
        };
        this.rows.set(nodeId, next);
        return next;
    }

    touch(nodeId: string, info: { version: string | null; lastSeenAt: string }): void {
        const row = this.rows.get(nodeId);
        if (!row) {
            return;
        }
        this.touched.push({ nodeId, ...info });
        this.rows.set(nodeId, { ...row, remote_version: info.version, last_seen_at: info.lastSeenAt });
    }
}

class FakeBrowserSession {
    readonly id: string;
    endpoint = "";
    userID: number | undefined;
    connected = true;
    events: Array<{ event: string; args: unknown[] }> = [];
    agentEvents: Array<{ event: string; args: unknown[] }> = [];

    constructor(id: string, userID: number | undefined = 1) {
        this.id = id;
        this.userID = userID;
    }

    isConnected() {
        return this.connected;
    }

    sendEvent(event: string, ...args: unknown[]) {
        this.events.push({ event, args });
    }

    sendAgentEvent(event: string, ...args: unknown[]) {
        this.agentEvents.push({ event, args });
    }

    close() {}
}

interface FakeRuntime {
    packageVersion: string;
    sessions: Map<string, ClientSession>;
    terminalService: { leaveAllSink: ReturnType<typeof vi.fn> };
    stackService: { getStack: ReturnType<typeof vi.fn> };
    fileService: {
        listDir: ReturnType<typeof vi.fn>;
        read: ReturnType<typeof vi.fn>;
        write: ReturnType<typeof vi.fn>;
        create: ReturnType<typeof vi.fn>;
        rename: ReturnType<typeof vi.fn>;
        delete: ReturnType<typeof vi.fn>;
        importStack: ReturnType<typeof vi.fn>;
        removeStackDir: ReturnType<typeof vi.fn>;
        listStackDataDir: ReturnType<typeof vi.fn>;
        readStackDataChunk: ReturnType<typeof vi.fn>;
        writeStackDataChunk: ReturnType<typeof vi.fn>;
        ensureStackDataDir: ReturnType<typeof vi.fn>;
    };
    sendStackList: ReturnType<typeof vi.fn>;
    accessControl: { cleanupEndpoint: ReturnType<typeof vi.fn> };
    peerManager: PeerManager;
    authz: {
        findActiveUser: ReturnType<typeof vi.fn>;
        canAccessInstance: ReturnType<typeof vi.fn>;
        canManageStack: ReturnType<typeof vi.fn>;
        requireStackAccess: ReturnType<typeof vi.fn>;
    };
    getTerminalStack: ReturnType<typeof vi.fn>;
    terminalContexts: Map<string, { endpoint: string; stackName: string }>;
    gateway?: {
        getLocalGatewayDescriptor: () => Promise<GatewayPeerDescriptor | null>;
        handlePeerReady?: (nodeId: string) => void;
        handlePeerOffline?: (nodeId: string) => void;
        handlePeerChanged?: (nodeId: string) => void;
        receivePeerAnnouncements?: (peerNodeId: string, input: unknown) => unknown;
        requestReconcile?: (reason: string) => void;
    };
}

interface TestNode {
    nodeId: string;
    identity: FakeIdentity;
    peerService: FakePeerService;
    runtime: FakeRuntime;
    manager: PeerManager;
    authz: FakeRuntime["authz"];
    terminalContexts: FakeRuntime["terminalContexts"];
}

function setupNode(nodeId: string): TestNode {
    const identity = makeIdentity(nodeId, "Name " + nodeId);
    const peerService = new FakePeerService();
    const terminalContexts = new Map<string, { endpoint: string; stackName: string }>();
    const authz = {
        findActiveUser: vi.fn((id: number | undefined) => {
            if (id === 1) {
                return { id: 1, username: "admin", role: "admin" };
            }
            if (id === 2) {
                return { id: 2, username: "user", role: "user" };
            }
            return undefined;
        }),
        canAccessInstance: vi.fn(() => true),
        canManageStack: vi.fn(() => true),
        requireStackAccess: vi.fn(),
    };
    const stack = {
        isManagedByDockge: false,
        updateStatus: vi.fn(async () => {}),
        toJSON: vi.fn(async (endpoint: string) => ({ name: "demo", endpoint })),
        getOperation: vi.fn((endpoint: string) => ({ endpoint })),
        start: vi.fn(async () => 0),
        stop: vi.fn(async () => 0),
        joinCombinedTerminal: vi.fn(async () => {}),
        joinOperationTerminal: vi.fn(),
    };
    const runtime: FakeRuntime = {
        packageVersion: "1.5.0-test",
        sessions: new Map<string, ClientSession>(),
        terminalService: { leaveAllSink: vi.fn() },
        stackService: { getStack: vi.fn(async () => stack) },
        fileService: {
            listDir: vi.fn(async () => ({
                entries: [{ name: "compose.yaml", isDirectory: false, size: 12, mtimeMs: 123 }],
                truncated: false,
            })),
            read: vi.fn(async () => ({ content: "services: {}", size: 12, mtimeMs: 123 })),
            write: vi.fn(async () => ({ mtimeMs: 456, size: 34 })),
            create: vi.fn(async () => ({})),
            rename: vi.fn(async () => ({})),
            delete: vi.fn(async () => ({})),
            importStack: vi.fn(async () => {}),
            removeStackDir: vi.fn(async () => {}),
            listStackDataDir: vi.fn(async () => ({
                entries: [{ name: "data.txt", type: "file", size: 5 }],
                truncated: false,
            })),
            readStackDataChunk: vi.fn(async () => ({ data: Buffer.from("hello"), size: 5 })),
            writeStackDataChunk: vi.fn(async () => ({ size: 5 })),
            ensureStackDataDir: vi.fn(async () => {}),
        },
        sendStackList: vi.fn(async () => {}),
        accessControl: { cleanupEndpoint: vi.fn() },
        peerManager: undefined as unknown as PeerManager,
        authz,
        getTerminalStack: vi.fn((name: string) => terminalContexts.get(name)),
        terminalContexts,
    };
    const manager = new PeerManager(runtime as unknown as Runtime, {
        peerService: peerService as unknown as PeerService,
        identity: identity as unknown as NodeIdentityService,
    });
    runtime.peerManager = manager;
    managers.push(manager);
    return { nodeId, identity, peerService, runtime, manager, authz, terminalContexts };
}

function rowFor(
    peer: TestNode,
    opts: {
        url?: string | null;
        scopes?: ApiScope[];
        remoteVersion?: string | null;
        remoteName?: string | null;
        capabilities?: string[];
    } = {},
): PeerRow {
    return {
        id: 1,
        node_id: peer.nodeId,
        name: peer.identity.info.name,
        url: opts.url ?? null,
        addresses: "[]",
        ed_public_key: peer.identity.keys.edPublicKey,
        x_public_key: peer.identity.keys.xPublicKey,
        scopes: JSON.stringify(opts.scopes ?? ALL_SCOPES),
        remote_version: opts.remoteVersion ?? null,
        remote_name: opts.remoteName === undefined ? peer.identity.info.name : opts.remoteName,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(opts.capabilities ?? []),
        gateway_data: null,
        created_at: NOW,
        updated_at: NOW,
    };
}

function addBrowser(node: TestNode, id = "browser-1", userID: number | undefined = 1): FakeBrowserSession {
    const session = new FakeBrowserSession(id, userID);
    node.runtime.sessions.set(id, session as unknown as ClientSession);
    return session;
}

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error("waitFor timed out");
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

function peerListPayload(session: FakeBrowserSession): { ok: boolean; local: LocalNodeInfo; peers: PeerInfo[] } | undefined {
    const events = session.events.filter((item) => item.event === "peerList");
    return events.length > 0 ? (events[events.length - 1].args[0] as { ok: boolean; local: LocalNodeInfo; peers: PeerInfo[] }) : undefined;
}

function connectRawInitiator(remote: TestNode, local: TestNode, opts: { autoPong?: boolean } = {}) {
    const pair = createMemoryTransportPair();
    const frames: PeerRpcFrame[] = [];
    let closedInfo: PeerTunnelCloseInfo | null = null;
    let tunnel!: PeerTunnel;
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MemoryPeerTransport exposes an onmessage property.
    pair.a.onmessage = (raw) => tunnel.handleMessage(raw);
    const serverTunnel = remote.manager.acceptInbound(pair.b);
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MemoryPeerTransport exposes an onmessage property.
    pair.b.onmessage = (raw) => serverTunnel.handleMessage(raw);
    tunnel = new PeerTunnel({
        transport: pair.a,
        local: local.identity.getLocalPeerIdentity(),
        initiator: {
            peer: {
                nodeId: remote.nodeId,
                edPublicKey: remote.identity.keys.edPublicKey,
                xPublicKey: remote.identity.keys.xPublicKey,
            },
        },
        onReady: () => {},
        onFrame: (frame) => {
            frames.push(frame);
            if (opts.autoPong !== false && frame.t === "ping" && typeof frame.id === "number") {
                tunnel.sendFrame({ t: "pong", id: frame.id });
            }
        },
        onClose: (info) => {
            closedInfo = info;
        },
        handshakeTimeoutMs: 1000,
    });
    tunnel.start();
    rawTunnels.push(tunnel);
    return { tunnel, serverTunnel, pair, frames, getClosedInfo: () => closedInfo };
}

function lastAck(frames: PeerRpcFrame[], id: number): unknown[] | undefined {
    const ack = frames.find((frame) => frame.t === "ack" && frame.id === id);
    return ack && Array.isArray(ack.args) ? ack.args : undefined;
}

// Minimal browser-like WebSocket used by outbound dialing tests. Routes are
// registered by URL; sends from the client are handed to the fake server route.
type Listener = (event: unknown) => void;

class FakeWebSocket {
    static routes = new Map<string, (client: FakeWebSocket) => void>();
    static instances: FakeWebSocket[] = [];
    readonly url: string;
    readyState = 0;
    closed = false;
    readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
    serverSend?: (text: string) => void;
    onClientClose?: () => void;
    private listeners = new Map<string, Listener[]>();

    constructor(url: string) {
        this.url = url;
        FakeWebSocket.instances.push(this);
        queueMicrotask(() => this.connect());
    }

    addEventListener(type: string, listener: Listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    private emit(type: string, event: unknown) {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }

    private connect() {
        if (this.closed) {
            return;
        }
        const handler = FakeWebSocket.routes.get(this.url);
        if (!handler) {
            this.closed = true;
            this.readyState = 3;
            this.emit("error", {});
            this.emit("close", { code: 1006, reason: "unreachable" });
            return;
        }
        this.readyState = 1;
        handler(this);
        this.emit("open", {});
    }

    send(text: string) {
        if (this.readyState !== 1) {
            throw new Error("WebSocket is not open");
        }
        this.serverSend?.(text);
    }

    close(code?: number, reason?: string) {
        // Mirror the WHATWG/undici WebSocket.close() validation: only 1000
        // and 3000-4999 are accepted, and the reason is capped at 123 bytes.
        if (code !== undefined && !(code === 1000 || (code >= 3000 && code <= 4999))) {
            throw new RangeError("Invalid WebSocket close code: " + code);
        }
        if (reason !== undefined && Buffer.byteLength(reason, "utf8") > 123) {
            throw new RangeError("WebSocket close reason exceeds 123 bytes");
        }
        this.closeCalls.push({ code, reason });
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.readyState = 3;
        this.onClientClose?.();
        this.emit("close", { code, reason });
    }

    deliver(text: string) {
        if (this.closed) {
            return;
        }
        this.emit("message", { data: text });
    }

    remoteClose(code?: number, reason?: string) {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.readyState = 3;
        this.emit("close", { code, reason });
    }
}

function registerInbound(url: string, node: TestNode, hold = false): { flush: () => void } {
    const flushes: Array<() => void> = [];
    FakeWebSocket.routes.set(url, (client) => {
        let serverTunnel!: PeerTunnel;
        let flushing = !hold;
        const queue: string[] = [];
        const transport: PeerTransport = {
            send: (text: string) => client.deliver(text),
            close: (code?: number, reason?: string) => {
                client.remoteClose(code, reason);
                client.onClientClose?.();
            },
        };
        serverTunnel = node.manager.acceptInbound(transport);
        client.serverSend = (text: string) => {
            if (!flushing) {
                queue.push(text);
                return;
            }
            serverTunnel.handleMessage(text);
        };
        client.onClientClose = () => serverTunnel.close(1000, "transport-closed");
        flushes.push(() => {
            flushing = true;
            while (queue.length > 0) {
                const text = queue.shift() as string;
                serverTunnel.handleMessage(text);
            }
        });
    });
    return { flush: () => flushes.forEach((fn) => fn()) };
}

afterEach(() => {
    for (const manager of managers) {
        manager.dispose();
    }
    managers.length = 0;
    for (const tunnel of rawTunnels) {
        try {
            tunnel.close(1000, "cleanup");
        } catch {
            // ignore
        }
    }
    rawTunnels.length = 0;
    FakeWebSocket.routes.clear();
    FakeWebSocket.instances = [];
    vi.unstubAllGlobals();
});

describe("peer event scopes", () => {
    it("maps every allowed event to its required scope", () => {
        expect(requiredPeerScope("getStack")).toBe("read");
        expect(requiredPeerScope("deployStack")).toBe("write");
        expect(requiredPeerScope("downStack")).toBe("admin");
        expect(requiredPeerScope("terminalInput")).toBe("admin");
        expect(requiredPeerScope("terminalSuggest")).toBe("admin");
        expect(requiredPeerScope("listStackDir")).toBe("read");
        expect(requiredPeerScope("readStackFile")).toBe("read");
        expect(requiredPeerScope("writeStackFile")).toBe("write");
        expect(requiredPeerScope("createStackFile")).toBe("write");
        expect(requiredPeerScope("renameStackFile")).toBe("write");
        expect(requiredPeerScope("deleteStackFile")).toBe("write");
        expect(requiredPeerScope("importStack")).toBe("write");
        expect(requiredPeerScope("listStackDataDir")).toBe("read");
        expect(requiredPeerScope("readStackDataChunk")).toBe("read");
        expect(requiredPeerScope("writeStackDataChunk")).toBe("write");
        expect(requiredPeerScope("importStackFiles")).toBe("write");
        expect(requiredPeerScope("startImportedStack")).toBe("write");
        expect(requiredPeerScope("removeImportedStack")).toBe("admin");
        expect(requiredPeerScope("snapshotStoreInfo")).toBe("admin");
        expect(requiredPeerScope("snapshotStoreWriteChunk")).toBe("admin");
        expect(requiredPeerScope("snapshotStoreDelete")).toBe("admin");
        expect(requiredPeerScope("snapshotTargets")).toBe("read");
        expect(requiredPeerScope("listStackSnapshots")).toBe("read");
        expect(requiredPeerScope("createStackSnapshot")).toBe("write");
        expect(requiredPeerScope("restoreStackSnapshot")).toBe("admin");
        expect(requiredPeerScope("deleteStackSnapshot")).toBe("admin");
        expect(requiredPeerScope("getSnapshotSchedule")).toBe("read");
        expect(requiredPeerScope("listSnapshotRuns")).toBe("read");
        expect(requiredPeerScope("listSnapshotStatus")).toBe("read");
        expect(requiredPeerScope("setSnapshotSchedule")).toBe("write");
        expect(requiredPeerScope("deleteSnapshotSchedule")).toBe("write");
        expect(requiredPeerScope("nodeInventory")).toBe("admin");
        expect(requiredPeerScope("nodePorts")).toBe("admin");
        expect(requiredPeerScope("getOpsConfig")).toBe("admin");
        expect(requiredPeerScope("setOpsConfig")).toBe("admin");
        expect(requiredPeerScope("listAlertEvents")).toBe("admin");
        expect(requiredPeerScope("listOpsRuns")).toBe("admin");
        expect(requiredPeerScope("testAlertChannel")).toBe("admin");
        expect(requiredPeerScope("runOpsTask")).toBe("admin");
        expect(requiredPeerScope("getSelfUpdateStatus")).toBe("admin");
        expect(requiredPeerScope("runSelfUpdate")).toBe("admin");
        expect(requiredPeerScope("migrationRestore")).toBe("admin");
        expect(requiredPeerScope("gatewayAnnounceRoutes")).toBe("read");
        expect(requiredPeerScope("gatewayCertStorePut")).toBe("admin");
        expect(requiredPeerScope("gatewayCertStoreGet")).toBe("admin");
        expect(requiredPeerScope("gatewayCertStoreList")).toBe("admin");
        expect(requiredPeerScope("gatewayCertStoreSync")).toBe("admin");
        expect(requiredPeerScope("gatewayCertLock")).toBe("admin");
        expect(requiredPeerScope("gatewayMoveRoute")).toBe("write");
        expect(requiredPeerScope("notAnEvent")).toBeUndefined();
        expect(requiredPeerScope("toString")).toBeUndefined();
        expect(requiredPeerScope("constructor")).toBeUndefined();
        expect(requiredPeerScope("__proto__")).toBeUndefined();
        expect(PEER_DEFAULT_SCOPES).toEqual(["read", "write", "admin"]);
        expect(Object.keys(PEER_EVENT_SCOPES)).toHaveLength(84);
    });

    it("covers every stack, file, snapshot, terminal and inventory handler with a scope", () => {
        for (const event of [
            ...Object.keys(stackHandlers),
            ...Object.keys(fileHandlers),
            ...Object.keys(stackDataHandlers),
            ...Object.keys(stackImportHandlers),
            ...Object.keys(snapshotStoreHandlers),
            ...Object.keys(snapshotHandlers),
            ...Object.keys(migrationHandlers),
            ...Object.keys(terminalHandlers),
            ...Object.keys(nodeInventoryHandlers),
            ...Object.keys(nodePortsHandlers),
            ...Object.keys(nodeOpsHandlers),
            ...Object.keys(gatewayAnnouncementHandlers),
            ...Object.keys(certStoreHandlers),
        ]) {
            expect(requiredPeerScope(event), event).toBeDefined();
        }
    });

    it("does not map non-peer events", () => {
        expect(requiredPeerScope("peerList")).toBeUndefined();
        expect(requiredPeerScope("login")).toBeUndefined();
        expect(requiredPeerScope("getMyAccess")).toBeUndefined();
    });
});

describe("PeerSession framing", () => {
    it("frames events, acks, agent events and terminal callbacks", () => {
        const frames: PeerRpcFrame[] = [];
        const runtime = { peerManager: { localNodeId: "node-a" } } as unknown as Runtime;
        const session = new PeerSession(runtime, "node-b", (frame) => frames.push(frame));

        expect(session.id).toBe("peer:node-b");
        expect(session.peerNodeId).toBe("node-b");
        expect(session.endpoint).toBe("node-a");
        expect(session.userID).toBe(0);
        expect(session.peerAuthorized).toBe(true);
        expect(session.isConnected()).toBe(true);

        session.sendEvent("refresh");
        session.sendEvent("info", { version: "1.5.0" });
        session.sendAgentEvent("stackList", { ok: true });
        session.sendAck(7, [{ ok: true }]);
        session.emitAgent("stackList", { ok: true, stackList: {} });
        session.onTerminalWrite("console", "hello");
        session.onTerminalExit("console", 0);

        expect(frames).toEqual([
            { t: "event", event: "refresh", args: [] },
            { t: "event", event: "info", args: [{ version: "1.5.0" }] },
            { t: "agentEvent", event: "stackList", args: [{ ok: true }] },
            { t: "ack", id: 7, args: [{ ok: true }] },
            { t: "agentEvent", event: "stackList", args: [{ ok: true, stackList: {}, endpoint: "node-a" }] },
            { t: "agentEvent", event: "terminalWrite", args: ["console", "hello"] },
            { t: "agentEvent", event: "terminalExit", args: ["console", 0] },
        ]);
    });

    it("stops sending after disconnect and after close", () => {
        const frames: PeerRpcFrame[] = [];
        const runtime = { peerManager: { localNodeId: "node-a" } } as unknown as Runtime;
        const session = new PeerSession(runtime, "node-b", (frame) => frames.push(frame));
        session.close();
        session.sendEvent("before");
        session.markDisconnected();
        expect(session.isConnected()).toBe(false);
        session.sendEvent("after");
        session.sendAgentEvent("agentAfter");
        expect(frames).toEqual([{ t: "event", event: "before", args: [] }]);
    });
});

describe("PeerManager", () => {
    it("builds peer WebSocket URLs from base URLs and host:port addresses", () => {
        expect(toPeerWebSocketUrl("http://node-b:5001")).toBe("ws://node-b:5001/ws/peer");
        expect(toPeerWebSocketUrl("http://node-b:5001/")).toBe("ws://node-b:5001/ws/peer");
        expect(toPeerWebSocketUrl("https://node-b.example/base/")).toBe("wss://node-b.example/base/ws/peer");
        expect(toPeerWebSocketUrl("node-b:5001")).toBe("ws://node-b:5001/ws/peer");
        expect(toPeerWebSocketUrl("ws://node-b:5001")).toBe("ws://node-b:5001/ws/peer");
        expect(toPeerWebSocketUrl("wss://node-b:5001/sub")).toBe("wss://node-b:5001/sub/ws/peer");
        expect(toPeerWebSocketUrl("")).toBeNull();
        expect(toPeerWebSocketUrl("ftp://node-b")).toBeNull();
        expect(toPeerWebSocketUrl("not a url")).toBeNull();
    });

    it("backs off exponentially with a 30s cap and jitter", () => {
        expect(peerBackoffDelay(0)).toBeGreaterThanOrEqual(1000);
        expect(peerBackoffDelay(0)).toBeLessThan(1100);
        expect(peerBackoffDelay(1)).toBeGreaterThanOrEqual(2000);
        expect(peerBackoffDelay(2)).toBeGreaterThanOrEqual(4000);
        expect(peerBackoffDelay(3)).toBeGreaterThanOrEqual(8000);
        expect(peerBackoffDelay(4)).toBeGreaterThanOrEqual(15000);
        expect(peerBackoffDelay(5)).toBeGreaterThanOrEqual(30000);
        expect(peerBackoffDelay(50)).toBeLessThan(33000);
    });

    it("accepts inbound tunnels, exchanges info, enforces scopes and forwards events", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        const browser = addBrowser(b);
        const anonymous = addBrowser(b, "browser-2");
        anonymous.userID = undefined;
        const scoped = addBrowser(b, "browser-3", 2);
        b.manager.start();

        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");

        // Local info frame is sent to the peer on ready.
        const info = raw.frames.find((frame) => frame.t === "info");
        expect(info).toEqual({
            t: "info",
            name: "Name node-b",
            version: "1.5.0-test",
            url: null,
            capabilities: PEER_CAPABILITIES,
        });

        // Ready touches the peer, pushes peerList and refreshes the stack list.
        await waitFor(() => peerListPayload(browser)?.peers[0]?.status === "online");
        const payload = peerListPayload(browser);
        expect(payload?.ok).toBe(true);
        expect(payload?.local.nodeId).toBe("node-b");
        expect(payload?.peers[0]).toMatchObject({ nodeId: "node-a", status: "online" });
        expect(anonymous.events.some((item) => item.event === "peerList")).toBe(false);
        await waitFor(() => b.runtime.sendStackList.mock.calls.length > 0);
        await waitFor(() => b.peerService.touched.some((entry) => entry.nodeId === "node-a"));

        // Allowed read call replies with exactly one ack; handler sees endpoint = local node id.
        raw.tunnel.sendFrame({ t: "call", id: 1, event: "requestStackList", args: [] });
        await waitFor(() => lastAck(raw.frames, 1) !== undefined);
        expect(lastAck(raw.frames, 1)?.[0]).toMatchObject({ ok: true, msg: "Updated" });
        await waitFor(() => b.runtime.sendStackList.mock.calls.length >= 2);
        const callsBefore = raw.frames.filter((frame) => frame.t === "ack" && frame.id === 1);
        expect(callsBefore).toHaveLength(1);

        raw.tunnel.sendFrame({ t: "call", id: 2, event: "getStackOperation", args: ["demo"] });
        await waitFor(() => lastAck(raw.frames, 2) !== undefined);
        expect(lastAck(raw.frames, 2)?.[0]).toEqual({ ok: true, operation: { endpoint: "node-b" } });

        // Write/admin events are denied while the peer only has read scope.
        b.manager.updatePeer("node-a", { scopes: ["read"] });
        raw.tunnel.sendFrame({ t: "call", id: 3, event: "deployStack", args: ["demo", "services: {}", "", true] });
        await waitFor(() => lastAck(raw.frames, 3) !== undefined);
        expect(lastAck(raw.frames, 3)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: write" });

        // Unknown events are never allowed.
        raw.tunnel.sendFrame({ t: "call", id: 4, event: "peerList", args: [] });
        await waitFor(() => lastAck(raw.frames, 4) !== undefined);
        expect(lastAck(raw.frames, 4)?.[0]).toMatchObject({ ok: false, msg: "Event not allowed over peer tunnel: peerList" });

        // admin scope grants write/read implications.
        b.manager.updatePeer("node-a", { scopes: ["admin"] });
        raw.tunnel.sendFrame({ t: "call", id: 5, event: "requestStackList", args: [] });
        await waitFor(() => lastAck(raw.frames, 5) !== undefined);
        expect(lastAck(raw.frames, 5)?.[0]).toMatchObject({ ok: true });

        // Agent events and plain events are forwarded to logged-in browsers only.
        raw.tunnel.sendFrame({ t: "agentEvent", event: "terminalWrite", args: ["console", "hi"] });
        raw.tunnel.sendFrame({ t: "event", event: "refresh", args: [] });
        await waitFor(() => browser.agentEvents.some((item) => item.event === "terminalWrite"));
        expect(browser.agentEvents.find((item) => item.event === "terminalWrite")?.args).toEqual(["console", "hi"]);
        expect(browser.events.some((item) => item.event === "refresh")).toBe(true);
        expect(anonymous.agentEvents).toHaveLength(0);
        expect(anonymous.events.some((item) => item.event === "refresh")).toBe(false);

        // Non-admin terminal output requires the peer instance grant and a manage
        // grant for the terminal's stack; unregistered or ungranted terminals stay hidden.
        b.terminalContexts.set("compose-node-a-demo", { endpoint: "node-a", stackName: "demo" });
        raw.tunnel.sendFrame({ t: "agentEvent", event: "terminalWrite", args: ["compose-node-a-demo", "visible"] });
        await waitFor(() => scoped.agentEvents.some((item) => item.args[1] === "visible"));
        expect(scoped.agentEvents.some((item) => item.args[1] === "hi")).toBe(false);

        b.authz.canManageStack.mockReturnValue(false);
        raw.tunnel.sendFrame({ t: "agentEvent", event: "terminalWrite", args: ["compose-node-a-demo", "denied"] });
        raw.tunnel.sendFrame({ t: "agentEvent", event: "terminalWrite", args: ["console", "admin-only"] });
        await waitFor(() => browser.agentEvents.some((item) => item.args[1] === "admin-only"));
        expect(scoped.agentEvents.some((item) => item.args[1] === "denied")).toBe(false);
        expect(scoped.agentEvents.some((item) => item.args[1] === "admin-only")).toBe(false);
        b.authz.canManageStack.mockReturnValue(true);

        // Info frames update the remote version and refresh the peer list.
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "9.9.9", url: "http://node-a:5001" });
        await waitFor(() => b.manager.listPayload().peers[0]?.version === "9.9.9");
        expect(b.peerService.touched.some((entry) => entry.version === "9.9.9")).toBe(true);

        // Ping/pong resolves latency; offline peers reject.
        await expect(b.manager.ping("node-a")).resolves.toBeGreaterThanOrEqual(0);
        await expect(b.manager.ping("node-missing")).rejects.toThrow("Node is offline");

        // A revoke frame removes the peer locally, closes the tunnel and pushes the list.
        raw.tunnel.sendFrame({ t: "revoke" });
        await waitFor(() => b.manager.getStatus("node-a") === "offline");
        expect(b.peerService.get("node-a")).toBeUndefined();
        expect(b.manager.hasPeer("node-a")).toBe(false);
        await waitFor(() => peerListPayload(browser)?.peers.length === 0);
        expect(b.runtime.terminalService.leaveAllSink).toHaveBeenCalledWith("peer:node-a");
        expect(raw.pair.b.closedInfo?.reason).toBe("revoked");
        expect(raw.serverTunnel.isReady()).toBe(false);
    });

    it("relays scoped file events over the tunnel and skips local user auth for peer sessions", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");

        raw.tunnel.sendFrame({ t: "call", id: 1, event: "listStackDir", args: ["demo", ""] });
        await waitFor(() => lastAck(raw.frames, 1) !== undefined);
        expect(lastAck(raw.frames, 1)?.[0]).toEqual({
            ok: true,
            entries: [{ name: "compose.yaml", isDirectory: false, size: 12, mtimeMs: 123 }],
            truncated: false,
        });
        expect(b.runtime.fileService.listDir).toHaveBeenCalledWith("demo", "");
        expect(b.runtime.authz.requireStackAccess).not.toHaveBeenCalled();

        raw.tunnel.sendFrame({ t: "call", id: 2, event: "readStackFile", args: ["demo", "compose.yaml"] });
        await waitFor(() => lastAck(raw.frames, 2) !== undefined);
        expect(lastAck(raw.frames, 2)?.[0]).toEqual({ ok: true, content: "services: {}", size: 12, mtimeMs: 123 });

        // Read-only peers cannot mutate files.
        b.manager.updatePeer("node-a", { scopes: ["read"] });
        raw.tunnel.sendFrame({
            t: "call",
            id: 3,
            event: "writeStackFile",
            args: ["demo", "compose.yaml", "services: {}", null],
        });
        await waitFor(() => lastAck(raw.frames, 3) !== undefined);
        expect(lastAck(raw.frames, 3)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: write" });
        expect(b.runtime.fileService.write).not.toHaveBeenCalled();

        raw.tunnel.sendFrame({
            t: "call",
            id: 5,
            event: "importStack",
            args: ["demo", { "compose.yaml": "services: {}", ".env": "A=1" }],
        });
        await waitFor(() => lastAck(raw.frames, 5) !== undefined);
        expect(lastAck(raw.frames, 5)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: write" });
        expect(b.runtime.fileService.importStack).not.toHaveBeenCalled();

        // Write scope allows the mutation and the reply carries the file metadata.
        b.manager.updatePeer("node-a", { scopes: ["write"] });
        raw.tunnel.sendFrame({
            t: "call",
            id: 4,
            event: "writeStackFile",
            args: ["demo", "compose.yaml", "services: {}", null],
        });
        await waitFor(() => lastAck(raw.frames, 4) !== undefined);
        expect(lastAck(raw.frames, 4)?.[0]).toEqual({ ok: true, mtimeMs: 456, size: 34 });
        expect(b.runtime.fileService.write).toHaveBeenCalledWith("demo", "compose.yaml", "services: {}", null, { userId: 0 });
        expect(b.runtime.authz.requireStackAccess).not.toHaveBeenCalled();

        raw.tunnel.sendFrame({
            t: "call",
            id: 6,
            event: "importStack",
            args: ["demo", { "compose.yaml": "services: {}", ".env": "A=1" }],
        });
        await waitFor(() => lastAck(raw.frames, 6) !== undefined);
        expect(lastAck(raw.frames, 6)?.[0]).toEqual({ ok: true });
        expect(b.runtime.fileService.importStack).toHaveBeenCalledWith(
            "demo",
            { "compose.yaml": "services: {}", ".env": "A=1" },
            { userId: 0 },
        );
        expect(b.runtime.stackService.getStack).toHaveBeenCalledWith("demo");

        raw.tunnel.close(1000, "test-close");
    });

    it("relays stack data peer events with scope enforcement", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a, { scopes: ["read"] }));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");

        // Read scope allows stack data directory listing and chunk reads.
        raw.tunnel.sendFrame({ t: "call", id: 1, event: "listStackDataDir", args: ["demo", "data"] });
        await waitFor(() => lastAck(raw.frames, 1) !== undefined);
        expect(lastAck(raw.frames, 1)?.[0]).toEqual({
            ok: true,
            entries: [{ name: "data.txt", type: "file", size: 5 }],
            truncated: false,
        });
        expect(b.runtime.fileService.listStackDataDir).toHaveBeenCalledWith("demo", "data");

        raw.tunnel.sendFrame({ t: "call", id: 2, event: "readStackDataChunk", args: ["demo", "data.bin", 0, 5] });
        await waitFor(() => lastAck(raw.frames, 2) !== undefined);
        expect(lastAck(raw.frames, 2)?.[0]).toEqual({ ok: true, data: "aGVsbG8=", size: 5 });
        expect(b.runtime.fileService.readStackDataChunk).toHaveBeenCalledWith("demo", "data.bin", 0, 5);

        // Read-only peers cannot invoke write-scoped stack data events.
        const writes = [
            { id: 3, event: "writeStackDataChunk", args: ["demo", "data.bin", 0, "aGVsbG8="] },
            { id: 4, event: "importStackFiles", args: ["demo", { "compose.yaml": "services: {}\n" }, ["data"]] },
            { id: 5, event: "startImportedStack", args: ["demo"] },
        ];
        for (const write of writes) {
            raw.tunnel.sendFrame({ t: "call", id: write.id, event: write.event, args: write.args });
        }
        await waitFor(() => writes.every((write) => lastAck(raw.frames, write.id) !== undefined));
        for (const write of writes) {
            expect(lastAck(raw.frames, write.id)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: write" });
        }
        raw.tunnel.sendFrame({ t: "call", id: 6, event: "removeImportedStack", args: ["demo"] });
        await waitFor(() => lastAck(raw.frames, 6) !== undefined);
        expect(lastAck(raw.frames, 6)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: admin" });
        expect(b.runtime.fileService.writeStackDataChunk).not.toHaveBeenCalled();
        expect(b.runtime.fileService.importStack).not.toHaveBeenCalled();
        expect(b.runtime.stackService.getStack).not.toHaveBeenCalled();
        expect(b.runtime.fileService.removeStackDir).not.toHaveBeenCalled();

        // Write scope allows the stack data mutations.
        b.manager.updatePeer("node-a", { scopes: ["write"] });
        raw.tunnel.sendFrame({
            t: "call",
            id: 7,
            event: "importStackFiles",
            args: ["demo", { "compose.yaml": "services: {}\n" }, ["data/sub"]],
        });
        await waitFor(() => lastAck(raw.frames, 7) !== undefined);
        expect(lastAck(raw.frames, 7)?.[0]).toEqual({ ok: true });
        expect(b.runtime.fileService.importStack).toHaveBeenCalledWith("demo", { "compose.yaml": "services: {}\n" }, { userId: 0 });
        expect(b.runtime.fileService.ensureStackDataDir).toHaveBeenCalledWith("demo", "data/sub");
        expect(b.runtime.stackService.getStack).not.toHaveBeenCalled();

        raw.tunnel.sendFrame({ t: "call", id: 8, event: "writeStackDataChunk", args: ["demo", "data.bin", 0, "aGVsbG8="] });
        await waitFor(() => lastAck(raw.frames, 8) !== undefined);
        expect(lastAck(raw.frames, 8)?.[0]).toEqual({ ok: true, size: 5 });
        expect(b.runtime.fileService.writeStackDataChunk).toHaveBeenCalledWith("demo", "data.bin", 0, Buffer.from("hello"));
        expect(b.runtime.authz.requireStackAccess).not.toHaveBeenCalled();

        raw.tunnel.sendFrame({ t: "call", id: 9, event: "startImportedStack", args: ["demo"] });
        await waitFor(() => lastAck(raw.frames, 9) !== undefined);
        expect(lastAck(raw.frames, 9)?.[0]).toEqual({ ok: true });
        expect(b.runtime.stackService.getStack).toHaveBeenCalledWith("demo");
        expect(b.runtime.sendStackList).toHaveBeenCalled();

        raw.tunnel.sendFrame({ t: "call", id: 10, event: "removeImportedStack", args: ["demo"] });
        await waitFor(() => lastAck(raw.frames, 10) !== undefined);
        expect(lastAck(raw.frames, 10)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: admin" });
        expect(b.runtime.fileService.removeStackDir).not.toHaveBeenCalled();

        b.manager.updatePeer("node-a", { scopes: ["admin"] });
        raw.tunnel.sendFrame({ t: "call", id: 11, event: "removeImportedStack", args: ["demo"] });
        await waitFor(() => lastAck(raw.frames, 11) !== undefined);
        expect(lastAck(raw.frames, 11)?.[0]).toEqual({ ok: true });
        expect(b.runtime.fileService.removeStackDir).toHaveBeenCalledWith("demo");

        raw.tunnel.close(1000, "test-close");
    });

    it("relays node-aware MCP tools with per-tool peer scopes", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a, { scopes: ["read"] }));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");

        raw.tunnel.sendFrame({ t: "call", id: 1, event: "mcpCall", args: ["stack_get", { stack: "demo" }] });
        await waitFor(() => lastAck(raw.frames, 1) !== undefined);
        expect(lastAck(raw.frames, 1)?.[0]).toMatchObject({
            ok: true,
            stack: { name: "demo", endpoint: "", tags: [] },
        });

        raw.tunnel.sendFrame({ t: "call", id: 2, event: "mcpCall", args: ["stack_delete", { stack: "demo" }] });
        await waitFor(() => lastAck(raw.frames, 2) !== undefined);
        expect(lastAck(raw.frames, 2)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: admin" });

        raw.tunnel.sendFrame({ t: "call", id: 3, event: "mcpCall", args: ["nodes_list", {}] });
        await waitFor(() => lastAck(raw.frames, 3) !== undefined);
        expect(lastAck(raw.frames, 3)?.[0]).toMatchObject({
            ok: false,
            msg: "Tool not allowed over peer tunnel: nodes_list",
        });

        raw.tunnel.sendFrame({ t: "call", id: 4, event: "mcpCall", args: ["stack_get", { stack: 123 }] });
        await waitFor(() => lastAck(raw.frames, 4) !== undefined);
        expect(lastAck(raw.frames, 4)?.[0]).toMatchObject({ ok: false, error: { code: "validation" } });

        raw.tunnel.sendFrame({ t: "call", id: 5, event: "mcpCall", args: ["stack_get"] });
        await waitFor(() => lastAck(raw.frames, 5) !== undefined);
        expect(lastAck(raw.frames, 5)?.[0]).toMatchObject({ ok: false, error: { code: "validation" } });

        raw.tunnel.sendFrame({ t: "call", id: 6, event: "mcpCall", args: [] });
        await waitFor(() => lastAck(raw.frames, 6) !== undefined);
        expect(lastAck(raw.frames, 6)?.[0]).toMatchObject({ ok: false, msg: "MCP tool name is required" });
    });

    it("rejects pending calls and fails offline calls on disconnect", async () => {
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b));
        a.manager.start();

        const raw = connectRawInitiator(a, b, { autoPong: false });
        await waitFor(() => a.manager.getStatus("node-b") === "online");

        const pendingReply = new Promise<unknown[]>((resolve) => {
            a.manager.call("node-b", "requestStackList", [], resolve);
        });
        await waitFor(() => raw.frames.some((frame) => frame.t === "call"));
        // No ack is sent by the raw peer; closing the tunnel rejects the pending call.
        raw.serverTunnel.close(1000, "test-close");
        await expect(pendingReply).resolves.toEqual([{ ok: false, msg: "Node disconnected" }]);
        expect(a.manager.getStatus("node-b")).toBe("offline");
        expect(a.runtime.terminalService.leaveAllSink).toHaveBeenCalledWith("peer:node-b");

        const offlineReply = await new Promise<unknown[]>((resolve) => {
            a.manager.call("node-b", "requestStackList", [], resolve);
        });
        expect(offlineReply).toEqual([{ ok: false, msg: "Node is offline" }]);
    });

    it("notifies the peer with a revoke frame before closing on removePeer", async () => {
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b));
        const browser = addBrowser(a);
        a.manager.start();

        const raw = connectRawInitiator(a, b);
        await waitFor(() => a.manager.getStatus("node-b") === "online");
        await waitFor(() => peerListPayload(browser)?.peers[0]?.status === "online");

        a.manager.removePeer("node-b", { notifyPeer: true });
        expect(raw.frames.some((frame) => frame.t === "revoke")).toBe(true);
        expect(a.peerService.get("node-b")).toBeUndefined();
        expect(a.manager.hasPeer("node-b")).toBe(false);
        expect(a.runtime.terminalService.leaveAllSink).toHaveBeenCalledWith("peer:node-b");
        expect(a.runtime.accessControl.cleanupEndpoint).toHaveBeenCalledWith("node-b");
        await waitFor(() => peerListPayload(browser)?.peers.length === 0);
    });

    it("dials the peer endpoint, exchanges info and proxies calls and broadcasts", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: null }));
        registerInbound("ws://node-b:5001/ws/peer", b);
        a.manager.start();
        b.manager.start();

        await waitFor(() => a.manager.getStatus("node-b") === "online" && b.manager.getStatus("node-a") === "online");
        expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual(["ws://node-b:5001/ws/peer"]);
        await waitFor(() => b.peerService.touched.some((entry) => entry.nodeId === "node-a" && entry.version === "1.5.0-test"));
        await waitFor(() => a.peerService.touched.some((entry) => entry.nodeId === "node-b" && entry.version === "1.5.0-test"));

        const reply = await new Promise<unknown[]>((resolve) => {
            a.manager.call("node-b", "requestStackList", [], resolve);
        });
        expect(reply[0]).toMatchObject({ ok: true, msg: "Updated" });
        await waitFor(() => b.runtime.sendStackList.mock.calls.length >= 2);

        const callsBefore = b.runtime.sendStackList.mock.calls.length;
        a.manager.broadcast("requestStackList", []);
        await waitFor(() => b.runtime.sendStackList.mock.calls.length > callsBefore);

        const remote = await new Promise<unknown[]>((resolve) => {
            b.manager.call("node-a", "getStackOperation", ["demo"], resolve);
        });
        expect(remote[0]).toEqual({ ok: true, operation: { endpoint: "node-a" } });
    });

    it("keeps the tunnel initiated by the smaller node id when both sides dial", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: "http://node-a:5001" }));
        const toA = registerInbound("ws://node-a:5001/ws/peer", a, true);
        const toB = registerInbound("ws://node-b:5001/ws/peer", b, true);
        a.manager.start();
        b.manager.start();

        await waitFor(() => FakeWebSocket.instances.length === 2 && FakeWebSocket.instances.every((ws) => ws.readyState === 1));
        toA.flush();
        toB.flush();

        await waitFor(() => FakeWebSocket.instances.some((ws) => ws.closed));
        const aToB = FakeWebSocket.instances.find((ws) => ws.url === "ws://node-b:5001/ws/peer");
        const bToA = FakeWebSocket.instances.find((ws) => ws.url === "ws://node-a:5001/ws/peer");
        expect(aToB?.closed).toBe(false);
        expect(bToA?.closed).toBe(true);
        expect(a.manager.getStatus("node-b")).toBe("online");
        expect(b.manager.getStatus("node-a")).toBe("online");
    });

    it("pushes stack lists to online peers with read scope only", async () => {
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { scopes: ["read"] }));
        a.manager.start();
        const raw = connectRawInitiator(a, b);
        await waitFor(() => a.manager.getStatus("node-b") === "online");
        expect(a.manager.hasReadyPeerWithScope("read")).toBe(true);

        a.manager.pushStackList({ demo: { name: "demo" } });
        await waitFor(() => raw.frames.some((frame) => frame.t === "agentEvent" && frame.event === "stackList"));
        const frame = raw.frames.find((item) => item.t === "agentEvent" && item.event === "stackList");
        expect(frame?.args).toEqual([{ ok: true, stackList: { demo: { name: "demo" } }, endpoint: "node-a" }]);

        a.manager.updatePeer("node-b", { scopes: [] });
        expect(a.manager.hasReadyPeerWithScope("read")).toBe(false);
        const before = raw.frames.length;
        a.manager.pushStackList({ demo: { name: "demo" } });
        expect(raw.frames.length).toBe(before);
    });

    it("propagates a remote rename from info frames and ignores invalid names", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        const browser = addBrowser(b);
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");
        expect(b.manager.listPayload().peers[0]?.name).toBe("Name node-a");

        raw.tunnel.sendFrame({ t: "info", name: "  Renamed A  ", version: "1.5.0" });
        await waitFor(() => b.manager.listPayload().peers[0]?.name === "Renamed A");
        expect(b.peerService.get("node-a")?.remote_name).toBe("Renamed A");
        await waitFor(() => peerListPayload(browser)?.peers[0]?.name === "Renamed A");

        raw.tunnel.sendFrame({ t: "info", name: "x".repeat(65), version: "1.5.1" });
        await waitFor(() => b.manager.listPayload().peers[0]?.version === "1.5.1");
        expect(b.manager.listPayload().peers[0]?.name).toBe("Renamed A");
    });

    it("stores remote capabilities from info frames and degrades to empty for invalid or missing values", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a, { capabilities: [PEER_CAPABILITY_MOVE_V2] }));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");
        expect(b.manager.listPayload().peers[0]?.capabilities).toEqual([PEER_CAPABILITY_MOVE_V2]);

        // Advertised capabilities are validated, deduplicated and persisted.
        raw.tunnel.sendFrame({
            t: "info",
            name: "A",
            version: "1.5.0",
            capabilities: [...PEER_CAPABILITIES, "move-v2"],
        });
        await waitFor(() => b.manager.listPayload().peers[0]?.capabilities.length === PEER_CAPABILITIES.length);
        expect(b.manager.listPayload().peers[0]?.capabilities).toEqual(PEER_CAPABILITIES);
        expect(b.peerService.get("node-a")?.capabilities).toBe(JSON.stringify(PEER_CAPABILITIES));

        // An over-long capability invalidates the whole list.
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: ["x".repeat(65)] });
        await waitFor(() => b.peerService.get("node-a")?.capabilities === "[]");
        expect(b.manager.listPayload().peers[0]?.capabilities).toEqual([]);

        // A non-array value is ignored as well.
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: "move-v2" });
        await waitFor(() => b.manager.listPayload().peers[0]?.capabilities.length === 0);

        // Peers without the field (older versions) fall back to an empty list.
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: ["move-v2"] });
        await waitFor(() => b.manager.listPayload().peers[0]?.capabilities.length === 1);
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0" });
        await waitFor(() => b.manager.listPayload().peers[0]?.capabilities.length === 0);
    });

    it("verifies remote gateway descriptors and pushes local descriptor changes", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");

        const now = Date.now();
        const remoteGateway = generateNodeKeys();
        const credential = issueGatewayCredential({
            nodeId: "node-a",
            gatewayEdPublicKey: remoteGateway.edPublicKey,
            gatewayXPublicKey: remoteGateway.xPublicKey,
            identityEdPrivateKey: a.identity.keys.edPrivateKey,
            notBefore: new Date(now - 60_000).toISOString(),
            expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
        });
        const descriptor = { credential, udpPort: 8443, wsPort: 8444 };
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: PEER_CAPABILITIES, gateway: descriptor });
        await waitFor(() => b.peerService.get("node-a")?.gateway_data !== null);
        expect(JSON.parse(b.peerService.get("node-a")!.gateway_data!)).toEqual(descriptor);

        // A descriptor signed by another identity key is rejected and clears the stored one.
        const forgedKeys = generateNodeKeys();
        raw.tunnel.sendFrame({
            t: "info",
            name: "A",
            version: "1.5.0",
            capabilities: PEER_CAPABILITIES,
            gateway: { ...descriptor, udpPort: 9443, credential: { ...credential, gatewayEdPublicKey: forgedKeys.edPublicKey } },
        });
        await waitFor(() => b.peerService.get("node-a")?.gateway_data === null);
        // A missing descriptor also clears it.
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: PEER_CAPABILITIES, gateway: descriptor });
        await waitFor(() => b.peerService.get("node-a")?.gateway_data !== null);
        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: PEER_CAPABILITIES });
        await waitFor(() => b.peerService.get("node-a")?.gateway_data === null);

        // The local descriptor is included in info frames and pushed when it changes.
        const localGateway = generateNodeKeys();
        const localCredential = issueGatewayCredential({
            nodeId: "node-b",
            gatewayEdPublicKey: localGateway.edPublicKey,
            gatewayXPublicKey: localGateway.xPublicKey,
            identityEdPrivateKey: b.identity.keys.edPrivateKey,
            notBefore: new Date(now - 60_000).toISOString(),
            expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
        });
        const localDescriptor = { credential: localCredential, udpPort: 8008, wsPort: 8009 };
        b.runtime.gateway = { getLocalGatewayDescriptor: async () => localDescriptor };
        raw.frames.length = 0;
        await b.manager.refreshLocalGatewayInfo();
        await waitFor(() => raw.frames.some((frame) => frame.t === "info" && frame.gateway !== undefined));
        expect(raw.frames.find((frame) => frame.t === "info" && frame.gateway !== undefined)?.gateway).toEqual(localDescriptor);
        // Unchanged descriptors do not trigger another frame.
        const count = raw.frames.length;
        await b.manager.refreshLocalGatewayInfo();
        expect(raw.frames.length).toBe(count);
    });

    it("notifies gateway peer hooks and relays scoped route announcements", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        const gateway = {
            getLocalGatewayDescriptor: vi.fn(async () => null),
            handlePeerReady: vi.fn(),
            handlePeerOffline: vi.fn(),
            handlePeerChanged: vi.fn(),
            receivePeerAnnouncements: vi.fn(() => ({ accepted: 1, stored: true })),
        };
        b.runtime.gateway = gateway;
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");
        await waitFor(() => gateway.handlePeerReady.mock.calls.length > 0);
        expect(gateway.handlePeerReady).toHaveBeenCalledWith("node-a");

        raw.tunnel.sendFrame({ t: "info", name: "A", version: "1.5.0", capabilities: PEER_CAPABILITIES });
        await waitFor(() => gateway.handlePeerChanged.mock.calls.length > 0);
        expect(gateway.handlePeerChanged).toHaveBeenCalledWith("node-a");

        const payload = { routes: [], endpoint: "node-a" };
        raw.tunnel.sendFrame({ t: "call", id: 41, event: "gatewayAnnounceRoutes", args: [payload] });
        await waitFor(() => lastAck(raw.frames, 41) !== undefined);
        expect(gateway.receivePeerAnnouncements).toHaveBeenCalledWith("node-a", payload);
        expect(lastAck(raw.frames, 41)?.[0]).toMatchObject({ ok: true, accepted: 1, stored: true });

        // Announcements require the peer read scope.
        b.manager.updatePeer("node-a", { scopes: [] });
        gateway.receivePeerAnnouncements.mockClear();
        raw.tunnel.sendFrame({ t: "call", id: 42, event: "gatewayAnnounceRoutes", args: [payload] });
        await waitFor(() => lastAck(raw.frames, 42) !== undefined);
        expect(lastAck(raw.frames, 42)?.[0]).toMatchObject({ ok: false, msg: "Peer lacks required scope: read" });
        expect(gateway.receivePeerAnnouncements).not.toHaveBeenCalled();

        raw.serverTunnel.close(1000, "test-close");
        await waitFor(() => gateway.handlePeerOffline.mock.calls.length > 0);
        expect(gateway.handlePeerOffline).toHaveBeenCalledWith("node-a");
    });

    it("pushes a fresh info frame to ready peers after a local rename", async () => {
        const b = setupNode("node-b");
        const a = setupNode("node-a");
        b.peerService.add(rowFor(a));
        b.manager.start();
        const raw = connectRawInitiator(b, a);
        await waitFor(() => b.manager.getStatus("node-a") === "online");
        raw.frames.length = 0;

        b.identity.updateName("Home Server");
        b.manager.pushInfo();
        await waitFor(() => raw.frames.some((frame) => frame.t === "info" && frame.name === "Home Server"));
        expect(raw.frames.find((frame) => frame.t === "info")).toEqual({
            t: "info",
            name: "Home Server",
            version: "1.5.0-test",
            url: null,
            capabilities: PEER_CAPABILITIES,
        });
    });

    it("closes outbound sockets with a WebSocket-valid close code on dispose", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: null }));
        registerInbound("ws://node-b:5001/ws/peer", b);
        a.manager.start();
        b.manager.start();
        await waitFor(() => a.manager.getStatus("node-b") === "online" && b.manager.getStatus("node-a") === "online");
        const outbound = FakeWebSocket.instances.find((ws) => ws.url === "ws://node-b:5001/ws/peer");
        expect(outbound).toBeDefined();

        // The manager closes the tunnel with 1001; the adapter must map it to 1000.
        a.manager.dispose();
        expect(outbound?.closed).toBe(true);
        expect(outbound?.closeCalls.length).toBeGreaterThan(0);
        for (const call of outbound?.closeCalls ?? []) {
            expect(call.code === undefined || call.code === 1000 || (call.code >= 3000 && call.code <= 4999)).toBe(true);
        }
        expect(outbound?.closeCalls[outbound.closeCalls.length - 1]?.code).toBe(1000);
        await waitFor(() => b.manager.getStatus("node-a") === "offline");
    });

    it("rejects an inbound reconnect early when a preferred outbound tunnel is ready", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: null }));
        registerInbound("ws://node-b:5001/ws/peer", b);
        a.manager.start();
        b.manager.start();
        await waitFor(() => a.manager.getStatus("node-b") === "online" && b.manager.getStatus("node-a") === "online");

        // node-a < node-b and node-a holds the ready outbound tunnel: reject the
        // inbound candidate from node-b during the handshake, before it is ready.
        const raw = connectRawInitiator(a, b);
        expect(raw.pair.b.closedInfo?.reason).toBe("unknown-peer");
        expect(raw.pair.b.closedInfo?.code).toBe(1008);
        expect(raw.serverTunnel.isReady()).toBe(false);
        expect(raw.tunnel.isReady()).toBe(false);
        expect(a.manager.getStatus("node-b")).toBe("online");
        expect(b.manager.getStatus("node-a")).toBe("online");
        await expect(a.manager.ping("node-b")).resolves.toBeGreaterThanOrEqual(0);
    });

    it("replaces a stale inbound tunnel with the peer's newer inbound connection", async () => {
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b));
        a.manager.start();
        const first = connectRawInitiator(a, b);
        await waitFor(() => a.manager.getStatus("node-b") === "online");

        const second = connectRawInitiator(a, b);
        expect(second.serverTunnel.isReady()).toBe(true);
        expect(first.serverTunnel.isReady()).toBe(false);
        expect(first.pair.b.closedInfo).toEqual({ code: 1000, reason: "replaced" });
        expect(a.manager.getStatus("node-b")).toBe("online");
        await expect(a.manager.ping("node-b")).resolves.toBeGreaterThanOrEqual(0);
    });

    it("waits before redialing after a ready tunnel closes and backs off on rejection", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: null }));
        registerInbound("ws://node-b:5001/ws/peer", b);
        a.manager.start();
        b.manager.start();
        await waitFor(() => a.manager.getStatus("node-b") === "online" && b.manager.getStatus("node-a") === "online");
        expect(FakeWebSocket.instances).toHaveLength(1);

        // Removing the peer on B closes the ready tunnel; A must not redial in a tight loop.
        b.manager.removePeer("node-a");
        await waitFor(() => a.manager.getStatus("node-b") === "offline");
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(FakeWebSocket.instances).toHaveLength(1);

        // After the ~250ms redial delay A retries once and then backs off after rejection.
        await waitFor(() => FakeWebSocket.instances.length === 2, 1500);
        await waitFor(() => FakeWebSocket.instances[1].closed);
        const attemptsAfterReject = FakeWebSocket.instances.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(FakeWebSocket.instances).toHaveLength(attemptsAfterReject);
    });

    it("bounds dial attempts when a replacement dialer is rejected before ready", async () => {
        vi.stubGlobal("WebSocket", FakeWebSocket);
        const a = setupNode("node-a");
        const b = setupNode("node-b");
        a.peerService.add(rowFor(b, { url: "http://node-b:5001" }));
        b.peerService.add(rowFor(a, { url: null }));
        registerInbound("ws://node-b:5001/ws/peer", b);
        a.manager.start();
        b.manager.start();
        await waitFor(() => a.manager.getStatus("node-b") === "online" && b.manager.getStatus("node-a") === "online");

        // A replacement node-b dials node-a while node-a's preferred outbound tunnel is ready.
        registerInbound("ws://node-a:5001/ws/peer", a);
        const replacement = setupNode("node-b");
        replacement.peerService.add(rowFor(a, { url: "http://node-a:5001" }));
        replacement.manager.start();
        await waitFor(() => FakeWebSocket.instances.some((ws) => ws.url === "ws://node-a:5001/ws/peer"));
        await waitFor(() => replacement.manager.getStatus("node-a") === "offline", 1000);
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(FakeWebSocket.instances.filter((ws) => ws.url === "ws://node-a:5001/ws/peer")).toHaveLength(1);
        expect(a.manager.getStatus("node-b")).toBe("online");
    });
});
