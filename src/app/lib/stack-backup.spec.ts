import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { agentAck } = vi.hoisted(() => ({ agentAck: vi.fn() }));

vi.mock("./socket", () => ({ agentAck }));

import {
    DEFAULT_SCHEDULE_RETENTION,
    SNAPSHOT_JOB_EVENT,
    backupScheduleTargetOptions,
    backupTimezoneOptions,
    defaultSnapshotScheduleInput,
    deleteSnapshotSchedule,
    deriveBackupStatus,
    getSnapshotSchedule,
    isSnapshotJobForStack,
    isValidBackupTimezone,
    listSnapshotRuns,
    listSnapshotStatus,
    scheduleToInput,
    setSnapshotSchedule,
    upsertSnapshotSummary,
    validateScheduleDraft,
} from "./stack-backup";
import type { SnapshotRun, SnapshotSchedule, SnapshotStackStatus, SnapshotSummary } from "./stack-backup";

function run(overrides: Partial<SnapshotRun> = {}): SnapshotRun {
    return {
        id: 1,
        scheduleId: null,
        stackName: "demo",
        trigger: "manual",
        target: "local",
        snapshotId: "20261227T000000Z-abc",
        status: "success",
        startedAt: "2026-12-27T00:00:00.000Z",
        finishedAt: "2026-12-27T00:00:10.000Z",
        durationMs: 10000,
        sizeBytes: 1024,
        warnings: 0,
        error: null,
        retentionDeleted: 0,
        retentionError: null,
        ...overrides,
    };
}

beforeEach(() => {
    agentAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("backup schedule and run RPC wrappers", () => {
    it("uses positional arguments and exposes the snapshot job event name", async () => {
        expect(SNAPSHOT_JOB_EVENT).toBe("snapshotJob");
        agentAck.mockResolvedValue({ ok: true, schedule: null });
        await expect(getSnapshotSchedule("node-a", "demo")).resolves.toEqual({ ok: true, schedule: null });
        expect(agentAck).toHaveBeenCalledWith("node-a", "getSnapshotSchedule", "demo");
    });

    it("normalizes missing schedules and missing runs to empty values", async () => {
        agentAck.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
        await expect(getSnapshotSchedule("", "demo")).resolves.toEqual({ ok: true, schedule: null });
        await expect(listSnapshotRuns("", "demo")).resolves.toEqual({ ok: true, runs: [] });
    });

    it("sends schedule input as the second positional argument and preserves failures", async () => {
        const schedule = {
            stackName: "demo",
            target: "local",
            frequency: "daily",
            atTime: "02:00",
            weekday: null,
            timezone: "UTC",
            enabled: true,
            keepLast: 7,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
            nextRunAt: "2026-12-28T02:00:00.000Z",
            createdAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
        } satisfies SnapshotSchedule;
        agentAck.mockResolvedValueOnce({ ok: true, schedule });
        const input = { frequency: "daily" as const, atTime: "02:00", timezone: "UTC" };
        await expect(setSnapshotSchedule("node-a", "demo", input)).resolves.toEqual({ ok: true, schedule });
        expect(agentAck).toHaveBeenCalledWith("node-a", "setSnapshotSchedule", "demo", input);

        agentAck.mockResolvedValueOnce({ ok: false, msg: "stacks.backup.errors.failed", msgi18n: true });
        await expect(setSnapshotSchedule("", "demo", input)).resolves.toEqual({
            ok: false,
            msg: "stacks.backup.errors.failed",
            msgi18n: true,
        });
    });

    it("deletes schedules by stack name", async () => {
        agentAck.mockResolvedValue({ ok: true });
        await expect(deleteSnapshotSchedule("node-a", "demo")).resolves.toEqual({ ok: true });
        expect(agentAck).toHaveBeenCalledWith("node-a", "deleteSnapshotSchedule", "demo");
    });

    it("omits the run limit when not requested and clamps explicit limits", async () => {
        agentAck.mockResolvedValue({ ok: true, runs: [run()] });
        await listSnapshotRuns("", "demo");
        expect(agentAck).toHaveBeenLastCalledWith("", "listSnapshotRuns", "demo");
        await listSnapshotRuns("", "demo", 250);
        expect(agentAck).toHaveBeenLastCalledWith("", "listSnapshotRuns", "demo", 100);
        await listSnapshotRuns("", "demo", 5);
        expect(agentAck).toHaveBeenLastCalledWith("", "listSnapshotRuns", "demo", 5);
    });

    it("loads per-node snapshot statuses", async () => {
        const statuses: Record<string, SnapshotStackStatus> = { demo: { lastRun: run(), lastSuccess: run() } };
        agentAck.mockResolvedValue({ ok: true, statuses });
        await expect(listSnapshotStatus("node-a")).resolves.toEqual({ ok: true, statuses });
        expect(agentAck).toHaveBeenCalledWith("node-a", "listSnapshotStatus");

        agentAck.mockResolvedValue({ ok: true });
        await expect(listSnapshotStatus("")).resolves.toEqual({ ok: true, statuses: {} });
    });

    it("maps a timeout to a translated failure", async () => {
        vi.useFakeTimers();
        agentAck.mockReturnValue(new Promise(() => {}));
        const pending = getSnapshotSchedule("", "demo");
        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "stacks.backup.errors.timeout",
            msgi18n: true,
        });
    });
});

