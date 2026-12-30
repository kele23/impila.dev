import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AlertEventRepository, SnapshotRunRepository, SnapshotScheduleRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import { createStackSnapshot, deleteStackSnapshot, listStackSnapshots } from "./snapshots";
import {
    applySnapshotRetention,
    clearStackBackupState,
    deleteSnapshotSchedule,
    getSnapshotSchedule,
    listSnapshotRuns,
    listSnapshotStatuses,
    runStackSnapshot,
    upsertSnapshotSchedule,
} from "./snapshot-jobs";
import type { SnapshotJobEvent, SnapshotSchedule, SnapshotSummary } from "./snapshot-types";
import type { TerminalSink } from "./terminals";

vi.mock("./snapshots", () => ({
    createStackSnapshot: vi.fn(),
    deleteStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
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

const sink: TerminalSink = {
    id: "sink-1",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

function summary(snapshotId: string, createdAt: string, warnings: string[] = []): SnapshotSummary {
    return {
        snapshotId,
        stackName: "demo",
        createdAt,
        sizeBytes: 4242,
        nodeId: "node-a",
        impilaVersion: "1.0.0",
        consistency: "stopped",
        warnings,
        volumes: [],
    };
}

function makeSchedule(overrides: Partial<SnapshotSchedule> = {}): SnapshotSchedule {
    return {
        stackName: "demo",
        target: "local",
        frequency: "daily",
        atTime: "03:30",
        weekday: null,
        timezone: "UTC",
        enabled: true,
        keepLast: 1,
        keepDaily: 0,
        keepWeekly: 0,
        keepMonthly: 0,
        nextRunAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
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

interface FakeSession {
    id: string;
    userID?: number;
    endpoint: string;
    emitAgent: ReturnType<typeof vi.fn>;
}

function makeContext() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-snapshot-jobs-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const snapshotSchedules = new SnapshotScheduleRepository(db);
    const snapshotRuns = new SnapshotRunRepository(db);
    const sessions = new Map<string, FakeSession>();
    const peers = new Map<string, { node_id: string }>([["peer-a", { node_id: "peer-a" }]]);
    const users = new Map<number, { id: number; username: string }>([
        [1, { id: 1, username: "alice" }],
        [2, { id: 2, username: "bob" }],
    ]);
    const canView = vi.fn((_user: unknown, _endpoint: string, _stackName: string) => true);
    const getStack = vi.fn(async (name: string) => {
        if (name === "missing") {
            throw new Error("Stack not found");
        }
        return { name };
    });
    const runtime = {
        snapshotSchedules,
        snapshotRuns,
        stackService: { getStack },
        peers: { get: (nodeId: string) => peers.get(nodeId), list: () => Array.from(peers.values()) },
        authz: {
            findActiveUser: (userId: number) => users.get(userId),
            canViewStack: canView,
        },
        sessions,
    } as unknown as Runtime;
    function addSession(id: string, userID: number | undefined, endpoint = "") {
        const session: FakeSession = { id, userID, endpoint, emitAgent: vi.fn() };
        sessions.set(id, session);
        return session;
    }
    return { runtime, db, snapshotSchedules, snapshotRuns, sessions, addSession, canView, getStack };
}

function emittedJobs(session: FakeSession): SnapshotJobEvent[] {
    return session.emitAgent.mock.calls.map((call) => (call[1] as { job: SnapshotJobEvent }).job);
}

describe("runStackSnapshot", () => {
    it("records a successful manual run and forwards progress only to authorized sessions", async () => {
        const ctx = makeContext();
        const allowed = ctx.addSession("allowed", 1);
        const denied = ctx.addSession("denied", 2);
        const anonymous = ctx.addSession("anonymous", undefined);
        ctx.canView.mockImplementation((user: unknown, _endpoint: string, stackName: string) => {
            return (user as { id: number }).id === 1 && stackName === "demo";
        });
        const resultSummary = summary("20260101-000000-abcd", "2026-01-01T00:00:05.000Z", ["w1", "w2"]);
        vi.mocked(createStackSnapshot).mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onProgress?.("starting");
            input.onProgress?.("stopping");
            input.onProgress?.("capturing");
            input.onProgress?.("uploading");
            input.onProgress?.("finalizing");
            input.onProgress?.("restarting");
            return resultSummary;
        });

        const result = await runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "demo" });

        expect(result.snapshot).toEqual(resultSummary);
        expect(result.run).toMatchObject({
            stackName: "demo",
            trigger: "manual",
            target: "local",
            status: "success",
            snapshotId: "20260101-000000-abcd",
            scheduleId: null,
            sizeBytes: 4242,
            warnings: 2,
            error: null,
            retentionDeleted: 0,
            retentionError: null,
        });
        expect(result.run.finishedAt).toEqual(expect.any(String));
        expect(result.run.durationMs).toBeGreaterThanOrEqual(0);
        const stored = await listSnapshotRuns(ctx.runtime, { stackName: "demo" });
        expect(stored).toEqual([result.run]);

        expect(emittedJobs(allowed).map((job) => job.phase)).toEqual([
            "starting",
            "stopping",
            "capturing",
            "uploading",
            "finalizing",
            "restarting",
            "done",
        ]);
        expect(allowed.emitAgent).toHaveBeenCalledWith("snapshotJob", {
            ok: true,
            job: expect.objectContaining({
                stackName: "demo",
                runId: result.run.id,
                trigger: "manual",
                status: "running",
                phase: "starting",
            }),
        });
        const done = emittedJobs(allowed).at(-1);
        expect(done).toMatchObject({ status: "success", snapshotId: "20260101-000000-abcd", runId: result.run.id });
        expect(denied.emitAgent).not.toHaveBeenCalled();
        expect(anonymous.emitAgent).not.toHaveBeenCalled();
    });

    it("records a failed run and rethrows the failure", async () => {
        const ctx = makeContext();
        const session = ctx.addSession("allowed", 1);
        vi.mocked(createStackSnapshot).mockRejectedValue(new Error("disk full"));

        await expect(
            runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "demo", target: "peer-a", trigger: "schedule" }),
        ).rejects.toThrow("disk full");

        const runs = await listSnapshotRuns(ctx.runtime, { stackName: "demo" });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
            status: "failed",
            error: "disk full",
            snapshotId: null,
            target: "peer-a",
            trigger: "schedule",
            retentionDeleted: 0,
        });
        expect(runs[0].finishedAt).toEqual(expect.any(String));
        expect(runs[0].durationMs).toBeGreaterThanOrEqual(0);
        const jobs = emittedJobs(session);
        expect(jobs.map((job) => job.phase)).toEqual(["starting", "failed"]);
        expect(jobs[1]).toMatchObject({ status: "failed", message: "disk full", runId: runs[0].id });
    });

    it("does not create a run row when the stack does not exist", async () => {
        const ctx = makeContext();
        const session = ctx.addSession("allowed", 1);

        await expect(runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "missing" })).rejects.toThrow(
            "Stack not found",
        );

        expect(await listSnapshotRuns(ctx.runtime, { stackName: "missing" })).toEqual([]);
        expect(createStackSnapshot).not.toHaveBeenCalled();
        expect(session.emitAgent).not.toHaveBeenCalled();
    });

    it("records a backup-failed alert after a failed run without masking the snapshot error", async () => {
        const ctx = makeContext();
        const runtime = ctx.runtime as unknown as { alertEvents?: unknown; settings?: unknown };
        const alertEvents = new AlertEventRepository(ctx.db);
        runtime.alertEvents = alertEvents;
        runtime.settings = { get: async () => undefined, set: async () => undefined };
        vi.mocked(createStackSnapshot).mockRejectedValue(new Error("disk full"));

        await expect(
            runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "demo", target: "peer-a", trigger: "schedule" }),
        ).rejects.toThrow("disk full");

        const runs = await listSnapshotRuns(ctx.runtime, { stackName: "demo" });
        const rows = alertEvents.list();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            kind: "backup-failed",
            dedupe_key: "backup-failed:" + runs[0].id,
            subject: "demo",
            status: "skipped",
            error: "No alert channel configured",
        });
        expect(JSON.parse(rows[0].payload as string)).toMatchObject({
            stackName: "demo",
            runId: runs[0].id,
            trigger: "schedule",
            target: "peer-a",
            error: "disk full",
        });
    });

    it("keeps the snapshot error when alert recording fails", async () => {
        const ctx = makeContext();
        const runtime = ctx.runtime as unknown as { alertEvents?: unknown; settings?: unknown };
        runtime.alertEvents = {
            latestByDedupeKey: () => {
                throw new Error("alert store down");
            },
            insert: () => {
                throw new Error("alert store down");
            },
            update: () => {
                throw new Error("alert store down");
            },
        };
        runtime.settings = { get: async () => undefined, set: async () => undefined };
        vi.mocked(createStackSnapshot).mockRejectedValue(new Error("disk full"));

        await expect(runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "demo" })).rejects.toThrow("disk full");
    });

    it("does not record a backup-failed alert for a successful run", async () => {
        const ctx = makeContext();
        const runtime = ctx.runtime as unknown as { alertEvents?: unknown; settings?: unknown };
        const alertEvents = new AlertEventRepository(ctx.db);
        runtime.alertEvents = alertEvents;
        runtime.settings = { get: async () => undefined, set: async () => undefined };
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260101-000000-abcd", "2026-01-01T00:00:05.000Z"));

        await runStackSnapshot(ctx.runtime, sink, { userId: 1, endpoint: "" }, { stackName: "demo" });
        expect(alertEvents.list()).toEqual([]);
    });

    it("links a scheduled run to its stack schedule and rejects invalid triggers", async () => {
        const ctx = makeContext();
        const schedule = await upsertSnapshotSchedule(ctx.runtime, {
            stackName: "demo",
            schedule: { frequency: "daily", atTime: "03:30", timezone: "UTC" },
        });
        vi.mocked(createStackSnapshot).mockResolvedValue(summary("20260102-033000-abcd", "2026-01-02T03:30:00.000Z"));
        const result = await runStackSnapshot(ctx.runtime, sink, { userId: 0, endpoint: "" }, { stackName: "demo", trigger: "schedule" });
        expect(result.run.scheduleId).not.toBeNull();
        expect(result.run.scheduleId).toBeGreaterThan(0);
        expect(schedule.stackName).toBe("demo");
        await expect(
            runStackSnapshot(
                ctx.runtime,
                sink,
                { userId: 0, endpoint: "" },
                {
                    stackName: "demo",
                    trigger: "bogus" as unknown as "manual",
                },
            ),
        ).rejects.toThrow("Invalid snapshot run trigger");
        await expect(runStackSnapshot(ctx.runtime, sink, { userId: 0, endpoint: "" }, { stackName: "../evil" })).rejects.toThrow(
            "Invalid stack name",
        );
    });
});

