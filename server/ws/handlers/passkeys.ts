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
        const result = await ctx.runtime.passkeys.finishRegistration(flowId, response, clientSession(ctx).origin, ctx.session.userID);
        const token = result.firstPasskey ? ctx.runtime.auth.createJWT(result.user, ctx.runtime.jwtSecret) : undefined;
        if (result.firstPasskey) {
            // The newly passwordless account may have other live sessions; drop them.
            ctx.runtime.disconnectAllSocketClients(result.user.id, clientSession(ctx).id);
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

const startPasskeyStepUp: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const result = await ctx.runtime.passkeys.startStepUp(user.id, clientSession(ctx).origin);
        reply({
            ok: true,
            flowId: result.flowId,
            options: result.options,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const finishPasskeyStepUp: RpcHandler = async (ctx, args, reply) => {
    const [flowId, response] = args;
    try {
        ctx.runtime.authz.requireUser(ctx.session.userID);
        const result = await ctx.runtime.passkeys.finishStepUp(flowId, response, clientSession(ctx).origin, ctx.session.userID);
        reply({
            ok: true,
            stepUpToken: result.stepUpToken,
            expiresAt: result.expiresAt,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const removePasskey: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        if (!isRecord(rawData)) {
            throw new ValidationError("Passkey options must be an object");
        }
        const result = ctx.runtime.passkeys.removePasskey(actor.id, rawData.id, {
            currentPassword: rawData.currentPassword,
            stepUpToken: rawData.stepUpToken,
            recoveryBypass: recoverySessionActive(ctx),
        });
        const token = ctx.runtime.auth.createJWT(result.user, ctx.runtime.jwtSecret);
        ctx.runtime.disconnectAllSocketClients(result.user.id, clientSession(ctx).id);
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
        const user = await ctx.runtime.passkeys.finishAuthentication(flowId, response, clientSession(ctx).origin);
        await ctx.runtime.afterLogin(clientSession(ctx), user);
        const token = ctx.runtime.auth.createJWT(user, ctx.runtime.jwtSecret);
        const clientIP = await ctx.runtime.getClientIP(clientSession(ctx));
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
        clientSession(ctx).recoverySetupUntil = Date.now() + 15 * 60 * 1000;
        await ctx.runtime.afterLogin(clientSession(ctx), user);
        ctx.runtime.disconnectAllSocketClients(user.id, clientSession(ctx).id);
        const token = ctx.runtime.auth.createJWT(user, ctx.runtime.jwtSecret);
        const clientIP = await ctx.runtime.getClientIP(clientSession(ctx));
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
    startPasskeyStepUp,
    finishPasskeyStepUp,
    removePasskey,
    startPasskeyAuthentication,
    finishPasskeyAuthentication,
    loginWithRecoveryCode,
};
