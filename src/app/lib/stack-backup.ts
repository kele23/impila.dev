import { agentAck } from "./socket";
import type { BaseRes, SelectOption } from "./types";

/** Browser RPC events served by the node that owns the stack (mirrors server/services/snapshot-types.ts). */
const SNAPSHOT_EVENTS = {
    targets: "snapshotTargets",
    create: "createStackSnapshot",
    list: "listStackSnapshots",
    restore: "restoreStackSnapshot",
    delete: "deleteStackSnapshot",
    getSchedule: "getSnapshotSchedule",
    setSchedule: "setSnapshotSchedule",
    deleteSchedule: "deleteSnapshotSchedule",
    runs: "listSnapshotRuns",
    status: "listSnapshotStatus",
} as const;

/** Server push emitted while a snapshot job progresses or finishes. */
export const SNAPSHOT_JOB_EVENT = "snapshotJob";

/** Listing targets/snapshots and deleting one are quick reads/writes; keep a two-minute ceiling. */
export const BACKUP_LIST_TIMEOUT_MS = 2 * 60 * 1000;
export const BACKUP_DELETE_TIMEOUT_MS = 2 * 60 * 1000;
/** Creating and restoring stream the stack directory and named volumes, so allow 30 minutes. */
export const BACKUP_CREATE_TIMEOUT_MS = 30 * 60 * 1000;
export const BACKUP_RESTORE_TIMEOUT_MS = 30 * 60 * 1000;

/** A backup store location: the local node or a paired node. */
export interface SnapshotTargetInfo {
    /** "local" or the paired node id. */
    id: string;
    kind: "local" | "peer";
    label: string;
    online: boolean;
    /** Backup store directory on the target node, when known. */
    location?: string;
}

/** Summary of one snapshot in a backup store. */
export interface SnapshotSummary {
    snapshotId: string;
    stackName: string;
    createdAt: string;
    sizeBytes: number;
    nodeId: string;
    impilaVersion: string;
    consistency: "stopped";
    warnings: string[];
    volumes: string[];
}

export type BackupTarget = SnapshotTargetInfo;
export type BackupSnapshot = SnapshotSummary;

export interface BackupTargetsRes extends BaseRes {
    targets?: SnapshotTargetInfo[];
}

export interface CreateStackSnapshotRes extends BaseRes {
    snapshot?: SnapshotSummary;
}

/** Insert one snapshot into a list, replacing an entry with the same id. */
export function upsertSnapshotSummary(snapshots: SnapshotSummary[], snapshot: SnapshotSummary): SnapshotSummary[] {
    return [snapshot, ...snapshots.filter((item) => item.snapshotId !== snapshot.snapshotId)];
}

export interface ListStackSnapshotsRes extends BaseRes {
    snapshots?: SnapshotSummary[];
}

export interface RestoreStackSnapshotRes extends BaseRes {
    stackName?: string;
}

export interface DeleteStackSnapshotRes extends BaseRes {}

export type SnapshotScheduleFrequency = "daily" | "weekly";
export type SnapshotRunTrigger = "manual" | "schedule";
export type SnapshotRunStatus = "running" | "success" | "failed";

