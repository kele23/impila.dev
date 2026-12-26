import { defineWebSocketHandler } from "nitro";
import { log } from "../log";
import { getRuntime } from "../runtime-singleton";
import { handleClientMessage } from "../ws/dispatch";
import { checkOrigin } from "../ws/origin";
import type { WsPeerLike } from "../ws/session";

export default defineWebSocketHandler({
    upgrade(request) {
        const check = checkOrigin(request);
        if (!check.ok) {
            throw new Response(JSON.stringify({ error: "Origin not allowed" }), {
                status: check.status ?? 403,
                headers: { "content-type": "application/json" },
            });
        }

        const url = new URL(request.url);
        const endpoint = url.searchParams.get("endpoint") ?? "";

        return {
            context: { endpoint },
        };
    },

    open(peer) {
        const runtime = getRuntime();
        if (!runtime) {
            log.error("ws", "Runtime is not initialized");
            peer.close(1011, "Server not ready");
            return;
        }
        const context = peer.context as { endpoint?: string } | undefined;
        runtime.createSession(peer as unknown as WsPeerLike, context);
    },

    message(peer, message) {
        const runtime = getRuntime();
        const session = runtime?.getSession(String(peer.id));
        if (!session) {
            return;
        }
        handleClientMessage(session, (message as { rawData?: unknown }).rawData);
    },

    close(peer) {
        const runtime = getRuntime();
        runtime?.removeSession(String(peer.id));
    },

    error(peer, error) {
        log.debug("ws", "WebSocket error: " + (error instanceof Error ? error.message : String(error)));
    },
});
