import { log } from "../log";
import type { Runtime } from "../runtime";
import type { SnapshotRunRow, SnapshotScheduleRow } from "../db/repositories";
import {
    SNAPSHOT_JOB_EVENT,
    SnapshotError,
    normalizeSnapshotTarget,
    snapshotTargetId,
    validateSnapshotStackName,
    type SnapshotJobEvent,
    type SnapshotRun,
    type SnapshotRunStatus,
    type SnapshotRunTrigger,
    type SnapshotSchedule,
    type SnapshotScheduleFrequency,
    type SnapshotStackStatus,
    type SnapshotSummary,
} from "./snapshot-types";
import { createStackSnapshot, deleteStackSnapshot, listStackSnapshots, type SnapshotActor } from "./snapshots";
import { notifyBackupFailed } from "./ops-alerts";
import type { TerminalSink } from "./terminals";
import {
    SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS,
    SNAPSHOT_SCHEDULE_RETENTION_MAX,
    isValidSnapshotAtTime,
    isValidSnapshotRetention,
    isValidSnapshotScheduleFrequency,
    isValidSnapshotTimezone,
    isValidSnapshotWeekday,
    type SnapshotScheduleRetentionKey,
} from "../../common/snapshot-schedule";

const DEFAULT_RUN_LIMIT = 20;
const MAX_RUN_LIMIT = 100;
const MAX_RETENTION_DELETIONS = 50;
const DAY_MS = 86_400_000;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export interface SnapshotRetentionPolicy {
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function localDateFormatter(timezone: string): Intl.DateTimeFormat {
    let formatter = formatterCache.get(timezone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat("en-US", {
            timeZone: timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
        });
        formatterCache.set(timezone, formatter);
    }
    return formatter;
}

interface LocalDateTimeParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}

function getLocalParts(timezone: string, date: Date): LocalDateTimeParts {
    const parts = localDateFormatter(timezone).formatToParts(date);
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let minute = 0;
    let second = 0;
    for (const part of parts) {
        switch (part.type) {
            case "year":
                year = Number(part.value);
                break;
            case "month":
                month = Number(part.value);
                break;
            case "day":
                day = Number(part.value);
                break;
            case "hour":
                hour = Number(part.value);
                break;
            case "minute":
                minute = Number(part.value);
                break;
            case "second":
                second = Number(part.value);
                break;
            default:
                break;
        }
    }
    return { year, month, day, hour, minute, second };
}

/** Offset of the local wall clock from UTC at the given instant, in milliseconds. */
function getOffsetMs(timezone: string, instant: Date): number {
    const parts = getLocalParts(timezone, instant);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const instantMs = Math.floor(instant.getTime() / 1000) * 1000;
    return asUtc - instantMs;
}

/**
 * Resolve a local wall-clock time in a timezone to every matching UTC instant.
 * Nonexistent times (DST spring forward) yield no instant; ambiguous times (fall
 * back) yield both, sorted from the earlier instant to the later one.
 */
function resolveLocalWallTime(timezone: string, year: number, month: number, day: number, hour: number, minute: number): Date[] {
    const wallUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const offsets = new Set<number>();
    for (const deltaHours of [-36, -12, 0, 12, 36]) {
        offsets.add(getOffsetMs(timezone, new Date(wallUtc + deltaHours * 3_600_000)));
    }
    const instants = new Map<number, Date>();
    for (const offset of offsets) {
        const timestamp = wallUtc - offset;
        const parts = getLocalParts(timezone, new Date(timestamp));
        if (
            parts.year === year &&
            parts.month === month &&
            parts.day === day &&
            parts.hour === hour &&
            parts.minute === minute &&
            parts.second === 0
        ) {
            instants.set(timestamp, new Date(timestamp));
        }
    }
    return Array.from(instants.values()).sort((a, b) => a.getTime() - b.getTime());
}

function validateTimezone(value: unknown): string {
    if (!isValidSnapshotTimezone(value)) {
        throw new SnapshotError("Invalid timezone");
    }
    return value;
}

function validateFrequency(value: unknown): SnapshotScheduleFrequency {
    if (!isValidSnapshotScheduleFrequency(value)) {
        throw new SnapshotError("Schedule frequency must be daily or weekly");
    }
    return value;
}

