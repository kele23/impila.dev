import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { SnapshotRunRepository, SnapshotScheduleRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import { createStackSnapshot, deleteStackSnapshot, listStackSnapshots } from "./snapshots";
import { SnapshotScheduler } from "./snapshot-scheduler";
import type { SnapshotSummary } from "./snapshot-types";

vi.mock("./snapshots", () => ({
    createStackSnapshot: vi.fn(),
    deleteStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
}));

vi.mock("../log", () => ({
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
    for (const db of openDbs.splice(0)) {
        try {
            db.close();
        } catch {
            // ignore
        }
    }
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
    vi.clearAllMocks();
});

function summary(snapshotId: string, stackName: string, createdAt = "2026-01-02T03:30:05.000Z"): SnapshotSummary {
    return {
        snapshotId,
        stackName,
        createdAt,
        sizeBytes: 128,
        nodeId: "node-a",
        impilaVersion: "1.0.0",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };
}

const scheduleRowBase = {
    target: "local",
    frequency: "daily",
    atTime: "03:30",
    weekday: null,
    timezone: "UTC",
    enabled: true,
    keepLast: 7,
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
    nextRunAt: "2026-01-02T03:30:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeContext() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-snapshot-scheduler-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const snapshotSchedules = new SnapshotScheduleRepository(db);
    const snapshotRuns = new SnapshotRunRepository(db);
    const getStack = vi.fn(async (name: string) => ({ name }));
    const runtime = {
        snapshotSchedules,
        snapshotRuns,
        stackService: { getStack },
        peers: { get: () => undefined, list: () => [] },
        authz: { findActiveUser: () => undefined, canViewStack: () => false },
        sessions: new Map(),
    } as unknown as Runtime;
    const scheduler = new SnapshotScheduler(runtime);
    const dueAt = new Date("2026-01-02T04:00:00.000Z");
    return { runtime, snapshotSchedules, snapshotRuns, scheduler, dueAt, getStack };
}

describe("SnapshotScheduler", () => {
    it("claims and runs an overdue schedule once and a restart does not double-run", async () => {
        const ctx = makeContext();
        const schedule = ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo" });
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260102-033005-abcd", "demo"));
        vi.mocked(listStackSnapshots).mockResolvedValue([]);

        await ctx.scheduler.tick(ctx.dueAt);

        expect(createStackSnapshot).toHaveBeenCalledTimes(1);
        expect(createStackSnapshot).toHaveBeenCalledWith(
            ctx.runtime,
            expect.objectContaining({ id: "snapshot-scheduler" }),
            { userId: 0, endpoint: "" },
            expect.objectContaining({ stackName: "demo", target: "local" }),
        );
        const runs = ctx.snapshotRuns.listByStack("demo");
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
            schedule_id: schedule.id,
            stack_name: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            snapshot_id: "20260102-033005-abcd",
        });
        const advanced = ctx.snapshotSchedules.get("demo");
        expect(advanced?.next_run_at).toBe("2026-01-03T03:30:00.000Z");
        expect(advanced?.updated_at).toBe(ctx.dueAt.toISOString());

        // The same tick and a fresh scheduler instance (process restart) do not run it again.
        await ctx.scheduler.tick(ctx.dueAt);
        const restarted = new SnapshotScheduler(ctx.runtime);
        await restarted.tick(ctx.dueAt);
        expect(createStackSnapshot).toHaveBeenCalledTimes(1);
        expect(ctx.snapshotRuns.listByStack("demo")).toHaveLength(1);
    });

    it("runs a legacy schedule whose persisted atTime has trailing whitespace", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "legacy", atTime: "03:30\n" });
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260102-033005-abcd", "legacy"));
        vi.mocked(listStackSnapshots).mockResolvedValue([]);

        await ctx.scheduler.tick(ctx.dueAt);

        expect(createStackSnapshot).toHaveBeenCalledTimes(1);
        expect(ctx.snapshotRuns.listByStack("legacy")).toHaveLength(1);
        expect(ctx.snapshotSchedules.get("legacy")?.next_run_at).toBe("2026-01-03T03:30:00.000Z");
    });

    it("skips disabled and future schedules", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "disabled", enabled: false });
        ctx.snapshotSchedules.upsert({
            ...scheduleRowBase,
            stackName: "future",
            nextRunAt: "2026-01-03T03:30:00.000Z",
        });
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260102-033005-abcd", "future"));

        await ctx.scheduler.tick(ctx.dueAt);

        expect(createStackSnapshot).not.toHaveBeenCalled();
        expect(ctx.snapshotRuns.listStackNames()).toEqual([]);
        expect(ctx.snapshotSchedules.get("disabled")?.next_run_at).toBe("2026-01-02T03:30:00.000Z");
        expect(ctx.snapshotSchedules.get("future")?.next_run_at).toBe("2026-01-03T03:30:00.000Z");
    });

    it("removes the schedule and records no run when the stack is gone", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo" });
        ctx.getStack.mockRejectedValue(new Error("Stack not found"));

        await expect(ctx.scheduler.tick(ctx.dueAt)).resolves.toBeUndefined();

        expect(createStackSnapshot).not.toHaveBeenCalled();
        expect(ctx.snapshotRuns.listByStack("demo")).toEqual([]);
        expect(ctx.snapshotSchedules.get("demo")).toBeUndefined();
        expect(listStackSnapshots).not.toHaveBeenCalled();
        await ctx.scheduler.tick(ctx.dueAt);
        expect(createStackSnapshot).not.toHaveBeenCalled();
    });

    it("applies retention after a scheduled success", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo", keepLast: 1 });
        const now = Date.now();
        const newest = summary("20260102-033005-abcd", "demo", new Date(now - 60_000).toISOString());
        const old = summary("20251201-033005-old1", "demo", new Date(now - 60 * 86_400_000).toISOString());
        vi.mocked(createStackSnapshot).mockResolvedValue(newest);
        vi.mocked(listStackSnapshots).mockResolvedValue([newest, old]);
        vi.mocked(deleteStackSnapshot).mockResolvedValue(undefined);

        await ctx.scheduler.tick(ctx.dueAt);

        expect(listStackSnapshots).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo", target: "local" });
        expect(deleteStackSnapshot).toHaveBeenCalledWith(ctx.runtime, {
            stackName: "demo",
            snapshotId: "20251201-033005-old1",
            target: "local",
        });
        const run = ctx.snapshotRuns.latestByStack("demo");
        expect(run?.retention_deleted).toBe(1);
        expect(run?.retention_error).toBeNull();
    });

    it("does not apply retention after a failed run", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo" });
        vi.mocked(createStackSnapshot).mockRejectedValue(new Error("boom"));

        await ctx.scheduler.tick(ctx.dueAt);

        const runs = ctx.snapshotRuns.listByStack("demo");
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ status: "failed", error: "boom", trigger: "schedule" });
        expect(listStackSnapshots).not.toHaveBeenCalled();
        expect(deleteStackSnapshot).not.toHaveBeenCalled();
    });

    it("guards against overlapping ticks", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "alpha" });
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "beta" });
        const calls: string[] = [];
        let releaseFirst: (() => void) | undefined;
        vi.mocked(createStackSnapshot).mockImplementation(async (_runtime, _sink, _actor, input) => {
            const stackName = input.stackName as string;
            calls.push(stackName);
            if (stackName === "alpha") {
                await new Promise<void>((resolve) => {
                    releaseFirst = resolve;
                });
            }
            return summary("20260102-033005-abcd", stackName);
        });
        vi.mocked(listStackSnapshots).mockResolvedValue([]);

        const firstTick = ctx.scheduler.tick(ctx.dueAt);
        await vi.waitFor(() => expect(calls).toEqual(["alpha"]));
        await ctx.scheduler.tick(ctx.dueAt);
        expect(calls).toEqual(["alpha"]);

        releaseFirst?.();
        await firstTick;
        // The first tick continues with beta only after alpha finished; the skipped tick added no duplicate.
        expect(calls).toEqual(["alpha", "beta"]);
        await ctx.scheduler.tick(ctx.dueAt);
        expect(calls).toEqual(["alpha", "beta"]);
    });

    it("never throws out of tick when listing due schedules fails", async () => {
        const ctx = makeContext();
        const spy = vi.spyOn(ctx.snapshotSchedules, "listDue").mockImplementation(() => {
            throw new Error("database unavailable");
        });
        await expect(ctx.scheduler.tick(ctx.dueAt)).resolves.toBeUndefined();
        spy.mockRestore();
    });

    it("marks stale running rows as interrupted when starting", async () => {
        const ctx = makeContext();
        const stale = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "manual",
            target: "local",
            status: "running",
            startedAt: "2026-01-01T00:00:00.000Z",
        });
        const done = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "manual",
            target: "local",
            status: "success",
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:05.000Z",
        });
        try {
            ctx.scheduler.startInterval();
            await vi.waitFor(() => expect(ctx.snapshotRuns.getById(stale.id)?.status).toBe("failed"));
            const recovered = ctx.snapshotRuns.getById(stale.id);
            expect(recovered?.error).toBe("Interrupted");
            expect(recovered?.finished_at).toEqual(expect.any(String));
            expect(recovered?.duration_ms).toBeGreaterThanOrEqual(0);
            expect(ctx.snapshotRuns.getById(done.id)?.status).toBe("success");
        } finally {
            ctx.scheduler.stopInterval();
        }
    });

    it("runs an immediate catch-up tick on start and stops cleanly", async () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo" });
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260102-033005-abcd", "demo"));
        vi.mocked(listStackSnapshots).mockResolvedValue([]);

        try {
            ctx.scheduler.startInterval();
            await vi.waitFor(() => expect(createStackSnapshot).toHaveBeenCalledTimes(1));
            await vi.waitFor(() => expect(ctx.snapshotRuns.listByStack("demo")).toHaveLength(1));
            // Starting again does not create a second timer or a second run.
            ctx.scheduler.startInterval();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(createStackSnapshot).toHaveBeenCalledTimes(1);
        } finally {
            ctx.scheduler.stopInterval();
        }
        // A stopped scheduler does not run new ticks.
        await ctx.scheduler.tick(new Date("2026-01-03T04:00:00.000Z"));
        expect(createStackSnapshot).toHaveBeenCalledTimes(1);
    });
});
