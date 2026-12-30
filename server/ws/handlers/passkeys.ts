import { log } from "../../log";
import { publicAuthIpLimiter } from "../../rate-limiter";
import { callbackError, ValidationError } from "../../util";
import type { RpcContext, RpcHandler } from "../context";
import type { ClientSession } from "../session";

/**
 * Passkey, step-up and recovery RPCs are browser-only top-level events; peer
 * tunnels only dispatch stack/terminal handlers, so the session is always a
 * browser ClientSession here.
 */
function clientSession(ctx: RpcContext): ClientSession {
    return ctx.session as ClientSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recoverySessionActive(ctx: RpcContext): boolean {
    return (clientSession(ctx).recoverySetupUntil ?? 0) > Date.now();
}

async function allowPublicAttempt(ctx: RpcContext, reply: (res: object) => void): Promise<boolean> {
    const clientIP = await ctx.runtime.getClientIP(clientSession(ctx));
    const decision = publicAuthIpLimiter.hit(clientIP);
    if (!decision.allowed) {
        reply({ ok: false, msg: "Too frequently, try again later." });
        log.info("auth", `Too many passkey/recovery attempts. IP=${clientIP}`);
        return false;
    }
    return true;
}

const getPasskeyStatus: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        reply({
            ok: true,
            ...ctx.runtime.passkeys.getStatus(user.id),
            recoveryBypass: recoverySessionActive(ctx),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const startPasskeyRegistration: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = isRecord(rawData) ? rawData : {};
        const result = await ctx.runtime.passkeys.startRegistration(
            user.id,
            {
                currentPassword: data.currentPassword,
                stepUpToken: data.stepUpToken,
                label: data.label,
                recoveryBypass: recoverySessionActive(ctx),
                sessionId: clientSession(ctx).id,
            },
            clientSession(ctx).origin,
        );
        reply({
            ok: true,
            flowId: result.flowId,
            options: result.options,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const finishPasskeyRegistration: RpcHandler = async (ctx, args, reply) => {
    const [flowId, response] = args;
    try {
        ctx.runtime.authz.requireUser(ctx.session.userID);
        const session = clientSession(ctx);
        const result = await ctx.runtime.passkeys.finishRegistration(flowId, response, session.origin, ctx.session.userID);
        let token: string | undefined;
        if (result.firstPasskey) {
            ctx.runtime.auth.revokeSessionsForUser(result.user.id, "passkey-enrollment");
            const issued = ctx.runtime.auth.createSessionToken(result.user, ctx.runtime.jwtSecret);
            session.authSessionId = issued.sessionId;
            token = issued.token;
            // The newly passwordless account may have other live sessions; drop them.
            ctx.runtime.disconnectAllSocketClients(result.user.id, session.id);
        }
        log.info("auth", `Passkey registered for ${result.user.username} (first=${result.firstPasskey})`);
        reply({
            ok: true,
            credential: result.credential,
            recoveryCodes: result.recoveryCodes,
            firstPasskey: result.firstPasskey,
            token,
            user: ctx.runtime.users.getSessionUser(result.user.id),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const removePasskey: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        const session = clientSession(ctx);
        if (!isRecord(rawData)) {
            throw new ValidationError("Passkey options must be an object");
        }
        const result = ctx.runtime.passkeys.removePasskey(actor.id, rawData.id, {
            currentPassword: rawData.currentPassword,
            stepUpToken: rawData.stepUpToken,
            recoveryBypass: recoverySessionActive(ctx),
            sessionId: session.id,
        });
        ctx.runtime.auth.revokeSessionsForUser(result.user.id, "passkey-removed");
        const issued = ctx.runtime.auth.createSessionToken(result.user, ctx.runtime.jwtSecret);
        session.authSessionId = issued.sessionId;
        const token = issued.token;
        ctx.runtime.disconnectAllSocketClients(result.user.id, session.id);
        log.info("auth", `Passkey ${String(rawData.id)} removed for ${result.user.username}`);
        reply({
            ok: true,
            token,
            remaining: result.remaining,
            user: ctx.runtime.users.getSessionUser(result.user.id),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const startPasskeyAuthentication: RpcHandler = async (ctx, args, reply) => {
    const [rawUsername] = args;
    try {
        if (!(await allowPublicAttempt(ctx, reply as (res: object) => void))) {
            return;
        }
        if (rawUsername !== undefined && rawUsername !== null && typeof rawUsername !== "string") {
            throw new ValidationError("Username must be a string");
        }
        const result = await ctx.runtime.passkeys.startAuthentication(
            typeof rawUsername === "string" ? rawUsername : undefined,
            clientSession(ctx).origin,
        );
        reply({
            ok: true,
            flowId: result.flowId,
            options: result.options,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const finishPasskeyAuthentication: RpcHandler = async (ctx, args, reply) => {
    const [flowId, response] = args;
    try {
        if (!(await allowPublicAttempt(ctx, reply as (res: object) => void))) {
            return;
        }
        const session = clientSession(ctx);
        const user = await ctx.runtime.passkeys.finishAuthentication(flowId, response, session.origin);
        const issued = ctx.runtime.auth.createSessionToken(user, ctx.runtime.jwtSecret);
        await ctx.runtime.afterLogin(session, user, issued.sessionId);
        const token = issued.token;
        const clientIP = await ctx.runtime.getClientIP(session);
        log.info("auth", `Passkey login for ${user.username}. IP=${clientIP}`);
        reply({
            ok: true,
            token,
            user: ctx.runtime.users.getSessionUser(user.id),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const loginWithRecoveryCode: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        if (!(await allowPublicAttempt(ctx, reply as (res: object) => void))) {
            return;
        }
        if (!isRecord(rawData)) {
            throw new ValidationError("Recovery options must be an object");
        }
        const user = ctx.runtime.passkeys.loginWithRecoveryCode(rawData.username, rawData.code);
        const session = clientSession(ctx);
        session.recoverySetupUntil = Date.now() + 15 * 60 * 1000;
        ctx.runtime.auth.revokeSessionsForUser(user.id, "recovery-login");
        const issued = ctx.runtime.auth.createSessionToken(user, ctx.runtime.jwtSecret);
        await ctx.runtime.afterLogin(session, user, issued.sessionId);
        ctx.runtime.disconnectAllSocketClients(user.id, session.id);
        const token = issued.token;
        const clientIP = await ctx.runtime.getClientIP(session);
        log.info("auth", `Recovery-code login for ${user.username}. IP=${clientIP}`);
        reply({
            ok: true,
            token,
            user: ctx.runtime.users.getSessionUser(user.id),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const passkeyHandlers: Record<string, RpcHandler> = {
    getPasskeyStatus,
    startPasskeyRegistration,
    finishPasskeyRegistration,
    removePasskey,
    startPasskeyAuthentication,
    finishPasskeyAuthentication,
    loginWithRecoveryCode,
};