function parseAtTime(value: unknown): { hour: number; minute: number } {
    // Older builds accepted a trailing newline through the "$" anchor; trim
    // legacy persisted values before validating or computing the next run.
    const normalized = typeof value === "string" ? value.trim() : value;
    if (!isValidSnapshotAtTime(normalized)) {
        throw new SnapshotError("Schedule time must use HH:MM (24-hour)");
    }
    const hour = Number(normalized.slice(0, 2));
    const minute = Number(normalized.slice(3, 5));
    return { hour, minute };
}

function validateAtTime(value: unknown): string {
    parseAtTime(value);
    return typeof value === "string" ? value.trim() : "";
}

function validateWeekday(value: unknown): number {
    if (!isValidSnapshotWeekday(value)) {
        throw new SnapshotError("weekday must be an integer between 0 and 6 for weekly schedules");
    }
    return value;
}

function validateRetentionBound(name: SnapshotScheduleRetentionKey, value: unknown): number {
    if (!isValidSnapshotRetention(name, value)) {
        throw new SnapshotError(name + " must be an integer between 0 and " + SNAPSHOT_SCHEDULE_RETENTION_MAX[name]);
    }
    return value;
}

interface ValidatedScheduleFields {
    target: string;
    frequency: SnapshotScheduleFrequency;
    atTime: string;
    weekday: number | null;
    timezone: string;
    enabled: boolean;
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
}

function validateScheduleInput(raw: unknown): ValidatedScheduleFields {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new SnapshotError("Invalid snapshot schedule");
    }
    const input = raw as Record<string, unknown>;
    const frequency = validateFrequency(input.frequency);
    const atTime = validateAtTime(input.atTime);
    const timezone = validateTimezone(input.timezone);
    let weekday: number | null = null;
    if (frequency === "weekly") {
        weekday = validateWeekday(input.weekday);
    } else if (input.weekday !== undefined && input.weekday !== null) {
        throw new SnapshotError("weekday is not allowed for daily schedules");
    }
    let target = "local";
    if (input.target !== undefined) {
        target = snapshotTargetId(normalizeSnapshotTarget(input.target));
    }
    let enabled = true;
    if (input.enabled !== undefined) {
        if (typeof input.enabled !== "boolean") {
            throw new SnapshotError("enabled must be a boolean");
        }
        enabled = input.enabled;
    }
    const keepLast =
        input.keepLast === undefined ? SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS.keepLast : validateRetentionBound("keepLast", input.keepLast);
    const keepDaily =
        input.keepDaily === undefined
            ? SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS.keepDaily
            : validateRetentionBound("keepDaily", input.keepDaily);
    const keepWeekly =
        input.keepWeekly === undefined
            ? SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS.keepWeekly
            : validateRetentionBound("keepWeekly", input.keepWeekly);
    const keepMonthly =
        input.keepMonthly === undefined
            ? SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS.keepMonthly
            : validateRetentionBound("keepMonthly", input.keepMonthly);
    return { target, frequency, atTime, weekday, timezone, enabled, keepLast, keepDaily, keepWeekly, keepMonthly };
}

function validateTargetPeer(runtime: Runtime, target: string): string {
    if (target === "local") {
        return target;
    }
    if (!runtime.peers.get(target)) {
        throw new SnapshotError("Unknown backup target: " + target);
    }
    return target;
}