/** Automatic backup schedule for one stack (mirrors server/services/snapshot-types.ts). */
export interface SnapshotSchedule {
    stackName: string;
    /** "local" or a paired node id. */
    target: string;
    frequency: SnapshotScheduleFrequency;
    /** Local time in HH:MM. */
    atTime: string;
    /** 0 = Sunday .. 6 = Saturday; null for daily schedules. */
    weekday: number | null;
    timezone: string;
    enabled: boolean;
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
    nextRunAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface SnapshotScheduleInput {
    target?: string;
    frequency: SnapshotScheduleFrequency;
    atTime: string;
    weekday?: number | null;
    timezone: string;
    enabled?: boolean;
    keepLast?: number;
    keepDaily?: number;
    keepWeekly?: number;
    keepMonthly?: number;
}

/** One recorded snapshot job (manual or scheduled). */
export interface SnapshotRun {
    id: number;
    scheduleId: number | null;
    stackName: string;
    trigger: SnapshotRunTrigger;
    target: string;
    snapshotId: string | null;
    status: SnapshotRunStatus;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    sizeBytes: number | null;
    warnings: number;
    error: string | null;
    retentionDeleted: number;
    retentionError: string | null;
}

export interface SnapshotStackStatus {
    lastRun: SnapshotRun | null;
    lastSuccess: SnapshotRun | null;
}

export interface SnapshotJobEvent {
    stackName: string;
    runId: number | null;
    trigger: SnapshotRunTrigger;
    status: SnapshotRunStatus;
    phase: string;
    message?: string;
    snapshotId?: string;
    processedBytes?: number;
    totalBytes?: number;
}

export interface GetSnapshotScheduleRes extends BaseRes {
    schedule?: SnapshotSchedule | null;
}

export interface SetSnapshotScheduleRes extends BaseRes {
    schedule?: SnapshotSchedule;
}

export interface DeleteSnapshotScheduleRes extends BaseRes {}

export interface ListSnapshotRunsRes extends BaseRes {
    runs?: SnapshotRun[];
}

export interface ListSnapshotStatusRes extends BaseRes {
    statuses?: Record<string, SnapshotStackStatus>;
}

export interface SnapshotJobPayload {
    ok?: boolean;
    job?: SnapshotJobEvent;
    /** Stamped by the server session so multi-node browsers know which node emitted the push. */
    endpoint?: string;
}

/** Same character set as SNAPSHOT_RESTORE_NAME_RE in the backend contract. */
export const RESTORE_STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function failure<T extends BaseRes>(key: string): T {
    return { ok: false, msg: key, msgi18n: true } as T;
}

/** Backend errors normally use `msg`; tolerate `message` as well and never reject. */
function normalizeFailure<T extends BaseRes>(raw: T | null | undefined): T {
    if (!raw || typeof raw !== "object") {
        return failure<T>("stacks.backup.errors.failed");
    }
    if (raw.ok === true) {
        return raw;
    }
    const record = raw as T & { message?: unknown };
    const hasMsg = typeof record.msg === "string" && record.msg.trim().length > 0;
    const hasMessage = typeof record.message === "string" && record.message.trim().length > 0;
    if (!hasMsg && !hasMessage) {
        return failure<T>("stacks.backup.errors.failed");
    }
    const msg = hasMsg ? (record.msg as string) : (record.message as string);
    return {
        ...record,
        ok: false,
        msg,
        // `msg` from the backend already carries its own i18n flag; a plain `message` is display text.
        msgi18n: hasMsg ? record.msgi18n : false,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave a multi-minute backup spinning forever. */
export function withBackupTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs = BACKUP_CREATE_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(failure<T>("stacks.backup.errors.timeout"));
        }, timeoutMs);

        request.then(
            (raw) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(normalizeFailure<T>(raw));
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(failure<T>("stacks.backup.errors.generic"));
            },
        );
    });
}

function targetArgs(target?: string): string[] {
    const value = typeof target === "string" ? target.trim() : "";
    return value.length > 0 ? [value] : [];
}

/** Snapshot stores available to this node: the local store plus paired nodes. */
export function listBackupTargets(endpoint: string, stackName: string): Promise<BackupTargetsRes> {
    return withBackupTimeout(agentAck<BackupTargetsRes>(endpoint, SNAPSHOT_EVENTS.targets, stackName), BACKUP_LIST_TIMEOUT_MS).then(
        (res) => {
            if (!res.ok) {
                return res;
            }
            return { ...res, ok: true, targets: Array.isArray(res.targets) ? res.targets : [] };
        },
    );
}

