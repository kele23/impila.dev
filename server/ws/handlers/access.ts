import type { InstanceView } from "../../services/access-control";
import { log } from "../../log";
import { callbackError, ValidationError } from "../../util";
import type { RpcHandler } from "../context";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

const getMyAccess: RpcHandler = async (ctx, args, reply) => {
    try {
        const actor = ctx.runtime.authz.requireUser(ctx.session.userID);
        // Instance catalog: the local node plus every paired peer. Admin-only
        // access UI lists all of them; getMyAccess filters by the user's grants.
        const local = ctx.runtime.nodeIdentity.getLocalInfo();
        const instances: InstanceView[] = [
            { endpoint: "", name: local.name || "Local", isLocal: true },
            ...ctx.runtime.peers.list().map((peer) => ({
                endpoint: peer.node_id,
                name: peer.name || peer.node_id,
                isLocal: false,
            })),
        ];
        reply({
            ok: true,
            ...ctx.runtime.accessControl.getMyAccess(actor.id, instances),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const createTag: RpcHandler = async (ctx, args, reply) => {
    const [name] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const tag = ctx.runtime.accessControl.createTag(actor.id, name);
        log.info("access", `Tag ${tag.name} created by ${actor.username}`);
        reply({ ok: true, tag });
    } catch (e) {
        callbackError(e, reply);
    }
};

const deleteTag: RpcHandler = async (ctx, args, reply) => {
    const [id] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        ctx.runtime.accessControl.deleteTag(actor.id, id);
        log.info("access", `Tag ${String(id)} deleted by ${actor.username}`);
        reply({ ok: true });
    } catch (e) {
        callbackError(e, reply);
    }
};

const setStackTags: RpcHandler = async (ctx, args, reply) => {
    const [endpoint, stackName, tags] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const saved = ctx.runtime.accessControl.setStackTags(actor.id, endpoint, stackName, tags);
        log.info("access", `Tags for ${String(stackName)}@${String(endpoint)} set to [${saved.join(", ")}] by ${actor.username}`);
        if (endpoint === "") {
            void ctx.runtime.sendStackList().catch((error) => {
                log.error("server", error);
            });
        }
        reply({ ok: true, tags: saved });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getUserAccess: RpcHandler = async (ctx, args, reply) => {
    const [userId] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        reply({
            ok: true,
            ...ctx.runtime.accessControl.getUserAccess(actor.id, userId),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const setUserAccess: RpcHandler = async (ctx, args, reply) => {
    const [userId, raw] = args;
    try {
        const actor = ctx.runtime.authz.requireAdmin(ctx.session.userID);
        if (!isRecord(raw)) {
            throw new ValidationError("Access options must be an object");
        }
        const saved = ctx.runtime.accessControl.setUserAccess(actor.id, userId, raw);
        log.info("access", `Access updated for user ${saved.userId} by ${actor.username}`);
        reply({ ok: true, ...saved });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const accessHandlers: Record<string, RpcHandler> = {
    getMyAccess,
    createTag,
    deleteTag,
    setStackTags,
    getUserAccess,
    setUserAccess,
};