export function computeNextRunAt(schedule: Pick<SnapshotSchedule, "frequency" | "atTime" | "weekday" | "timezone">, now: Date): string {
    const frequency = validateFrequency(schedule.frequency);
    const { hour, minute } = parseAtTime(schedule.atTime);
    const timezone = validateTimezone(schedule.timezone);
    let targetWeekday: number | null = null;
    if (frequency === "weekly") {
        targetWeekday = validateWeekday(schedule.weekday);
    }
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) {
        throw new SnapshotError("Invalid current time");
    }
    const local = getLocalParts(timezone, now);
    const startDayUtc = Date.UTC(local.year, local.month - 1, local.day);
    for (let dayOffset = 0; dayOffset <= 371; dayOffset += 1) {
        const dayDate = new Date(startDayUtc + dayOffset * DAY_MS);
        if (targetWeekday !== null && dayDate.getUTCDay() !== targetWeekday) {
            continue;
        }
        const instants = resolveLocalWallTime(
            timezone,
            dayDate.getUTCFullYear(),
            dayDate.getUTCMonth() + 1,
            dayDate.getUTCDate(),
            hour,
            minute,
        );
        // Only the earliest instant of a local date can ever be scheduled: on a DST
        // fall-back day the same wall time occurs twice, and the second occurrence must
        // not run again after the first one was already due.
        if (instants.length > 0 && instants[0].getTime() > nowMs) {
            return instants[0].toISOString();
        }
    }
    throw new SnapshotError("Unable to compute the next snapshot run time");
}

function parseTimestamp(iso: string): number {
    const value = Date.parse(iso);
    return Number.isFinite(value) ? value : 0;
}

/** Return the snapshot ids that the retention policy no longer keeps. */
export function selectSnapshotsForRetention(
    snapshots: SnapshotSummary[],
    policy: SnapshotRetentionPolicy,
    timezone: string,
    now: Date,
    protectedSnapshotIds: string[] = [],
): string[] {
    if (snapshots.length === 0) {
        return [];
    }
    const tz = validateTimezone(timezone);
    const keepLast = Math.max(0, Math.floor(Number.isFinite(policy.keepLast) ? policy.keepLast : 0));
    const keepDaily = Math.max(0, Math.floor(Number.isFinite(policy.keepDaily) ? policy.keepDaily : 0));
    const keepWeekly = Math.max(0, Math.floor(Number.isFinite(policy.keepWeekly) ? policy.keepWeekly : 0));
    const keepMonthly = Math.max(0, Math.floor(Number.isFinite(policy.keepMonthly) ? policy.keepMonthly : 0));
    const sorted = snapshots
        .map((snapshot) => ({ snapshot, createdMs: parseTimestamp(snapshot.createdAt) }))
        .sort(
            (a, b) =>
                b.createdMs - a.createdMs ||
                b.snapshot.createdAt.localeCompare(a.snapshot.createdAt) ||
                b.snapshot.snapshotId.localeCompare(a.snapshot.snapshotId),
        );
    const keep = new Set<string>(protectedSnapshotIds);
    // The newest snapshot overall is always kept.
    keep.add(sorted[0].snapshot.snapshotId);
    for (let index = 0; index < Math.min(keepLast, sorted.length); index += 1) {
        keep.add(sorted[index].snapshot.snapshotId);
    }
    const nowLocal = getLocalParts(tz, now);
    const nowDaySerial = Math.floor(Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day) / DAY_MS);
    const nowWeekStart = nowDaySerial - ((new Date(nowDaySerial * DAY_MS).getUTCDay() + 6) % 7);
    const nowMonthIndex = nowLocal.year * 12 + (nowLocal.month - 1);
    const seenDays = new Set<number>();
    const seenWeeks = new Set<number>();
    const seenMonths = new Set<number>();
    for (const entry of sorted) {
        if (entry.createdMs <= 0) {
            continue;
        }
        const local = getLocalParts(tz, new Date(entry.createdMs));
        const daySerial = Math.floor(Date.UTC(local.year, local.month - 1, local.day) / DAY_MS);
        if (keepDaily > 0 && daySerial <= nowDaySerial && daySerial > nowDaySerial - keepDaily) {
            if (!seenDays.has(daySerial)) {
                seenDays.add(daySerial);
                keep.add(entry.snapshot.snapshotId);
            }
        }
        if (keepWeekly > 0) {
            const weekStart = daySerial - ((new Date(daySerial * DAY_MS).getUTCDay() + 6) % 7);
            if (weekStart <= nowWeekStart && weekStart > nowWeekStart - keepWeekly * 7) {
                if (!seenWeeks.has(weekStart)) {
                    seenWeeks.add(weekStart);
                    keep.add(entry.snapshot.snapshotId);
                }
            }
        }
        if (keepMonthly > 0) {
            const monthIndex = local.year * 12 + (local.month - 1);
            if (monthIndex <= nowMonthIndex && monthIndex > nowMonthIndex - keepMonthly) {
                if (!seenMonths.has(monthIndex)) {
                    seenMonths.add(monthIndex);
                    keep.add(entry.snapshot.snapshotId);
                }
            }
        }
    }
    const deletions = sorted
        .filter((entry) => !keep.has(entry.snapshot.snapshotId))
        .map((entry) => entry.snapshot.snapshotId)
        .toReversed();
    return deletions.slice(0, MAX_RETENTION_DELETIONS);
}