describe("snapshot schedules", () => {
    it("upserts, reads and deletes daily and weekly schedules", async () => {
        const ctx = makeContext();
        const schedule = await upsertSnapshotSchedule(ctx.runtime, {
            stackName: "demo",
            schedule: { frequency: "daily", atTime: "03:30", timezone: "Europe/Rome" },
        });
        expect(schedule).toMatchObject({
            stackName: "demo",
            target: "local",
            frequency: "daily",
            atTime: "03:30",
            weekday: null,
            timezone: "Europe/Rome",
            enabled: true,
            keepLast: 7,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
        });
        expect(schedule.nextRunAt).toEqual(expect.any(String));
        expect(Date.parse(schedule.nextRunAt as string)).toBeGreaterThan(Date.now());
        expect(schedule.createdAt).toBe(schedule.updatedAt);
        expect(await getSnapshotSchedule(ctx.runtime, { stackName: "demo" })).toEqual(schedule);
        expect(await getSnapshotSchedule(ctx.runtime, { stackName: "other" })).toBeNull();

        await new Promise((resolve) => setTimeout(resolve, 5));
        const updated = await upsertSnapshotSchedule(ctx.runtime, {
            stackName: "demo",
            schedule: {
                frequency: "weekly",
                weekday: 0,
                atTime: "05:00",
                timezone: "UTC",
                target: "peer-a",
                enabled: false,
                keepLast: 3,
                keepDaily: 4,
                keepWeekly: 5,
                keepMonthly: 6,
            },
        });
        expect(updated.createdAt).toBe(schedule.createdAt);
        expect(updated.updatedAt).not.toBe(schedule.updatedAt);
        expect(updated).toMatchObject({
            frequency: "weekly",
            weekday: 0,
            atTime: "05:00",
            timezone: "UTC",
            target: "peer-a",
            enabled: false,
            keepLast: 3,
            keepDaily: 4,
            keepWeekly: 5,
            keepMonthly: 6,
        });

        const rawSchedule = ctx.snapshotSchedules.get("demo");
        const history = ctx.snapshotRuns.insert({
            scheduleId: rawSchedule ? rawSchedule.id : null,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            startedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(history.schedule_id).toBe(rawSchedule?.id);

        await deleteSnapshotSchedule(ctx.runtime, { stackName: "demo" });
        expect(await getSnapshotSchedule(ctx.runtime, { stackName: "demo" })).toBeNull();
        // History is kept but no longer points at the deleted schedule.
        expect(ctx.snapshotRuns.getById(history.id)?.schedule_id).toBeNull();
        expect(ctx.snapshotRuns.listByStack("demo")).toHaveLength(1);
        await expect(deleteSnapshotSchedule(ctx.runtime, { stackName: "demo" })).resolves.toBeUndefined();
    });

    it("rejects invalid schedule input and unknown stacks", async () => {
        const ctx = makeContext();
        const base = { frequency: "daily", atTime: "03:30", timezone: "UTC" };
        const cases: Array<{ stackName?: unknown; schedule?: unknown; error: string }> = [
            { stackName: "../evil", schedule: base, error: "Invalid stack name" },
            { stackName: "", schedule: base, error: "Invalid stack name" },
            { stackName: "demo", schedule: null, error: "Invalid snapshot schedule" },
            { stackName: "demo", schedule: [], error: "Invalid snapshot schedule" },
            { stackName: "demo", schedule: { ...base, frequency: "hourly" }, error: "daily or weekly" },
            { stackName: "demo", schedule: { ...base, atTime: "9:00" }, error: "HH:MM" },
            { stackName: "demo", schedule: { ...base, atTime: "24:00" }, error: "HH:MM" },
            { stackName: "demo", schedule: { ...base, timezone: "Not/AZone" }, error: "Invalid timezone" },
            { stackName: "demo", schedule: { ...base, timezone: "+01:00" }, error: "Invalid timezone" },
            { stackName: "demo", schedule: { ...base, weekday: 1 }, error: "not allowed for daily" },
            { stackName: "demo", schedule: { frequency: "weekly", weekday: 7, atTime: "03:30", timezone: "UTC" }, error: "weekday" },
            { stackName: "demo", schedule: { frequency: "weekly", atTime: "03:30", timezone: "UTC" }, error: "weekday" },
            { stackName: "demo", schedule: { ...base, target: "unknown-peer" }, error: "Unknown backup target" },
            { stackName: "demo", schedule: { ...base, enabled: "yes" }, error: "enabled" },
            { stackName: "demo", schedule: { ...base, keepLast: -1 }, error: "keepLast" },
            { stackName: "demo", schedule: { ...base, keepLast: 101 }, error: "keepLast" },
            { stackName: "demo", schedule: { ...base, keepLast: 1.5 }, error: "keepLast" },
            { stackName: "demo", schedule: { ...base, keepDaily: 367 }, error: "keepDaily" },
            { stackName: "demo", schedule: { ...base, keepWeekly: 105 }, error: "keepWeekly" },
            { stackName: "demo", schedule: { ...base, keepMonthly: 121 }, error: "keepMonthly" },
        ];
        for (const testCase of cases) {
            await expect(
                upsertSnapshotSchedule(ctx.runtime, {
                    stackName: testCase.stackName === undefined ? "demo" : testCase.stackName,
                    schedule: testCase.schedule,
                }),
                JSON.stringify(testCase),
            ).rejects.toThrow(testCase.error);
        }
        await expect(upsertSnapshotSchedule(ctx.runtime, { stackName: "missing", schedule: base })).rejects.toThrow("Stack not found");
        await expect(getSnapshotSchedule(ctx.runtime, { stackName: "../evil" })).rejects.toThrow("Invalid stack name");
        await expect(deleteSnapshotSchedule(ctx.runtime, { stackName: "../evil" })).rejects.toThrow("Invalid stack name");
        await expect(listSnapshotRuns(ctx.runtime, { stackName: "../evil" })).rejects.toThrow("Invalid stack name");
        expect(ctx.snapshotSchedules.list()).toEqual([]);
    });
});

describe("snapshot runs and statuses", () => {
    it("lists runs newest first and enforces the limit bounds", async () => {
        const ctx = makeContext();
        const base = Date.parse("2026-01-01T00:00:00.000Z");
        for (let index = 0; index < 105; index += 1) {
            ctx.snapshotRuns.insert({
                scheduleId: null,
                stackName: "demo",
                trigger: "manual",
                target: "local",
                status: "success",
                startedAt: new Date(base + index * 1000).toISOString(),
            });
        }
        ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "other",
            trigger: "manual",
            target: "local",
            status: "success",
            startedAt: "2026-02-01T00:00:00.000Z",
        });
        const defaults = await listSnapshotRuns(ctx.runtime, { stackName: "demo" });
        expect(defaults).toHaveLength(20);
        expect(defaults[0].startedAt).toBe(new Date(base + 104 * 1000).toISOString());
        expect(defaults[19].startedAt).toBe(new Date(base + 85 * 1000).toISOString());
        const limited = await listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: 5 });
        expect(limited.map((run) => run.startedAt)).toEqual(
            [104, 103, 102, 101, 100].map((index) => new Date(base + index * 1000).toISOString()),
        );
        const capped = await listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: 500 });
        expect(capped).toHaveLength(100);
        expect(capped[0].startedAt).toBe(new Date(base + 104 * 1000).toISOString());
        expect(capped[99].startedAt).toBe(new Date(base + 5 * 1000).toISOString());
        await expect(listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: 0 })).rejects.toThrow("limit");
        await expect(listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: -3 })).rejects.toThrow("limit");
        await expect(listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: 1.5 })).rejects.toThrow("limit");
        await expect(listSnapshotRuns(ctx.runtime, { stackName: "demo", limit: "5" })).rejects.toThrow("limit");
    });

    it("reports the latest run and latest success per stack", async () => {
        const ctx = makeContext();
        const insertRun = (stackName: string, status: string, startedAt: string, snapshotId: string | null = null) =>
            ctx.snapshotRuns.insert({
                scheduleId: null,
                stackName,
                trigger: "manual",
                target: "local",
                status,
                snapshotId,
                startedAt,
            });
        insertRun("demo", "success", "2026-01-01T00:00:00.000Z", "20260101-000000-aaaa");
        insertRun("demo", "failed", "2026-01-02T00:00:00.000Z");
        insertRun("other", "running", "2026-01-03T00:00:00.000Z");
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "gamma" });

        const statuses = await listSnapshotStatuses(ctx.runtime);
        expect(Object.keys(statuses)).toEqual(["demo", "gamma", "other"]);
        expect(statuses.demo.lastRun?.status).toBe("failed");
        expect(statuses.demo.lastSuccess?.snapshotId).toBe("20260101-000000-aaaa");
        expect(statuses.other.lastRun?.status).toBe("running");
        expect(statuses.other.lastSuccess).toBeNull();
        expect(statuses.gamma).toEqual({ lastRun: null, lastSuccess: null });
    });

    it("clears schedule and run rows for one stack only", () => {
        const ctx = makeContext();
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "demo" });
        ctx.snapshotSchedules.upsert({ ...scheduleRowBase, stackName: "other" });
        ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "manual",
            target: "local",
            status: "success",
            startedAt: "2026-01-01T00:00:00.000Z",
        });
        ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "other",
            trigger: "manual",
            target: "local",
            status: "success",
            startedAt: "2026-01-01T00:00:00.000Z",
        });

        clearStackBackupState(ctx.runtime, "demo");
        expect(ctx.snapshotSchedules.get("demo")).toBeUndefined();
        expect(ctx.snapshotRuns.listByStack("demo")).toEqual([]);
        expect(ctx.snapshotSchedules.get("other")).toBeDefined();
        expect(ctx.snapshotRuns.listByStack("other")).toHaveLength(1);
    });
});

