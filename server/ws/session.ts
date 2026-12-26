import type { LooseObject } from "../../common/util-common";
import { log } from "../log";
import { AgentManager, type AgentManagerSession } from "../services/agent-manager";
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
}

/**
 * One WebSocket client connection. Owns its login state, agent manager and
 * terminal memberships. Implements both TerminalSink and the AgentManager
 * session surface.
 */
export class ClientSession implements TerminalSink, AgentManagerSession {
    readonly id: string;
    readonly endpoint: string;
    readonly remoteAddress: string;
    readonly forwardedFor?: string;
    readonly realIp?: string;
    userID?: number;
    connected = true;
    readonly agentManager: AgentManager;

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
        this.agentManager = new AgentManager(this, runtime.agentService);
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
        this.sendRaw({ t: "agentEvent", event, args });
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
