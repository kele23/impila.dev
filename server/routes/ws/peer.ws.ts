import { defineWebSocketHandler } from "nitro";
import { log } from "../../log";
import { normalizeWebSocketClose } from "../../peer/transport";
import type { PeerTunnel, PeerTransport } from "../../peer/tunnel";
import { getRuntime } from "../../runtime-singleton";

/** Inbound peer tunnels keyed by crossws peer id. */
const tunnels = new Map<string, PeerTunnel>();
const decoder = new TextDecoder();

function decodeRawData(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        return raw;
    }
    if (raw instanceof Uint8Array) {
        return decoder.decode(raw);
    }
    if (raw instanceof ArrayBuffer) {
        return decoder.decode(new Uint8Array(raw));
    }
    if (ArrayBuffer.isView(raw)) {
        return decoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
    return undefined;
}

/**
 * Inbound peer WebSocket route (`/ws/peer`). Server-to-server only: it never
 * creates a browser ClientSession and never logs frame payloads.
 */
export default defineWebSocketHandler({
    open(peer) {
        const runtime = getRuntime();
        if (!runtime) {
            log.error("peer-ws", "Runtime is not initialized");
            peer.close(1011, "Server not ready");
            return;
        }
        const transport: PeerTransport = {
            send: (text: string) => {
                try {
                    peer.send(text);
                } catch (error) {
                    log.debug("peer-ws", "Failed to send peer frame: " + (error instanceof Error ? error.message : String(error)));
                }
            },
            close: (code?: number, reason?: string) => {
                const safe = normalizeWebSocketClose(code, reason);
                try {
                    peer.close(safe.code, safe.reason);
                } catch (error) {
                    log.debug("peer-ws", "Failed to close peer socket: " + (error instanceof Error ? error.message : String(error)));
                }
            },
        };
        try {
            const tunnel = runtime.peerManager.acceptInbound(transport);
            tunnels.set(String(peer.id), tunnel);
        } catch (error) {
            log.error("peer-ws", "Failed to accept inbound peer tunnel: " + (error instanceof Error ? error.message : String(error)));
            try {
                peer.close(1011, "Peer tunnel unavailable");
            } catch {
                // ignore
            }
        }
    },

    message(peer, message) {
        const tunnel = tunnels.get(String(peer.id));
        if (!tunnel) {
            return;
        }
        const rawData = (message as { rawData?: unknown }).rawData;
        const text = decodeRawData(rawData);
        if (text === undefined) {
            return;
        }
        try {
            tunnel.handleMessage(text);
        } catch (error) {
            log.debug("peer-ws", "Failed to handle peer frame: " + (error instanceof Error ? error.message : String(error)));
        }
    },

    close(peer) {
        const id = String(peer.id);
        const tunnel = tunnels.get(id);
        tunnels.delete(id);
        tunnel?.close(1000, "transport-closed");
    },

    error(peer, error) {
        log.debug("peer-ws", "WebSocket error: " + (error instanceof Error ? error.message : String(error)));
    },
});
