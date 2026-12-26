import { ALL_ENDPOINTS } from "../../common/util-common";
import { callbackError } from "../util";
import { log } from "../log";
import type { ClientSession } from "./session";
import type { RpcContext, RpcHandler, RpcReply } from "./context";
import { mainHandlers } from "./handlers/auth-settings";
import { fileHandlers } from "./handlers/files";
import { peerHandlers } from "./handlers/peers";
import { stackHandlers } from "./handlers/stacks";
import { terminalHandlers } from "./handlers/terminals";
import { tokenHandlers } from "./handlers/tokens";
import { userHandlers } from "./handlers/users";
import { passkeyHandlers } from "./handlers/passkeys";

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Top-level C->S events (old socket.emit(event, ...args)). */
const topHandlers: Record<string, RpcHandler> = {
    ...mainHandlers,
    ...peerHandlers,
    ...fileHandlers,
    ...tokenHandlers,
    ...userHandlers,
    ...passkeyHandlers,
};

/** Agent-wrapped C->S events (old socket.emit("agent", endpoint, event, ...args)). */
const agentHandlers: Record<string, RpcHandler> = {
    ...stackHandlers,
    ...terminalHandlers,
};

const PUBLIC_TOP_EVENTS = new Set([
    "setup",
    "login",
    "loginByToken",
    "getInviteInfo",
    "redeemInvite",
    "startPasskeyAuthentication",
    "finishPasskeyAuthentication",
    "loginWithRecoveryCode",
]);

const SELF_SERVICE_TOP_EVENTS = new Set([
    "changePassword",
    "getCurrentUser",
    "disconnectOtherSocketClients",
    "composerize",
    "getPasskeyStatus",
    "startPasskeyRegistration",
    "finishPasskeyRegistration",
    "startPasskeyStepUp",
    "finishPasskeyStepUp",
    "removePasskey",
]);

/**
 * Coarse Phase 1 authorization gate for top-level events: any active user may
 * call self-service events, only admins may call everything else. Stack-level
 * grants (Phase 3) replace the agent-handler gate with per-stack checks.
 */
function authorizeTopEvent(session: ClientSession, event: string) {
    if (PUBLIC_TOP_EVENTS.has(event)) {
        return;
    }
    session.runtime.authz.requireUser(session.userID);
    if (!SELF_SERVICE_TOP_EVENTS.has(event)) {
        session.runtime.authz.requireAdmin(session.userID);
    }
}

function makeReply(session: ClientSession, id: number | undefined): RpcReply {
    let replied = false;
    return (...args: unknown[]) => {
        if (replied) {
            return;
        }
        replied = true;
        if (typeof id === "number") {
            session.sendAck(id, args);
        }
    };
}

async function invoke(table: Record<string, RpcHandler>, event: string, ctx: RpcContext, args: unknown[], reply: RpcReply) {
    const handler = table[event];
    if (!handler) {
        log.debug("ws", "Unknown event: " + event);
        return;
    }
    try {
        await handler(ctx, args, reply);
    } catch (error) {
        if (error instanceof Error) {
            log.error("ws", `Event ${event} failed: ${error.stack ?? error.message}`);
        } else {
            log.error("ws", `Event ${event} failed: ${String(error)}`);
        }
    }
}

export async function dispatchCall(session: ClientSession, event: string, args: unknown[], id?: number) {
    if (!topHandlers[event]) {
        log.debug("ws", "Unknown event: " + event);
        return;
    }
    const ctx = { runtime: session.runtime, session };
    const reply = makeReply(session, id);
    try {
        authorizeTopEvent(session, event);
    } catch (error) {
        if (error instanceof Error) {
            log.warn("authz", `Denied event ${event}: ${error.message}`);
        }
        callbackError(error, reply);
        return;
    }
    await invoke(topHandlers, event, ctx, args, reply);
}

export async function dispatchCallAgent(session: ClientSession, endpoint: string, eventName: string, args: unknown[], id?: number) {
    const ctx = { runtime: session.runtime, session };
    const reply = makeReply(session, id);

    try {
        // Phase 1: all stack/terminal agent events are admin-only. Phase 3
        // replaces this with per-endpoint/per-tag stack authorization.
        session.runtime.authz.requireAdmin(session.userID);

        // Check Type
        if (typeof endpoint !== "string") {
            throw new Error("Endpoint must be a string: " + endpoint);
        }
        if (typeof eventName !== "string") {
            throw new Error("Event name must be a string");
        }

        if (endpoint === ALL_ENDPOINTS) {
            // Send to all endpoints (remote only; never local)
            log.debug("peer", "Sending to all endpoints: " + eventName);
            session.runtime.peerManager.broadcast(eventName, args);
        } else if (!endpoint || endpoint === session.endpoint) {
            // Direct connection or matching endpoint
            log.debug("peer", "Matched endpoint: " + eventName);
            await invoke(agentHandlers, eventName, ctx, args, reply);
        } else if (session.runtime.peerManager.hasPeer(endpoint)) {
            log.debug("peer", "Proxying request to " + endpoint + " for " + eventName);
            session.runtime.peerManager.call(endpoint, eventName, args, (replyArgs) => {
                reply(...replyArgs);
            });
        } else {
            log.debug("peer", "Unknown node: " + endpoint);
            reply({ ok: false, msg: "Unknown node: " + endpoint });
        }
    } catch (e) {
        if (e instanceof Error) {
            log.warn("agent", e.message);
        }
    }
}

/**
 * Process one WebSocket text frame according to the WS RPC envelope.
 * Binary frames close 1003, malformed JSON closes 1003 and frames above
 * 16 MiB close 1009.
 */
export function handleClientMessage(session: ClientSession, rawData: unknown) {
    if (typeof rawData !== "string") {
        session.close(1003, "Binary frames are not supported");
        return;
    }

    if (Buffer.byteLength(rawData, "utf8") > MAX_FRAME_BYTES) {
        session.close(1009, "Message too big");
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawData);
    } catch {
        session.close(1003, "Malformed JSON");
        return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        session.close(1003, "Malformed frame");
        return;
    }

    const frame = parsed as Record<string, unknown>;

    switch (frame.t) {
        case "ping":
            session.sendPong();
            return;
        case "call": {
            if (typeof frame.event !== "string") {
                log.debug("ws", "Ignoring call without event");
                return;
            }
            const args = Array.isArray(frame.args) ? frame.args : [];
            const id = typeof frame.id === "number" ? frame.id : undefined;
            void dispatchCall(session, frame.event, args, id);
            return;
        }
        case "callAgent": {
            const endpoint = frame.endpoint;
            const eventName = frame.event;
            if (typeof endpoint !== "string") {
                log.warn("agent", "Endpoint must be a string: " + endpoint);
                return;
            }
            if (typeof eventName !== "string") {
                log.warn("agent", "Event name must be a string");
                return;
            }
            const args = Array.isArray(frame.args) ? frame.args : [];
            const id = typeof frame.id === "number" ? frame.id : undefined;
            void dispatchCallAgent(session, endpoint, eventName, args, id);
            return;
        }
        default:
            log.debug("ws", "Unknown frame type: " + String(frame.t));
    }
}