function recentSnapshots() {
    const now = Date.now();
    return {
        newest: summary("newest", new Date(now - 60_000).toISOString()),
        old: summary("old", new Date(now - 90 * 86_400_000).toISOString()),
        older: summary("older", new Date(now - 100 * 86_400_000).toISOString()),
    };
}

describe("applySnapshotRetention", () => {
    it("deletes old snapshots, updates the run row and emits a retention event", async () => {
        const ctx = makeContext();
        const session = ctx.addSession("allowed", 1);
        const run = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            snapshotId: "newest",
            startedAt: "2026-01-15T10:00:00.000Z",
            finishedAt: "2026-01-15T10:00:05.000Z",
            durationMs: 5000,
        });
        const snapshots = recentSnapshots();
        vi.mocked(listStackSnapshots).mockResolvedValue([snapshots.newest, snapshots.old, snapshots.older]);
        vi.mocked(deleteStackSnapshot).mockResolvedValue(undefined);

        const result = await applySnapshotRetention(ctx.runtime, makeSchedule(), run.id);

        expect(result).toEqual({ deleted: 2, error: null });
        expect(listStackSnapshots).toHaveBeenCalledWith(ctx.runtime, { stackName: "demo", target: "local" });
        expect(deleteStackSnapshot).toHaveBeenCalledTimes(2);
        expect(deleteStackSnapshot).toHaveBeenNthCalledWith(1, ctx.runtime, {
            stackName: "demo",
            snapshotId: "older",
            target: "local",
        });
        expect(deleteStackSnapshot).toHaveBeenNthCalledWith(2, ctx.runtime, {
            stackName: "demo",
            snapshotId: "old",
            target: "local",
        });
        const stored = ctx.snapshotRuns.getById(run.id);
        expect(stored?.retention_deleted).toBe(2);
        expect(stored?.retention_error).toBeNull();
        const retention = emittedJobs(session).find((job) => job.phase === "retention");
        expect(retention).toMatchObject({
            stackName: "demo",
            runId: run.id,
            trigger: "schedule",
            status: "success",
            phase: "retention",
            message: "Deleted 2 old snapshots",
        });
    });

    it("never deletes the newest snapshot or the run snapshot", async () => {
        const ctx = makeContext();
        const run = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            snapshotId: "older",
            startedAt: "2026-01-15T10:00:00.000Z",
        });
        const snapshots = recentSnapshots();
        vi.mocked(listStackSnapshots).mockResolvedValue([snapshots.newest, snapshots.old, snapshots.older]);
        vi.mocked(deleteStackSnapshot).mockResolvedValue(undefined);

        const result = await applySnapshotRetention(
            ctx.runtime,
            makeSchedule({ keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 }),
            run.id,
        );
        expect(result).toEqual({ deleted: 1, error: null });
        expect(deleteStackSnapshot).toHaveBeenCalledTimes(1);
        expect(deleteStackSnapshot).toHaveBeenCalledWith(ctx.runtime, {
            stackName: "demo",
            snapshotId: "old",
            target: "local",
        });
    });

    it("keeps snapshots and records the error when listing fails", async () => {
        const ctx = makeContext();
        const run = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            snapshotId: "newest",
            startedAt: "2026-01-15T10:00:00.000Z",
        });
        vi.mocked(listStackSnapshots).mockRejectedValue(new Error("store offline"));

        const result = await applySnapshotRetention(ctx.runtime, makeSchedule(), run.id);
        expect(result).toEqual({ deleted: 0, error: "Failed to list snapshots: store offline" });
        expect(deleteStackSnapshot).not.toHaveBeenCalled();
        const stored = ctx.snapshotRuns.getById(run.id);
        expect(stored?.retention_deleted).toBe(0);
        expect(stored?.retention_error).toBe("Failed to list snapshots: store offline");
    });

    it("stops on the first delete error and keeps the remaining snapshots", async () => {
        const ctx = makeContext();
        const run = ctx.snapshotRuns.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "success",
            snapshotId: "newest",
            startedAt: "2026-01-15T10:00:00.000Z",
        });
        const snapshots = recentSnapshots();
        vi.mocked(listStackSnapshots).mockResolvedValue([snapshots.newest, snapshots.old, snapshots.older]);
        vi.mocked(deleteStackSnapshot).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("delete failed"));

        const result = await applySnapshotRetention(ctx.runtime, makeSchedule(), run.id);
        expect(result).toEqual({ deleted: 1, error: "Failed to delete snapshot old: delete failed" });
        expect(deleteStackSnapshot).toHaveBeenCalledTimes(2);
        const stored = ctx.snapshotRuns.getById(run.id);
        expect(stored?.retention_deleted).toBe(1);
        expect(stored?.retention_error).toBe("Failed to delete snapshot old: delete failed");
    });
});
