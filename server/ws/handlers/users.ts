import type { LooseObject } from "../../../common/util-common";
import { log } from "../../log";
import { publicAuthIpLimiter } from "../../rate-limiter";
import { callbackError, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import type { ClientSession } from "../session";

const listUsers: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        reply({
            ok: true,
            users: ctx.runtime.users.listUsers(),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const createUser: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
            throw new ValidationError("User options must be an object");
        }
        const data = rawData as LooseObject;
        const created = ctx.runtime.users.createUser(actor.id, {
            username: data.username,
            role: data.role,
            expiresInHours: data.expiresInHours,
        });
        log.info("auth", `User ${created.user.username} created by ${actor.username} (role=${created.user.role})`);
        reply({
            ok: true,
            user: created.user,
            invite: created.invite,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const setUserRole: RpcHandler = async (ctx, args, reply) => {
    const [id, role] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const user = ctx.runtime.users.setRole(actor.id, id, role);
        log.info("auth", `User ${user.username} role changed to ${user.role} by ${actor.username}`);
        ctx.runtime.disconnectAllSocketClients(user.id);
        reply({
            ok: true,
            user,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const setUserActive: RpcHandler = async (ctx, args, reply) => {
    const [id, active] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const user = ctx.runtime.users.setActive(actor.id, id, active);
        log.info("auth", `User ${user.username} ${user.active ? "enabled" : "disabled"} by ${actor.username}`);
        if (!user.active) {
            ctx.runtime.auth.revokeSessionsForUser(user.id, "user-disabled");
        }
        ctx.runtime.disconnectAllSocketClients(user.id);
        reply({
            ok: true,
            user,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const resetUserCredentials: RpcHandler = async (ctx, args, reply) => {
    const [id, expiresInHours] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const result = ctx.runtime.users.resetCredentials(actor.id, id, expiresInHours);
        log.info("auth", `Credentials reset for ${result.user.username} by ${actor.username}`);
        ctx.runtime.auth.revokeSessionsForUser(result.user.id, "credentials-reset");
        ctx.runtime.disconnectAllSocketClients(result.user.id);
        reply({
            ok: true,
            user: result.user,
            invite: result.invite,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getCurrentUser: RpcHandler = async (ctx, args, reply) => {
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        reply({
            ok: true,
            user: ctx.runtime.users.getSessionUser(actor.id),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getInviteInfo: RpcHandler = async (ctx, args, reply) => {
    const [token] = args;
    try {
        const ip = await ctx.runtime.getClientIP(ctx.session as ClientSession);
        const limit = publicAuthIpLimiter.hit(ip);
        if (!limit.allowed) {
            reply({ ok: false, msg: "Too frequently, try again later." });
            return;
        }
        const info = ctx.runtime.users.getInviteInfo(token);
        reply({
            ok: true,
            username: info.username,
            expiresAt: info.expiresAt,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const redeemInvite: RpcHandler = async (ctx, args, reply) => {
    const [token, password] = args;
    try {
        const ip = await ctx.runtime.getClientIP(ctx.session as ClientSession);
        const limit = publicAuthIpLimiter.hit(ip);
        if (!limit.allowed) {
            reply({ ok: false, msg: "Too frequently, try again later." });
            return;
        }
        const user = ctx.runtime.users.redeemInvite(token, password);
        ctx.runtime.auth.revokeSessionsForUser(user.id, "invite-redeemed");
        ctx.runtime.disconnectAllSocketClients(user.id);
        log.info("auth", `Invite redeemed by ${user.username}`);
        reply({
            ok: true,
            username: user.username,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const userHandlers: Record<string, RpcHandler> = {
    listUsers,
    createUser,
    setUserRole,
    setUserActive,
    resetUserCredentials,
    getCurrentUser,
    getInviteInfo,
    redeemInvite,
};