/** Create a snapshot of the stack on the given store target ("local" or a peer node id). */
export function createStackSnapshot(endpoint: string, stackName: string, target?: string): Promise<CreateStackSnapshotRes> {
    return withBackupTimeout(
        agentAck<CreateStackSnapshotRes>(endpoint, SNAPSHOT_EVENTS.create, stackName, ...targetArgs(target)),
        BACKUP_CREATE_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** List snapshots stored for a stack on the given store target. */
export function listStackSnapshots(endpoint: string, stackName: string, target?: string): Promise<ListStackSnapshotsRes> {
    return withBackupTimeout(
        agentAck<ListStackSnapshotsRes>(endpoint, SNAPSHOT_EVENTS.list, stackName, ...targetArgs(target)),
        BACKUP_LIST_TIMEOUT_MS,
    ).then((res) => {
        if (!res.ok) {
            return res;
        }
        return { ...res, ok: true, snapshots: Array.isArray(res.snapshots) ? res.snapshots : [] };
    });
}

/** Restore one snapshot as a new stack; the original stack is never overwritten. */
export function restoreStackSnapshot(
    endpoint: string,
    stackName: string,
    snapshotId: string,
    targetStackName: string,
    target?: string,
    start = false,
): Promise<RestoreStackSnapshotRes> {
    const targetValue = typeof target === "string" && target.trim().length > 0 ? target.trim() : "local";
    return withBackupTimeout(
        agentAck<RestoreStackSnapshotRes>(
            endpoint,
            SNAPSHOT_EVENTS.restore,
            stackName,
            snapshotId,
            targetStackName,
            targetValue,
            start === true,
        ),
        BACKUP_RESTORE_TIMEOUT_MS,
    ).then((res) => {
        if (!res.ok) {
            return res;
        }
        const restored = typeof res.stackName === "string" && res.stackName.length > 0 ? res.stackName : targetStackName;
        return { ...res, ok: true, stackName: restored };
    });
}

/** Delete one snapshot from the given store target; the source stack is untouched. */
export function deleteStackSnapshot(
    endpoint: string,
    stackName: string,
    snapshotId: string,
    target?: string,
): Promise<DeleteStackSnapshotRes> {
    return withBackupTimeout(
        agentAck<DeleteStackSnapshotRes>(endpoint, SNAPSHOT_EVENTS.delete, stackName, snapshotId, ...targetArgs(target)),
        BACKUP_DELETE_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** Read the automatic backup schedule of a stack (null when none is configured). */
export function getSnapshotSchedule(endpoint: string, stackName: string): Promise<GetSnapshotScheduleRes> {
    return withBackupTimeout(
        agentAck<GetSnapshotScheduleRes>(endpoint, SNAPSHOT_EVENTS.getSchedule, stackName),
        BACKUP_LIST_TIMEOUT_MS,
    ).then((res) => {
        if (!res.ok) {
            return res;
        }
        return { ...res, ok: true, schedule: res.schedule ?? null };
    });
}

/** Create or replace the automatic backup schedule of a stack. */
export function setSnapshotSchedule(endpoint: string, stackName: string, input: SnapshotScheduleInput): Promise<SetSnapshotScheduleRes> {
    return withBackupTimeout(
        agentAck<SetSnapshotScheduleRes>(endpoint, SNAPSHOT_EVENTS.setSchedule, stackName, input),
        BACKUP_LIST_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** Delete the automatic backup schedule of a stack; existing snapshots are kept. */
export function deleteSnapshotSchedule(endpoint: string, stackName: string): Promise<DeleteSnapshotScheduleRes> {
    return withBackupTimeout(
        agentAck<DeleteSnapshotScheduleRes>(endpoint, SNAPSHOT_EVENTS.deleteSchedule, stackName),
        BACKUP_DELETE_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** Recent snapshot runs of a stack, newest first (server defaults to 20 and caps at 100). */
export function listSnapshotRuns(endpoint: string, stackName: string, limit?: number): Promise<ListSnapshotRunsRes> {
    const args: unknown[] = [stackName];
    if (typeof limit === "number" && Number.isFinite(limit)) {
        args.push(Math.max(1, Math.min(100, Math.floor(limit))));
    }
    return withBackupTimeout(agentAck<ListSnapshotRunsRes>(endpoint, SNAPSHOT_EVENTS.runs, ...args), BACKUP_LIST_TIMEOUT_MS).then((res) => {
        if (!res.ok) {
            return res;
        }
        return { ...res, ok: true, runs: Array.isArray(res.runs) ? res.runs : [] };
    });
}

/** Last run and last successful run per stack on a node. */
export function listSnapshotStatus(endpoint: string): Promise<ListSnapshotStatusRes> {
    return withBackupTimeout(agentAck<ListSnapshotStatusRes>(endpoint, SNAPSHOT_EVENTS.status), BACKUP_LIST_TIMEOUT_MS).then((res) => {
        if (!res.ok) {
            return res;
        }
        return {
            ...res,
            ok: true,
            statuses: res.statuses && typeof res.statuses === "object" ? res.statuses : {},
        };
    });
}

/** Target choices: online stores are selectable, offline peers stay visible but disabled. */
export function backupTargetOptions(targets: SnapshotTargetInfo[], localLabel: string, offlineLabel: string): SelectOption[] {
    return targets.map((target) => {
        const baseLabel = target.kind === "local" ? localLabel : target.label || target.id;
        return {
            value: target.id,
            label: target.online ? baseLabel : `${baseLabel} (${offlineLabel})`,
            disabled: !target.online,
        };
    });
}

/** Preselect the local store when it is online, otherwise the first online peer. */
export function defaultBackupTarget(targets: SnapshotTargetInfo[]): string | null {
    const local = targets.find((target) => target.kind === "local" && target.online);
    if (local) {
        return local.id || "local";
    }
    const online = targets.find((target) => target.online);
    if (online) {
        return online.id;
    }
    const localAny = targets.find((target) => target.kind === "local");
    return localAny ? localAny.id || "local" : null;
}

/** Suggested name for a restored copy: `<stack>-restore`, sanitized to the strict create set. */
export function defaultRestoreStackName(stackName: string): string {
    const base = stackName
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-")
        .replace(/^[^a-z0-9]+/, "")
        .slice(0, 56)
        .replace(/[-_]+$/, "");
    if (!base) {
        return "restore";
    }
    return `${base}-restore`.slice(0, 64);
}

/** Validate a restore destination name against SNAPSHOT_RESTORE_NAME_RE. */
export function isValidRestoreStackName(name: string): boolean {
    return RESTORE_STACK_NAME_RE.test(name);
}

/** Default retention policy for a new schedule. */
export const DEFAULT_SCHEDULE_RETENTION = {
    keepLast: 7,
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
} as const;

/** Local time of day in 24-hour HH:MM form (same rule as the backend schedule input). */
export const SCHEDULE_AT_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface BackupTimezoneEntry {
    tzCode: string;
    label?: string;
}

/** Browser time zone when available, otherwise UTC. */
export function defaultBackupTimezone(): string {
    try {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (typeof zone === "string" && zone.trim().length > 0) {
            return zone;
        }
    } catch {
        // Fall through to UTC when Intl is unavailable.
    }
    return "UTC";
}

/** True when Intl accepts the IANA time zone name. */
export function isValidBackupTimezone(timezone: string): boolean {
    if (!timezone || typeof timezone !== "string") {
        return false;
    }
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
        return true;
    } catch {
        return false;
    }
}

/** Initial form values when the stack has no schedule yet. */
export function defaultSnapshotScheduleInput(target: string, timezone = defaultBackupTimezone()): SnapshotScheduleInput {
    return {
        target: target || "local",
        frequency: "daily",
        atTime: "02:00",
        weekday: null,
        timezone,
        enabled: true,
        keepLast: DEFAULT_SCHEDULE_RETENTION.keepLast,
        keepDaily: DEFAULT_SCHEDULE_RETENTION.keepDaily,
        keepWeekly: DEFAULT_SCHEDULE_RETENTION.keepWeekly,
        keepMonthly: DEFAULT_SCHEDULE_RETENTION.keepMonthly,
    };
}

/** Editable form values derived from a stored schedule. */
export function scheduleToInput(schedule: SnapshotSchedule): SnapshotScheduleInput {
    return {
        target: schedule.target || "local",
        frequency: schedule.frequency === "weekly" ? "weekly" : "daily",
        atTime: schedule.atTime,
        weekday: schedule.frequency === "weekly" ? (schedule.weekday ?? 0) : null,
        timezone: schedule.timezone || defaultBackupTimezone(),
        enabled: schedule.enabled,
        keepLast: schedule.keepLast,
        keepDaily: schedule.keepDaily,
        keepWeekly: schedule.keepWeekly,
        keepMonthly: schedule.keepMonthly,
    };
}

/** Target choices for schedules: known peers stay selectable even when offline. */
export function backupScheduleTargetOptions(
    targets: SnapshotTargetInfo[],
    localLabel: string,
    offlineLabel: string,
    current?: string,
): SelectOption[] {
    const options: SelectOption[] = targets.map((target) => {
        const value = target.id || "local";
        const baseLabel = target.kind === "local" ? localLabel : target.label || value;
        return {
            value,
            label: target.online ? baseLabel : `${baseLabel} (${offlineLabel})`,
        };
    });
    if (!options.some((option) => option.value === "local")) {
        options.unshift({ value: "local", label: localLabel });
    }
    if (current && !options.some((option) => option.value === current)) {
        options.push({ value: current, label: current });
    }
    return options;
}

/** Time zone select options, always including UTC and the current value. */
export function backupTimezoneOptions(entries: readonly BackupTimezoneEntry[], current?: string): SelectOption[] {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    const add = (value: string, label: string): void => {
        if (!value || seen.has(value)) {
            return;
        }
        seen.add(value);
        options.push({ value, label });
    };
    add("UTC", "UTC");
    if (current) {
        add(current, current);
    }
    for (const entry of entries) {
        const code = typeof entry.tzCode === "string" ? entry.tzCode.trim() : "";
        if (!code) {
            continue;
        }
        add(code, entry.label?.trim() || code);
    }
    return options;
}

export interface ScheduleDraft {
    target: string;
    frequency: SnapshotScheduleFrequency;
    atTime: string;
    weekday: number | null;
    timezone: string;
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
}

/** Client-side schedule validation; returns an i18n key or null when valid. */
export function validateScheduleDraft(draft: ScheduleDraft): string | null {
    if (!draft.target || !draft.target.trim()) {
        return "stacks.backup.schedule.errors.target";
    }
    if (draft.frequency !== "daily" && draft.frequency !== "weekly") {
        return "stacks.backup.schedule.errors.frequency";
    }
    if (!SCHEDULE_AT_TIME_RE.test(draft.atTime)) {
        return "stacks.backup.schedule.errors.time";
    }
    if (
        draft.frequency === "weekly" &&
        !(typeof draft.weekday === "number" && Number.isInteger(draft.weekday) && draft.weekday >= 0 && draft.weekday <= 6)
    ) {
        return "stacks.backup.schedule.errors.weekday";
    }
    if (!draft.timezone || !isValidBackupTimezone(draft.timezone)) {
        return "stacks.backup.schedule.errors.timezone";
    }
    const bounds: Array<[number, number]> = [
        [draft.keepLast, 100],
        [draft.keepDaily, 366],
        [draft.keepWeekly, 104],
        [draft.keepMonthly, 120],
    ];
    for (const [value, max] of bounds) {
        if (!Number.isInteger(value) || value < 0 || value > max) {
            return "stacks.backup.schedule.errors.retention";
        }
    }
    return null;
}

export type BackupStatusState = "none" | "running" | "success" | "failed";

export interface BackupStatusView {
    state: BackupStatusState;
    tone: "ok" | "warn" | "err" | "neutral" | "accent";
    lastRun: SnapshotRun | null;
    lastSuccess: SnapshotRun | null;
    /** True when the latest run failed even though an older successful run exists. */
    stale: boolean;
}

/** Derive the badge tone/state for a stack from its last run and last success. */
export function deriveBackupStatus(status: SnapshotStackStatus | null | undefined): BackupStatusView {
    const lastRun = status?.lastRun ?? null;
    const lastSuccess = status?.lastSuccess ?? null;
    if (!lastRun) {
        return { state: "none", tone: "neutral", lastRun: null, lastSuccess, stale: false };
    }
    if (lastRun.status === "running") {
        return { state: "running", tone: "accent", lastRun, lastSuccess, stale: false };
    }
    if (lastRun.status === "failed") {
        return { state: "failed", tone: "err", lastRun, lastSuccess, stale: true };
    }
    return { state: "success", tone: "ok", lastRun, lastSuccess: lastSuccess ?? lastRun, stale: false };
}

/** True when a snapshotJob push belongs to the given stack on the endpoint that emitted it. */
export function isSnapshotJobForStack(payload: SnapshotJobPayload | null | undefined, stackName: string, endpoint = ""): boolean {
    if (!payload || payload.ok === false || !payload.job) {
        return false;
    }
    if (payload.job.stackName !== stackName) {
        return false;
    }
    return (payload.endpoint ?? "") === endpoint;
}