function toSchedule(row: SnapshotScheduleRow): SnapshotSchedule {
    return {
        stackName: row.stack_name,
        target: row.target,
        frequency: row.frequency as SnapshotScheduleFrequency,
        atTime: row.at_time.trim(),
        weekday: row.weekday,
        timezone: row.timezone,
        enabled: row.enabled === 1,
        keepLast: row.keep_last,
        keepDaily: row.keep_daily,
        keepWeekly: row.keep_weekly,
        keepMonthly: row.keep_monthly,
        nextRunAt: row.next_run_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function toRunStatus(value: string): SnapshotRunStatus {
    if (value === "running" || value === "success" || value === "failed") {
        return value;
    }
    return "failed";
}

function toRunTrigger(value: string): SnapshotRunTrigger {
    return value === "schedule" ? "schedule" : "manual";
}

function toRun(row: SnapshotRunRow): SnapshotRun {
    return {
        id: row.id,
        scheduleId: row.schedule_id,
        stackName: row.stack_name,
        trigger: toRunTrigger(row.trigger),
        target: row.target,
        snapshotId: row.snapshot_id,
        status: toRunStatus(row.status),
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        durationMs: row.duration_ms,
        sizeBytes: row.size_bytes,
        warnings: row.warnings,
        error: row.error,
        retentionDeleted: row.retention_deleted,
        retentionError: row.retention_error,
    };
}

function emitSnapshotJob(runtime: Runtime, job: SnapshotJobEvent): void {
    for (const session of runtime.sessions.values()) {
        if (!session.userID) {
            continue;
        }
        const user = runtime.authz.findActiveUser(session.userID);
        if (!user) {
            continue;
        }
        let canView = false;
        try {
            canView = runtime.authz.canViewStack(user, session.endpoint, job.stackName);
        } catch {
            canView = false;
        }
        if (!canView) {
            continue;
        }
        try {
            session.emitAgent(SNAPSHOT_JOB_EVENT, { ok: true, job });
        } catch (error) {
            log.warn("snapshot", "Failed to emit snapshot job event: " + messageOf(error));
        }
    }
}

function parseRunLimit(value: unknown): number {
    if (value === undefined || value === null) {
        return DEFAULT_RUN_LIMIT;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new SnapshotError("limit must be a positive integer");
    }
    return Math.min(value, MAX_RUN_LIMIT);
}

export async function runStackSnapshot(
    runtime: Runtime,
    sink: TerminalSink,
    actor: SnapshotActor,
    input: { stackName: unknown; target?: unknown; trigger?: "manual" | "schedule" },
): Promise<{ snapshot: SnapshotSummary; run: SnapshotRun }> {
    const stackName = validateSnapshotStackName(input.stackName);
    const targetId = snapshotTargetId(normalizeSnapshotTarget(input.target));
    let trigger: SnapshotRunTrigger = "manual";
    if (input.trigger !== undefined) {
        if (input.trigger !== "manual" && input.trigger !== "schedule") {
            throw new SnapshotError("Invalid snapshot run trigger");
        }
        trigger = input.trigger;
    }
    try {
        await runtime.stackService.getStack(stackName);
    } catch (error) {
        throw new SnapshotError("Stack not found: " + messageOf(error));
    }
    const scheduleRow = trigger === "schedule" ? runtime.snapshotSchedules.get(stackName) : undefined;
    const startedAtMs = Date.now();
    const runRow = runtime.snapshotRuns.insert({
        scheduleId: scheduleRow ? scheduleRow.id : null,
        stackName,
        trigger,
        target: targetId,
        snapshotId: null,
        status: "running",
        startedAt: new Date(startedAtMs).toISOString(),
    });
    const runId = runRow.id;
    emitSnapshotJob(runtime, { stackName, runId, trigger, status: "running", phase: "starting" });
    try {
        const snapshot = await createStackSnapshot(runtime, sink, actor, {
            stackName,
            target: targetId,
            onProgress: (phase: string) => {
                if (phase === "starting") {
                    return;
                }
                emitSnapshotJob(runtime, { stackName, runId, trigger, status: "running", phase });
            },
        });
        const finishedAtMs = Date.now();
        const finishedAt = new Date(finishedAtMs).toISOString();
        const durationMs = Math.max(0, finishedAtMs - startedAtMs);
        const updatedRow = runtime.snapshotRuns.update(runId, {
            status: "success",
            snapshotId: snapshot.snapshotId,
            finishedAt,
            durationMs,
            sizeBytes: snapshot.sizeBytes,
            warnings: snapshot.warnings.length,
            error: null,
        }) ?? {
            ...runRow,
            status: "success",
            snapshot_id: snapshot.snapshotId,
            finished_at: finishedAt,
            duration_ms: durationMs,
            size_bytes: snapshot.sizeBytes,
            warnings: snapshot.warnings.length,
            error: null,
        };
        const run = toRun(updatedRow);
        emitSnapshotJob(runtime, {
            stackName,
            runId,
            trigger,
            status: "success",
            phase: "done",
            snapshotId: snapshot.snapshotId,
        });
        return { snapshot, run };
    } catch (error) {
        const finishedAtMs = Date.now();
        const message = messageOf(error);
        const finishedAt = new Date(finishedAtMs).toISOString();
        const durationMs = Math.max(0, finishedAtMs - startedAtMs);
        let failedRow: SnapshotRunRow = {
            ...runRow,
            status: "failed",
            finished_at: finishedAt,
            duration_ms: durationMs,
            error: message,
        };
        try {
            const updated = runtime.snapshotRuns.update(runId, {
                status: "failed",
                finishedAt,
                durationMs,
                error: message,
            });
            if (updated) {
                failedRow = updated;
            }
        } catch (updateError) {
            log.error("snapshot", "Failed to record snapshot run failure: " + messageOf(updateError));
        }
        try {
            emitSnapshotJob(runtime, { stackName, runId, trigger, status: "failed", phase: "failed", message });
        } catch {
            // Event delivery must not hide the original failure.
        }
        try {
            if (runtime.alertEvents) {
                await notifyBackupFailed(runtime, toRun(failedRow));
            }
        } catch (alertError) {
            // Alert delivery must never mask the snapshot error.
            log.warn("snapshot", "Failed to send backup failure alert: " + messageOf(alertError));
        }
        throw error;
    }
}

export async function listSnapshotRuns(runtime: Runtime, input: { stackName: unknown; limit?: unknown }): Promise<SnapshotRun[]> {
    const stackName = validateSnapshotStackName(input.stackName);
    const limit = parseRunLimit(input.limit);
    return runtime.snapshotRuns.listByStack(stackName, limit).map(toRun);
}

export async function getSnapshotSchedule(runtime: Runtime, input: { stackName: unknown }): Promise<SnapshotSchedule | null> {
    const stackName = validateSnapshotStackName(input.stackName);
    const row = runtime.snapshotSchedules.get(stackName);
    return row ? toSchedule(row) : null;
}

export async function upsertSnapshotSchedule(
    runtime: Runtime,
    input: { stackName: unknown; schedule: unknown },
): Promise<SnapshotSchedule> {
    const stackName = validateSnapshotStackName(input.stackName);
    const fields = validateScheduleInput(input.schedule);
    validateTargetPeer(runtime, fields.target);
    try {
        await runtime.stackService.getStack(stackName);
    } catch (error) {
        throw new SnapshotError("Stack not found: " + messageOf(error));
    }
    const now = new Date();
    const nowIso = now.toISOString();
    const existing = runtime.snapshotSchedules.get(stackName);
    const nextRunAt = computeNextRunAt(
        {
            frequency: fields.frequency,
            atTime: fields.atTime,
            weekday: fields.weekday,
            timezone: fields.timezone,
        },
        now,
    );
    const row = runtime.snapshotSchedules.upsert({
        stackName,
        target: fields.target,
        frequency: fields.frequency,
        atTime: fields.atTime,
        weekday: fields.weekday,
        timezone: fields.timezone,
        enabled: fields.enabled,
        keepLast: fields.keepLast,
        keepDaily: fields.keepDaily,
        keepWeekly: fields.keepWeekly,
        keepMonthly: fields.keepMonthly,
        nextRunAt,
        createdAt: existing ? existing.created_at : nowIso,
        updatedAt: nowIso,
    });
    return toSchedule(row);
}

export async function deleteSnapshotSchedule(runtime: Runtime, input: { stackName: unknown }): Promise<void> {
    const stackName = validateSnapshotStackName(input.stackName);
    runtime.snapshotSchedules.deleteByStack(stackName);
    runtime.snapshotRuns.detachSchedule(stackName);
}

export async function listSnapshotStatuses(runtime: Runtime): Promise<Record<string, SnapshotStackStatus>> {
    const names = new Set<string>(runtime.snapshotRuns.listStackNames());
    for (const row of runtime.snapshotSchedules.list()) {
        names.add(row.stack_name);
    }
    const statuses: Record<string, SnapshotStackStatus> = {};
    for (const stackName of Array.from(names).sort()) {
        const latest = runtime.snapshotRuns.latestByStack(stackName);
        const latestSuccess = runtime.snapshotRuns.latestSuccessByStack(stackName);
        statuses[stackName] = {
            lastRun: latest ? toRun(latest) : null,
            lastSuccess: latestSuccess ? toRun(latestSuccess) : null,
        };
    }
    return statuses;
}

export function clearStackBackupState(runtime: Runtime, stackName: string): void {
    runtime.snapshotSchedules.deleteByStack(stackName);
    runtime.snapshotRuns.deleteByStack(stackName);
}

export async function applySnapshotRetention(
    runtime: Runtime,
    schedule: SnapshotSchedule,
    runId: number,
): Promise<{ deleted: number; error: string | null }> {
    const runRow = runtime.snapshotRuns.getById(runId);
    const trigger: SnapshotRunTrigger = runRow ? toRunTrigger(runRow.trigger) : "schedule";
    let deleted = 0;
    let error: string | null = null;
    try {
        const snapshots = await listStackSnapshots(runtime, { stackName: schedule.stackName, target: schedule.target });
        const protectedIds = runRow?.snapshot_id ? [runRow.snapshot_id] : [];
        const selected = selectSnapshotsForRetention(
            snapshots,
            {
                keepLast: schedule.keepLast,
                keepDaily: schedule.keepDaily,
                keepWeekly: schedule.keepWeekly,
                keepMonthly: schedule.keepMonthly,
            },
            schedule.timezone,
            new Date(),
            protectedIds,
        );
        for (const snapshotId of selected) {
            try {
                await deleteStackSnapshot(runtime, {
                    stackName: schedule.stackName,
                    snapshotId,
                    target: schedule.target,
                });
                deleted += 1;
            } catch (deleteError) {
                error = "Failed to delete snapshot " + snapshotId + ": " + messageOf(deleteError);
                break;
            }
        }
    } catch (listError) {
        error = "Failed to list snapshots: " + messageOf(listError);
    }
    try {
        runtime.snapshotRuns.update(runId, { retentionDeleted: deleted, retentionError: error });
    } catch (updateError) {
        log.error("snapshot", "Failed to record snapshot retention result: " + messageOf(updateError));
    }
    const message = error ? "Retention failed: " + error : "Deleted " + deleted + " old snapshot" + (deleted === 1 ? "" : "s");
    try {
        emitSnapshotJob(runtime, {
            stackName: schedule.stackName,
            runId,
            trigger,
            status: "success",
            phase: "retention",
            message,
        });
    } catch (eventError) {
        log.warn("snapshot", "Failed to emit snapshot retention event: " + messageOf(eventError));
    }
    return { deleted, error };
}
