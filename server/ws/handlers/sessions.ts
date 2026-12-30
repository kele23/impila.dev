import { log } from "../../log";
import { callbackError, ValidationError } from "../../util";
import type { RpcContext, RpcHandler } from "../context";
import type { ClientSession } from "../session";
import { enforceStepUpForAction } from "../step-up";

function clientSession(ctx: RpcContext): ClientSession {
    return ctx.session as ClientSession;
}

interface ListSessionsOptions {
    all: boolean;
    userId?: number;
    includeRevoked: boolean;
}

function parseListOptions(raw: unknown): Partial<ListSessionsOptions> {
    if (raw === undefined || raw === null) {
        return {};
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new ValidationError("Session options must be an object");
    }
    const data = raw as Record<string, unknown>;
    const options: Partial<ListSessionsOptions> = {};
    if (data.all !== undefined) {
        if (typeof data.all !== "boolean") {
            throw new ValidationError("all must be a boolean");
        }
        options.all = data.all;
    }
    if (data.userId !== undefined) {
        if (typeof data.userId !== "number" || !Number.isInteger(data.userId) || data.userId <= 0) {
            throw new ValidationError("Invalid user id");
        }
        options.userId = data.userId;
    }
    if (data.includeRevoked !== undefined) {
        if (typeof data.includeRevoked !== "boolean") {
            throw new ValidationError("includeRevoked must be a boolean");
        }
        options.includeRevoked = data.includeRevoked;
    }
    return options;
}

/** Revoke the current browser session and disconnect its socket(s). No step-up: this only removes access. */
const logout: RpcHandler = async (ctx, _args, reply) => {
    const session = clientSession(ctx);
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        const authSessionId = session.authSessionId;
        if (authSessionId) {
            ctx.runtime.stepUp.revokeSession(session.id);
            ctx.runtime.auth.revokeSession(authSessionId, "logout");
            log.info("auth", `User ${actor.username} logged out; browser session revoked`);
        }
        reply({ ok: true });
        if (authSessionId) {
            ctx.runtime.disconnectAuthSession(authSessionId, { skipRefreshSocketId: session.id });
        } else {
            try {
                session.close(1000, "logout");
            } catch {
                // ignore
            }
            ctx.runtime.removeSession(session.id);
        }
    } catch (e) {
        callbackError(e, reply);
    }
};

const listSessions: RpcHandler = async (ctx, args, reply) => {
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        const options = parseListOptions(args[0]);
        let userId: number | undefined = actor.id;
        if (options.all === true) {
            ctx.runtime.authz.requireAdmin(actor.id);
            userId = undefined;
        } else if (options.userId !== undefined) {
            if (options.userId !== actor.id) {
                ctx.runtime.authz.requireAdmin(actor.id);
            }
            userId = options.userId;
        }
        const sessions = ctx.runtime.auth.listSessions({ userId, includeRevoked: options.includeRevoked === true });
        const currentSessionId = clientSession(ctx).authSessionId;
        reply({
            ok: true,
            sessions: sessions.map((session) => ({
                ...session,
                current: currentSessionId !== undefined && session.id === currentSessionId,
            })),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const revokeSession: RpcHandler = async (ctx, args, reply) => {
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        const [rawId] = args;
        if (typeof rawId !== "string" || rawId.length === 0 || rawId.length > 200) {
            throw new ValidationError("Invalid session id");
        }
        const target = ctx.runtime.auth.getSession(rawId);
        if (!target) {
            throw new Error("Session not found");
        }
        if (target.user_id !== actor.id) {
            ctx.runtime.authz.requireAdmin(actor.id);
            await enforceStepUpForAction(ctx, "revokeSession", ctx.stepUpGrant);
        }
        const changed = target.revoked_at === null;
        if (changed) {
            const reason = target.user_id === actor.id ? "self-revoke" : `admin-revoke:${actor.id}`;
            ctx.runtime.auth.revokeSession(rawId, reason);
            const scope = target.user_id === actor.id ? "own" : `user ${target.user_id}`;
            log.info("auth", `Session revoked (${scope}) by ${actor.username}`);
        }
        reply({ ok: true, revoked: changed });
        ctx.runtime.disconnectAuthSession(rawId);
    } catch (e) {
        callbackError(e, reply);
    }
};

export const sessionHandlers: Record<string, RpcHandler> = {
    logout,
    listSessions,
    revokeSession,
};
