import { describe, expect, it, vi } from "vitest";
import type { RpcContext } from "../context";
import type { RpcHandler } from "../context";
import { SNAPSHOT_AGENT_EVENTS } from "../../services/snapshot-types";
import { snapshotHandlers } from "./snapshots";

const snapshotMocks = vi.hoisted(() => ({
    deleteStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
    listSnapshotTargets: vi.fn(),
    restoreStackSnapshot: vi.fn(),
}));

const jobMocks = vi.hoisted(() => ({
    deleteSnapshotSchedule: vi.fn(),
    getSnapshotSchedule: vi.fn(),
    listSnapshotRuns: vi.fn(),
    listSnapshotStatuses: vi.fn(),
    runStackSnapshot: vi.fn(),
    upsertSnapshotSchedule: vi.fn(),
}));

vi.mock("../../services/snapshots", () => snapshotMocks);
vi.mock("../../services/snapshot-jobs", () => jobMocks);

const visibleStacks = new Set(["allowed"]);
const allowedInstances = new Set(["local", "peer-a"]);

function makeContext(options: { userID?: number; peerAuthorized?: boolean } = {}) {
    const requireStackAccess = vi.fn();
    const findActiveUser = vi.fn((userId: number | undefined) =>
        typeof userId === "number" ? { id: userId, username: "bob", role: "user" } : undefined,
    );
    const canViewStack = vi.fn((_user: unknown, _endpoint: string, stack: string) => visibleStacks.has(stack));
    const canAccessInstance = vi.fn((_user: unknown, target: string) => allowedInstances.has(target));
    const ctx = {
        runtime: {
            authz: { requireStackAccess, findActiveUser, canViewStack, canAccessInstance },
        },
        session: {
            userID: options.userID,
            endpoint: "",
            ...(options.peerAuthorized ? { peerAuthorized: true } : {}),
        },
    } as unknown as RpcContext;
    return { ctx, requireStackAccess, findActiveUser, canViewStack, canAccessInstance };
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

const schedule = {
    stackName: "demo",
    target: "local",
    frequency: "daily",
    atTime: "03:30",
    weekday: null,
    timezone: "UTC",
    enabled: true,
    keepLast: 3,
    keepDaily: 7,
    keepWeekly: 4,
    keepMonthly: 6,
    nextRunAt: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
};

describe("snapshot WS handlers", () => {
    it("exposes handlers for schedule CRUD, runs and status", () => {
        for (const event of [
            SNAPSHOT_AGENT_EVENTS.getSnapshotSchedule,
            SNAPSHOT_AGENT_EVENTS.setSnapshotSchedule,
            SNAPSHOT_AGENT_EVENTS.deleteSnapshotSchedule,
            SNAPSHOT_AGENT_EVENTS.listSnapshotRuns,
            SNAPSHOT_AGENT_EVENTS.listSnapshotStatus,
        ]) {
            expect(snapshotHandlers[event]).toBeTypeOf("function");
        }
    });

    it("reads and writes schedules and run history with stack view/manage checks", async () => {
        const { ctx, requireStackAccess } = makeContext({ userID: 7 });
        jobMocks.getSnapshotSchedule.mockResolvedValue(schedule);
        jobMocks.upsertSnapshotSchedule.mockResolvedValue(schedule);
        jobMocks.deleteSnapshotSchedule.mockResolvedValue(undefined);
        jobMocks.listSnapshotRuns.mockResolvedValue([{ id: 1 }]);

        expect(await call(snapshotHandlers.getSnapshotSchedule, ctx, ["demo"])).toEqual([{ ok: true, schedule }]);
        expect(jobMocks.getSnapshotSchedule).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo" });

        const input = { frequency: "daily", atTime: "03:30", timezone: "UTC" };
        expect(await call(snapshotHandlers.setSnapshotSchedule, ctx, ["demo", input])).toEqual([{ ok: true, schedule }]);
        expect(jobMocks.upsertSnapshotSchedule).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo", schedule: input });

        expect(await call(snapshotHandlers.deleteSnapshotSchedule, ctx, ["demo"])).toEqual([{ ok: true }]);
        expect(jobMocks.deleteSnapshotSchedule).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo" });

        expect(await call(snapshotHandlers.listSnapshotRuns, ctx, ["demo", 5])).toEqual([{ ok: true, runs: [{ id: 1 }] }]);
        expect(jobMocks.listSnapshotRuns).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo", limit: 5 });

        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "view");
        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "manage");
    });

    it("records manual snapshots through runStackSnapshot", async () => {
        const { ctx, requireStackAccess } = makeContext({ userID: 7 });
        const snapshot = { snapshotId: "20260101-000000-abcd", stackName: "demo" };
        jobMocks.runStackSnapshot.mockResolvedValue({ snapshot, run: { id: 1 } });
        const replies = await call(snapshotHandlers.createStackSnapshot, ctx, ["demo", "peer-a"]);
        expect(replies).toEqual([{ ok: true, snapshot }]);
        expect(jobMocks.runStackSnapshot).toHaveBeenCalledWith(
            ctx.runtime,
            expect.anything(),
            { userId: 7, endpoint: "" },
            { stackName: "demo", target: "peer-a", trigger: "manual" },
        );
        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "manage");
    });

    it("filters statuses to stacks the session user can view", async () => {
        const { ctx, canViewStack, findActiveUser } = makeContext({ userID: 7 });
        const statuses = {
            allowed: { lastRun: { id: 2 }, lastSuccess: { id: 1 } },
            hidden: { lastRun: { id: 3 }, lastSuccess: null },
        };
        jobMocks.listSnapshotStatuses.mockResolvedValue(statuses);
        const replies = await call(snapshotHandlers.listSnapshotStatus, ctx, []);
        expect(replies).toEqual([{ ok: true, statuses: { allowed: statuses.allowed } }]);
        expect(findActiveUser).toHaveBeenCalledWith(7);
        expect(canViewStack).toHaveBeenCalledWith({ id: 7, username: "bob", role: "user" }, "", "allowed");
        expect(canViewStack).toHaveBeenCalledWith({ id: 7, username: "bob", role: "user" }, "", "hidden");
    });

    it("returns all statuses to peer-authorized callers", async () => {
        const { ctx, canViewStack } = makeContext({ peerAuthorized: true });
        const statuses = { allowed: { lastRun: null, lastSuccess: null }, hidden: { lastRun: null, lastSuccess: null } };
        jobMocks.listSnapshotStatuses.mockResolvedValue(statuses);
        expect(await call(snapshotHandlers.listSnapshotStatus, ctx, [])).toEqual([{ ok: true, statuses }]);
        expect(canViewStack).not.toHaveBeenCalled();
    });

    it("filters snapshot targets to local and granted instances for browser sessions", async () => {
        const { ctx, canAccessInstance } = makeContext({ userID: 7 });
        const targets = [
            { id: "local", kind: "local", label: "This node", online: true },
            { id: "peer-a", kind: "peer", label: "Peer A", online: true },
            { id: "peer-b", kind: "peer", label: "Peer B", online: false },
        ];
        snapshotMocks.listSnapshotTargets.mockResolvedValue(targets);
        const replies = await call(snapshotHandlers[SNAPSHOT_AGENT_EVENTS.targets], ctx, ["demo"]);
        expect(replies).toEqual([{ ok: true, targets: [targets[0], targets[1]] }]);
        expect(canAccessInstance).toHaveBeenCalledWith({ id: 7, username: "bob", role: "user" }, "peer-a");
        expect(canAccessInstance).toHaveBeenCalledWith({ id: 7, username: "bob", role: "user" }, "peer-b");
    });

    it("returns all snapshot targets to peer-authorized callers", async () => {
        const { ctx, canAccessInstance } = makeContext({ peerAuthorized: true });
        const targets = [
            { id: "local", kind: "local", label: "This node", online: true },
            { id: "peer-b", kind: "peer", label: "Peer B", online: false },
        ];
        snapshotMocks.listSnapshotTargets.mockResolvedValue(targets);
        expect(await call(snapshotHandlers[SNAPSHOT_AGENT_EVENTS.targets], ctx, ["demo"])).toEqual([{ ok: true, targets }]);
        expect(canAccessInstance).not.toHaveBeenCalled();
    });

    it("maps service errors to ok:false replies", async () => {
        const { ctx } = makeContext({ userID: 7 });
        jobMocks.upsertSnapshotSchedule.mockRejectedValue(new Error("Unknown backup target: peer-x"));
        expect(await call(snapshotHandlers.setSnapshotSchedule, ctx, ["demo", {}])).toEqual([
            { ok: false, msg: "Unknown backup target: peer-x" },
        ]);
        await requireStackError();
    });
});

function requireStackError() {
    const authz = {
        requireStackAccess: vi.fn(() => {
            throw new Error("You do not have access to this stack.");
        }),
        findActiveUser: vi.fn(),
        canViewStack: vi.fn(),
    };
    const ctx = { runtime: { authz }, session: { userID: 7, endpoint: "" } } as unknown as RpcContext;
    return call(snapshotHandlers.getSnapshotSchedule, ctx, ["demo"]).then((replies) => {
        expect(replies).toEqual([{ ok: false, msg: "You do not have access to this stack." }]);
        expect(jobMocks.getSnapshotSchedule).not.toHaveBeenCalledWith(ctx.runtime, { stackName: "demo" });
    });
}
