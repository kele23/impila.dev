import type { RpcHandler, RpcReply } from "../context";
import { requireStack } from "./files";
import { SNAPSHOT_AGENT_EVENTS } from "../../services/snapshot-types";
import {
    createStackSnapshot,
    deleteStackSnapshot,
    listStackSnapshots,
    listSnapshotTargets,
    restoreStackSnapshot,
} from "../../services/snapshots";

function fail(reply: RpcReply, error: unknown) {
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

const snapshotTargets: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName] = args;
        requireStack(ctx, stackName, "view");
        const targets = await listSnapshotTargets(ctx.runtime, { stackName: stackName as string });
        reply({ ok: true, targets });
    } catch (error) {
        fail(reply, error);
    }
};

const createSnapshot: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, target] = args;
        requireStack(ctx, stackName, "manage");
        const actor = { userId: ctx.session.userID ?? 0, endpoint: "" };
        const snapshot = await createStackSnapshot(ctx.runtime, ctx.session, actor, {
            stackName: stackName as string,
            target: target as string | undefined,
        });
        reply({ ok: true, snapshot });
    } catch (error) {
        fail(reply, error);
    }
};

const listSnapshots: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, target] = args;
        requireStack(ctx, stackName, "view");
        const snapshots = await listStackSnapshots(ctx.runtime, {
            stackName: stackName as string,
            target: target as string | undefined,
        });
        reply({ ok: true, snapshots });
    } catch (error) {
        fail(reply, error);
    }
};

const restoreSnapshot: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, snapshotId, targetStackName, target, start] = args;
        requireStack(ctx, stackName, "manage");
        if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
            if (typeof targetStackName !== "string" || targetStackName.length === 0) {
                throw new Error("Target stack name must be a string");
            }
            const endpoint = ctx.session.endpoint ?? "";
            ctx.runtime.authz.requireStackCreate(
                ctx.session.userID,
                endpoint,
                ctx.runtime.authz.getStackTags(endpoint, stackName as string),
            );
        }
        const actor = { userId: ctx.session.userID ?? 0, endpoint: "" };
        const result = await restoreStackSnapshot(ctx.runtime, ctx.session, actor, {
            stackName: stackName as string,
            snapshotId: snapshotId as string,
            targetStackName: targetStackName as string,
            target: target as string | undefined,
            start: start as boolean | undefined,
        });
        reply({ ok: true, stackName: result.stackName });
    } catch (error) {
        fail(reply, error);
    }
};

const deleteSnapshot: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, snapshotId, target] = args;
        requireStack(ctx, stackName, "manage");
        await deleteStackSnapshot(ctx.runtime, {
            stackName: stackName as string,
            snapshotId: snapshotId as string,
            target: target as string | undefined,
        });
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

export const snapshotHandlers: Record<string, RpcHandler> = {
    [SNAPSHOT_AGENT_EVENTS.targets]: snapshotTargets,
    [SNAPSHOT_AGENT_EVENTS.create]: createSnapshot,
    [SNAPSHOT_AGENT_EVENTS.list]: listSnapshots,
    [SNAPSHOT_AGENT_EVENTS.restore]: restoreSnapshot,
    [SNAPSHOT_AGENT_EVENTS.delete]: deleteSnapshot,
};
