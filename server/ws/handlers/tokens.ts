import { callbackError, checkLogin, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import type { LooseObject } from "../../../common/util-common";

const listApiTokens: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const tokens = await ctx.runtime.apiTokens.list(ctx.session.userID as number);
        reply({
            ok: true,
            tokens,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const createApiToken: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        checkLogin(ctx.session);
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
            throw new ValidationError("Token options must be an object");
        }
        const data = rawData as LooseObject;
        const created = await ctx.runtime.apiTokens.create(ctx.session.userID as number, {
            label: data.label,
            scopes: data.scopes,
            expiresInDays: data.expiresInDays,
        });
        reply({
            ok: true,
            token: created.token,
            meta: created.meta,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const revokeApiToken: RpcHandler = async (ctx, args, reply) => {
    const [id] = args;
    try {
        checkLogin(ctx.session);
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        await ctx.runtime.apiTokens.revoke(ctx.session.userID as number, id);
        reply({ ok: true });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const tokenHandlers: Record<string, RpcHandler> = {
    listApiTokens,
    createApiToken,
    revokeApiToken,
};
