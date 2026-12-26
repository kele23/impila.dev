import type { LooseObject } from "../../common/util-common";
import { log } from "../log";
import type { TerminalSink } from "../services/terminals";
import type { Runtime } from "../runtime";

/** Structural subset of a crossws peer used by ClientSession. */
export interface WsPeerLike {
    id: string;
    send(data: string | Uint8Array): unknown;
    close(code?: number, reason?: string): unknown;
    remoteAddress?: string;
    request?: { headers?: { get(name: string): string | null } };
}

export interface SessionOptions {
    endpoint: string;
    remoteAddress?: string;
    forwardedFor?: string;
    realIp?: string;
    origin?: string;
}

/**
 * One browser WebSocket client connection. Owns its login state and
 * terminal memberships, and implements TerminalSink.
 */
export class ClientSession implements TerminalSink {
    readonly id: string;
    readonly endpoint: string;
    readonly remoteAddress: string;
    readonly forwardedFor?: string;
    readonly realIp?: string;
    readonly origin?: string;
    userID?: number;
    /** Set after a recovery-code login so the user can enroll a replacement passkey. */
    recoverySetupUntil?: number;
    connected = true;

    constructor(
        readonly runtime: Runtime,
        private peer: WsPeerLike,
        options: SessionOptions,
    ) {
        this.id = peer.id;
        this.endpoint = options.endpoint ?? "";
        this.remoteAddress = options.remoteAddress ?? peer.remoteAddress ?? "";
        this.forwardedFor = options.forwardedFor;
        this.realIp = options.realIp;
        this.origin = options.origin;
    }

    isConnected(): boolean {
        return this.connected;
    }

    markDisconnected() {
        this.connected = false;
    }

    close(code = 1000, reason?: string) {
        try {
            this.peer.close(code, reason);
        } catch (e) {
            if (e instanceof Error) {
                log.debug("ws", "Failed to close peer: " + e.message);
            }
        }
    }

    private sendRaw(frame: Record<string, unknown>) {
        if (!this.connected) {
            return;
        }
        try {
            this.peer.send(JSON.stringify(frame));
        } catch (e) {
            if (e instanceof Error) {
                log.debug("ws", "Failed to send frame: " + e.message);
            }
        }
    }

    /** Top-level server push (old socket.emit(event, ...args)). */
    sendEvent(event: string, ...args: unknown[]) {
        this.sendRaw({ t: "event", event, args });
    }

    /** Agent-wrapped server push (old socket.emit("agent", event, ...args)). */
    sendAgentEvent(event: string, ...args: unknown[]) {
        // TODO(security): only stackList is filtered per user here. Other
        // peer-relayed agent events (for example remote terminal output) are
        // still forwarded to every logged-in session, and peerList exposes
        // all paired-node metadata to any logged-in user; both need
        // per-instance/tag filtering once the peer event model carries the
        // owning stack context.
        if (event === "stackList") {
            const filtered = this.filterStackListArgs(args);
            if (!filtered) {
                return;
            }
            args = filtered;
        }
        this.sendRaw({ t: "agentEvent", event, args });
    }

    /**
     * Apply the logged-in user's instance and tag grants to local and relayed
     * stack lists, and inject the tag names owned by this instance's database.
     */
    private filterStackListArgs(args: unknown[]): unknown[] | null {
        const raw = args[0];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            return args;
        }
        const payload = raw as { endpoint?: unknown; stackList?: unknown };
        if (!payload.stackList || typeof payload.stackList !== "object" || Array.isArray(payload.stackList)) {
            return args;
        }
        const endpoint = typeof payload.endpoint === "string" ? payload.endpoint : this.endpoint;
        const user = this.runtime.authz.findActiveUser(this.userID);
        if (!user) {
            return null;
        }
        const filtered: Record<string, unknown> = {};
        for (const [name, stack] of Object.entries(payload.stackList as Record<string, unknown>)) {
            if (!this.runtime.authz.canViewStack(user, endpoint, name)) {
                continue;
            }
            const tags = this.runtime.authz.getStackTags(endpoint, name);
            filtered[name] = stack && typeof stack === "object" ? { ...(stack as object), tags } : stack;
        }
        return [{ ...payload, endpoint, stackList: filtered }, ...args.slice(1)];
    }

    sendAck(id: number, args: unknown[]) {
        this.sendRaw({ t: "ack", id, args });
    }

    sendPong() {
        this.sendRaw({ t: "pong" });
    }

    /**
     * Legacy emitAgent helper: stamps endpoint on the first object argument
     * then pushes an agentEvent.
     */
    emitAgent(eventName: string, ...args: unknown[]) {
        const obj = args[0];
        if (obj && typeof obj === "object") {
            (obj as LooseObject).endpoint = this.endpoint;
        }
        this.sendAgentEvent(eventName, ...args);
    }

    // TerminalSink
    onTerminalWrite(terminalName: string, data: string) {
        this.sendAgentEvent("terminalWrite", terminalName, data);
    }

    onTerminalExit(terminalName: string, exitCode: number) {
        this.sendAgentEvent("terminalExit", terminalName, exitCode);
    }
}