describe("backup schedule helpers", () => {
    it("builds defaults aligned with the backend", () => {
        const input = defaultSnapshotScheduleInput("local", "Europe/Rome");
        expect(input).toEqual({
            target: "local",
            frequency: "daily",
            atTime: "02:00",
            weekday: null,
            timezone: "Europe/Rome",
            enabled: true,
            keepLast: DEFAULT_SCHEDULE_RETENTION.keepLast,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
        });
    });

    it("derives form values from a weekly schedule", () => {
        const schedule: SnapshotSchedule = {
            stackName: "demo",
            target: "node-b",
            frequency: "weekly",
            atTime: "23:30",
            weekday: 5,
            timezone: "Europe/Rome",
            enabled: false,
            keepLast: 3,
            keepDaily: 2,
            keepWeekly: 1,
            keepMonthly: 4,
            nextRunAt: null,
            createdAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
        };
        expect(scheduleToInput(schedule)).toEqual({
            target: "node-b",
            frequency: "weekly",
            atTime: "23:30",
            weekday: 5,
            timezone: "Europe/Rome",
            enabled: false,
            keepLast: 3,
            keepDaily: 2,
            keepWeekly: 1,
            keepMonthly: 4,
        });
    });

    it("validates time, weekday, timezone and retention values", () => {
        const valid = {
            target: "local",
            frequency: "weekly" as const,
            atTime: "02:05",
            weekday: 6,
            timezone: "UTC",
            keepLast: 7,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
        };
        expect(validateScheduleDraft(valid)).toBeNull();
        expect(validateScheduleDraft({ ...valid, atTime: "24:00" })).toBe("stacks.backup.schedule.errors.time");
        expect(validateScheduleDraft({ ...valid, atTime: "2:00" })).toBe("stacks.backup.schedule.errors.time");
        expect(validateScheduleDraft({ ...valid, weekday: null })).toBe("stacks.backup.schedule.errors.weekday");
        expect(validateScheduleDraft({ ...valid, weekday: 7 })).toBe("stacks.backup.schedule.errors.weekday");
        expect(validateScheduleDraft({ ...valid, timezone: "Not/AZone" })).toBe("stacks.backup.schedule.errors.timezone");
        expect(validateScheduleDraft({ ...valid, timezone: "+01:00" })).toBe("stacks.backup.schedule.errors.timezone");
        expect(validateScheduleDraft({ ...valid, timezone: "-05:00" })).toBe("stacks.backup.schedule.errors.timezone");
        expect(validateScheduleDraft({ ...valid, atTime: "02:00\n" })).toBe("stacks.backup.schedule.errors.time");
        expect(validateScheduleDraft({ ...valid, keepDaily: -1 })).toBe("stacks.backup.schedule.errors.retention");
        expect(validateScheduleDraft({ ...valid, keepLast: 1.5 })).toBe("stacks.backup.schedule.errors.retention");
        expect(validateScheduleDraft({ ...valid, keepLast: 101 })).toBe("stacks.backup.schedule.errors.retention");
        expect(validateScheduleDraft({ ...valid, keepDaily: 366, keepWeekly: 104, keepMonthly: 120 })).toBeNull();
        expect(validateScheduleDraft({ ...valid, keepDaily: 367 })).toBe("stacks.backup.schedule.errors.retention");
        expect(validateScheduleDraft({ ...valid, target: "  " })).toBe("stacks.backup.schedule.errors.target");
        expect(validateScheduleDraft({ ...valid, frequency: "daily", weekday: null })).toBeNull();
        expect(isValidBackupTimezone("Europe/Rome")).toBe(true);
        expect(isValidBackupTimezone("+01:00")).toBe(false);
        expect(isValidBackupTimezone(" UTC")).toBe(false);
        expect(isValidBackupTimezone("Europe/Nowhere")).toBe(false);
    });

    it("keeps known offline peers selectable and includes local and current values", () => {
        const options = backupScheduleTargetOptions(
            [
                { id: "local", kind: "local", label: "Local", online: true },
                { id: "node-b", kind: "peer", label: "Node B", online: false },
            ],
            "This node",
            "offline",
            "node-c",
        );
        expect(options).toEqual([
            { value: "local", label: "This node" },
            { value: "node-b", label: "Node B (offline)" },
            { value: "node-c", label: "node-c" },
        ]);
    });

    it("always offers UTC and the current time zone in the timezone select", () => {
        const options = backupTimezoneOptions(
            [
                { tzCode: "Europe/Rome", label: "Europe/Rome (GMT+01:00)" },
                { tzCode: "UTC", label: "UTC" },
            ],
            "Europe/Rome",
        );
        expect(options.map((option) => option.value)).toEqual(["UTC", "Europe/Rome"]);
    });

    it("derives backup status badges from the last run and last success", () => {
        expect(deriveBackupStatus(null)).toMatchObject({ state: "none", tone: "neutral" });
        expect(
            deriveBackupStatus({ lastRun: run({ status: "running", finishedAt: null, durationMs: null }), lastSuccess: null }),
        ).toMatchObject({
            state: "running",
            tone: "accent",
        });
        expect(deriveBackupStatus({ lastRun: run({ status: "failed", error: "boom" }), lastSuccess: run() })).toMatchObject({
            state: "failed",
            tone: "err",
            stale: true,
        });
        expect(deriveBackupStatus({ lastRun: run(), lastSuccess: run() })).toMatchObject({ state: "success", tone: "ok", stale: false });
    });

    it("matches snapshotJob pushes by stack and stamped endpoint", () => {
        const job = {
            stackName: "demo",
            runId: 1,
            trigger: "manual" as const,
            status: "running" as const,
            phase: "capturing",
        };
        expect(isSnapshotJobForStack({ ok: true, job, endpoint: "" }, "demo", "")).toBe(true);
        expect(isSnapshotJobForStack({ ok: true, job }, "demo", "")).toBe(true);
        expect(isSnapshotJobForStack({ ok: true, job }, "demo", "node-b")).toBe(false);
        expect(isSnapshotJobForStack({ ok: true, job, endpoint: "node-b" }, "demo", "node-b")).toBe(true);
        expect(isSnapshotJobForStack({ ok: true, job, endpoint: "" }, "demo", "node-b")).toBe(false);
        expect(isSnapshotJobForStack({ ok: true, job: { ...job, stackName: "other" }, endpoint: "" }, "demo", "")).toBe(false);
        expect(isSnapshotJobForStack({ ok: false, job, endpoint: "" }, "demo", "")).toBe(false);
        expect(isSnapshotJobForStack({ ok: true, endpoint: "" }, "demo", "")).toBe(false);
        expect(isSnapshotJobForStack(null, "demo", "")).toBe(false);
    });
});

describe("backup snapshot list helpers", () => {
    const base: SnapshotSummary = {
        snapshotId: "20261227T000000Z-abc",
        stackName: "demo",
        createdAt: "2026-12-27T00:00:00.000Z",
        sizeBytes: 1024,
        nodeId: "node-a",
        impilaVersion: "1.2.3",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };

    it("inserts a newly created snapshot without duplicating an existing entry", () => {
        const created: SnapshotSummary = {
            ...base,
            snapshotId: "20261228T000000Z-def",
            createdAt: "2026-12-28T00:00:00.000Z",
        };
        const inserted = upsertSnapshotSummary([base], created);
        expect(inserted.map((item) => item.snapshotId)).toEqual([created.snapshotId, base.snapshotId]);

        const replaced = upsertSnapshotSummary(inserted, { ...base, warnings: ["kept"] });
        expect(replaced.map((item) => item.snapshotId)).toEqual([base.snapshotId, created.snapshotId]);
        expect(replaced[0].warnings).toEqual(["kept"]);
    });
});
