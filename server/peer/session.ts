import type { LooseObject } from "../../common/util-common";
import type { Runtime } from "../runtime";
import type { TerminalSink } from "../services/terminals";
import type { PeerRpcFrame } from "./tunnel";

/**
 * Session surface for events invoked by a remote peer over its tunnel. It
 * implements the same push/terminal-sink contract as a browser ClientSession,
 * with the local node id as endpoint so stacks, terminals and events line up
 * with what the remote browser expects.
 */
export class PeerSession implements TerminalSink {
    readonly id: string;
    readonly peerNodeId: string;
    readonly endpoint: string;
    readonly userID = 0;
    readonly peerAuthorized = true;
    connected = true;
    readonly runtime: Runtime;

    constructor(
        runtime: Runtime,
        peerNodeId: string,
        private readonly send: (frame: PeerRpcFrame) => void,
    ) {
        this.runtime = runtime;
        this.peerNodeId = peerNodeId;
        this.id = "peer:" + peerNodeId;
        this.endpoint = runtime.peerManager.localNodeId;
    }

    isConnected(): boolean {
        return this.connected;
    }

    markDisconnected() {
        this.connected = false;
    }

    private sendRaw(frame: PeerRpcFrame) {
        if (!this.connected) {
            return;
        }
        try {
            this.send(frame);
        } catch {
            // The owning tunnel is already closed; nothing to push.
        }
    }

    /** Top-level server push (browser `event` frame). */
    sendEvent(event: string, ...args: unknown[]) {
        this.sendRaw({ t: "event", event, args });
    }

    /** Node-wrapped server push (browser `agentEvent` frame). */
    sendAgentEvent(event: string, ...args: unknown[]) {
        this.sendRaw({ t: "agentEvent", event, args });
    }

    sendAck(id: number, args: unknown[]) {
        this.sendRaw({ t: "ack", id, args });
    }

    /** Legacy emitAgent helper: stamps endpoint on the first object argument. */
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

    /** Lifecycle is owned by the peer tunnel; closing the session is a no-op. */
    close() {}
}
