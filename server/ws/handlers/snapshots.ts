import type { RpcHandler, RpcReply } from "../context";
import { requireStack } from "./files";
import { SNAPSHOT_AGENT_EVENTS, type SnapshotStackStatus } from "../../services/snapshot-types";
import { deleteStackSnapshot, listStackSnapshots, listSnapshotTargets, restoreStackSnapshot } from "../../services/snapshots";
import {
    deleteSnapshotSchedule,
    getSnapshotSchedule,
    listSnapshotRuns,
    listSnapshotStatuses,
    runStackSnapshot,
    upsertSnapshotSchedule,
} from "../../services/snapshot-jobs";

function fail(reply: RpcReply, error: unknown) {
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

const snapshotTargets: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName] = args;
        requireStack(ctx, stackName, "view");
        const targets = await listSnapshotTargets(ctx.runtime, { stackName: stackName as string });
        const peerAuthorized = "peerAuthorized" in ctx.session && ctx.session.peerAuthorized;
        if (peerAuthorized) {
            reply({ ok: true, targets });
            return;
        }
        const user = ctx.runtime.authz.findActiveUser(ctx.session.userID);
        if (!user) {
            throw new Error("You are not logged in.");
        }
        const visible = targets.filter((target) => target.id === "local" || ctx.runtime.authz.canAccessInstance(user, target.id));
        reply({ ok: true, targets: visible });
    } catch (error) {
        fail(reply, error);
    }
};

const createSnapshot: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, target] = args;
        requireStack(ctx, stackName, "manage");
        const actor = { userId: ctx.session.userID ?? 0, endpoint: "" };
        const { snapshot } = await runStackSnapshot(ctx.runtime, ctx.session, actor, {
            stackName: stackName as string,
            target: target as string | undefined,
            trigger: "manual",
        });
        reply({ ok: true, snapshot });
    } catch (error) {
        fail(reply, error);
    }
};

const getSchedule: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName] = args;
        requireStack(ctx, stackName, "view");
        const schedule = await getSnapshotSchedule(ctx.runtime, { stackName: stackName as string });
        reply({ ok: true, schedule });
    } catch (error) {
        fail(reply, error);
    }
};

const setSchedule: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, scheduleInput] = args;
        requireStack(ctx, stackName, "manage");
        const schedule = await upsertSnapshotSchedule(ctx.runtime, {
            stackName: stackName as string,
            schedule: scheduleInput,
        });
        reply({ ok: true, schedule });
    } catch (error) {
        fail(reply, error);
    }
};

const removeSchedule: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName] = args;
        requireStack(ctx, stackName, "manage");
        await deleteSnapshotSchedule(ctx.runtime, { stackName: stackName as string });
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const listRuns: RpcHandler = async (ctx, args, reply) => {
    try {
        const [stackName, limit] = args;
        requireStack(ctx, stackName, "view");
        const runs = await listSnapshotRuns(ctx.runtime, { stackName: stackName as string, limit });
        reply({ ok: true, runs });
    } catch (error) {
        fail(reply, error);
    }
};

const listStatuses: RpcHandler = async (ctx, _args, reply) => {
    try {
        const statuses = await listSnapshotStatuses(ctx.runtime);
        const peerAuthorized = "peerAuthorized" in ctx.session && ctx.session.peerAuthorized;
        if (peerAuthorized) {
            reply({ ok: true, statuses });
            return;
        }
        const user = ctx.runtime.authz.findActiveUser(ctx.session.userID);
        if (!user) {
            throw new Error("You are not logged in.");
        }
        const endpoint = ctx.session.endpoint ?? "";
        const visible: Record<string, SnapshotStackStatus> = {};
        for (const [stackName, status] of Object.entries(statuses)) {
            if (ctx.runtime.authz.canViewStack(user, endpoint, stackName)) {
                visible[stackName] = status;
            }
        }
        reply({ ok: true, statuses: visible });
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
    [SNAPSHOT_AGENT_EVENTS.getSnapshotSchedule]: getSchedule,
    [SNAPSHOT_AGENT_EVENTS.setSnapshotSchedule]: setSchedule,
    [SNAPSHOT_AGENT_EVENTS.deleteSnapshotSchedule]: removeSchedule,
    [SNAPSHOT_AGENT_EVENTS.listSnapshotRuns]: listRuns,
    [SNAPSHOT_AGENT_EVENTS.listSnapshotStatus]: listStatuses,
};
