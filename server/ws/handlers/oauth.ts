import { callbackError, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import { OAuthError, resolveConsentBase } from "../../services/oauth";

const PARAM_KEYS = [
    "client_id",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
    "resource",
] as const;

function asObject(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new ValidationError("Request data must be an object");
    }
    return value as Record<string, unknown>;
}

function readAuthorizationParams(data: Record<string, unknown>): Record<string, string> {
    const params: Record<string, string> = {};
    for (const key of PARAM_KEYS) {
        const value = data[key];
        if (value === undefined || value === null) {
            continue;
        }
        if (typeof value !== "string") {
            throw new ValidationError(key + " must be a string");
        }
        params[key] = value;
    }
    return params;
}

function sessionOrigin(ctx: Parameters<RpcHandler>[0]): string | undefined {
    const session = ctx.session as { origin?: unknown };
    return typeof session.origin === "string" ? session.origin : undefined;
}

const getOAuthConsentRequest: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = asObject(args[0]);
        const params = readAuthorizationParams(data);
        const base = resolveConsentBase(ctx.runtime.config, sessionOrigin(ctx));
        const consent = ctx.runtime.oauth.getConsentInfo(params, base);
        reply({ ok: true, consent });
    } catch (e) {
        if (e instanceof OAuthError) {
            reply({ ok: false, msg: e.description });
            return;
        }
        callbackError(e, reply);
    }
};

const decideOAuthConsent: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = asObject(args[0]);
        if (typeof data.approve !== "boolean") {
            throw new ValidationError("approve must be a boolean");
        }
        const params = readAuthorizationParams(data);
        const base = resolveConsentBase(ctx.runtime.config, sessionOrigin(ctx));
        if (data.approve === true) {
            const consent = ctx.runtime.oauth.getConsentInfo(params, base);
            // Write and admin OAuth/MCP tokens can execute step-up-protected RPCs
            // (stack/file/gateway/snapshot writes, etc.), so approving them requires
            // a fresh step-up grant. Read-only consent stays session-gated.
            if (consent.scopes.includes("write") || consent.scopes.includes("admin")) {
                ctx.runtime.stepUp.requireGrant({
                    token: ctx.stepUpGrant,
                    userId: user.id,
                    sessionId: ctx.session.id,
                    event: "decideOAuthConsent",
                });
            }
        }
        const result = ctx.runtime.oauth.decideConsent(params, data.approve, user.id, base);
        reply({ ok: true, redirectUrl: result.redirectUrl });
    } catch (e) {
        if (e instanceof OAuthError) {
            reply({ ok: false, msg: e.description });
            return;
        }
        callbackError(e, reply);
    }
};

export const oauthHandlers: Record<string, RpcHandler> = {
    getOAuthConsentRequest,
    decideOAuthConsent,
};
