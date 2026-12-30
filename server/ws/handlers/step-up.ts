import { log } from "../../log";
import { stepUpIpLimiter, stepUpPasswordFailureLimiter } from "../../rate-limiter";
import { callbackError, ValidationError } from "../../util";
import type { RpcContext, RpcHandler } from "../context";
import type { ClientSession } from "../session";

/***
 * Step-up RPCs are browser-only top-level events. A grant is issued either after a
 * WebAuthn passkey assertion (`startPasskeyStepUp` + `finishPasskeyStepUp`) or,
 * for accounts without passkeys, after the current password
 * (`completePasswordStepUp`). Grants are bound to the browser session and expire
 * after a few minutes.
 */
function clientSession(ctx: RpcContext): ClientSession {
    return ctx.session as ClientSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function allowStepUpAttempt(ctx: RpcContext, reply: (res: object) => void): Promise<string | null> {
    const clientIP = await ctx.runtime.getClientIP(clientSession(ctx));
    const decision = stepUpIpLimiter.hit(clientIP);
    if (!decision.allowed) {
        log.info("stepup", `Too many step-up attempts. IP=${clientIP}`);
        reply({ ok: false, msg: "Too frequently, try again later." });
        return null;
    }
    return clientIP;
}

const startPasskeyStepUp: RpcHandler = async (ctx, _args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const clientIP = await allowStepUpAttempt(ctx, reply as (res: object) => void);
        if (!clientIP) {
            return;
        }
        const result = await ctx.runtime.passkeys.startStepUp(user.id, clientSession(ctx).origin);
        log.info("stepup", `Passkey step-up started for user ${user.username}. IP=${clientIP}`);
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
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const clientIP = await allowStepUpAttempt(ctx, reply as (res: object) => void);
        if (!clientIP) {
            return;
        }
        const result = await ctx.runtime.passkeys.finishStepUp(flowId, response, clientSession(ctx).origin, user.id, clientSession(ctx).id);
        log.info("stepup", `Passkey step-up completed for user ${user.username}. IP=${clientIP}`);
        reply({
            ok: true,
            stepUpToken: result.stepUpToken,
            expiresAt: result.expiresAt,
            method: result.method,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const completePasswordStepUp: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const clientIP = await allowStepUpAttempt(ctx, reply as (res: object) => void);
        if (!clientIP) {
            return;
        }
        if (!isRecord(rawData)) {
            throw new ValidationError("Step-up options must be an object");
        }
        const password = rawData.password;
        if (typeof password !== "string" || password.length === 0) {
            throw new ValidationError("Current password is required");
        }
        const methods = ctx.runtime.stepUp.methodsForUser(user.id);
        const accountKey = `${clientIP}:${user.id}`;
        if (methods.includes("password")) {
            const blocked = stepUpPasswordFailureLimiter.blocked(accountKey);
            if (!blocked.allowed) {
                log.info("stepup", `Too many password step-up attempts for user ${user.id}. IP=${clientIP}`);
                reply({ ok: false, msg: "Too frequently, try again later." });
                return;
            }
        }
        try {
            const result = ctx.runtime.stepUp.completePasswordStepUp({
                userId: user.id,
                sessionId: clientSession(ctx).id,
                password,
            });
            log.info("stepup", `Password step-up succeeded for user ${user.username}. IP=${clientIP}`);
            reply({ ok: true, ...result });
        } catch (e) {
            if (methods.includes("password")) {
                stepUpPasswordFailureLimiter.hit(accountKey);
            }
            log.warn("stepup", `Password step-up failed for user ${user.username}. IP=${clientIP}`);
            callbackError(e, reply);
        }
    } catch (e) {
        if (e instanceof ValidationError) {
            log.warn("stepup", `Malformed password step-up request by user ${String(ctx.session.userID)}`);
        }
        callbackError(e, reply);
    }
};

export const stepUpHandlers: Record<string, RpcHandler> = {
    startPasskeyStepUp,
    finishPasskeyStepUp,
    completePasswordStepUp,
};
