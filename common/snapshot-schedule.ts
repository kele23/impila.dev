/**
 * Shared contract, limits and validation for stack snapshot schedules.
 * Kept free of runtime imports so the server scheduler and the browser form
 * enforce the same rules; only Intl is used for IANA timezone checks.
 */

export type SnapshotScheduleFrequency = "daily" | "weekly";

/** Local wall-clock time in 24-hour HH:MM form. */
export const SNAPSHOT_AT_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS = {
    keepLast: 7,
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
} as const;

export const SNAPSHOT_SCHEDULE_RETENTION_MAX = {
    keepLast: 100,
    keepDaily: 366,
    keepWeekly: 104,
    keepMonthly: 120,
} as const;

export type SnapshotScheduleRetentionKey = keyof typeof SNAPSHOT_SCHEDULE_RETENTION_MAX;

export const SNAPSHOT_SCHEDULE_MAX_TIMEZONE_LENGTH = 100;

/** Automatic backup schedule for one stack. */
export interface SnapshotSchedule {
    stackName: string;
    /** "local" or a paired node id. */
    target: string;
    frequency: SnapshotScheduleFrequency;
    /** Local wall-clock time in the schedule timezone, "HH:MM". */
    atTime: string;
    /** 0 = Sunday .. 6 = Saturday for weekly schedules; null for daily schedules. */
    weekday: number | null;
    /** IANA timezone identifier. */
    timezone: string;
    enabled: boolean;
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
    /** ISO UTC instant of the next scheduled run, or null when unknown. */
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

export function isValidSnapshotScheduleFrequency(value: unknown): value is SnapshotScheduleFrequency {
    return value === "daily" || value === "weekly";
}

export function isValidSnapshotAtTime(value: unknown): value is string {
    // The regexp alone accepts a trailing newline because of the "$" anchor.
    return typeof value === "string" && value.length === 5 && SNAPSHOT_AT_TIME_RE.test(value);
}

export function isValidSnapshotWeekday(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6;
}

/**
 * True for trimmed IANA timezone names accepted by both sides. Offset-style
 * strings are deliberately rejected: schedules must stay local-time based.
 */
export function isValidSnapshotTimezone(value: unknown): value is string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > SNAPSHOT_SCHEDULE_MAX_TIMEZONE_LENGTH ||
        value.trim() !== value ||
        value.startsWith("+") ||
        value.startsWith("-")
    ) {
        return false;
    }
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
        return true;
    } catch {
        return false;
    }
}

export function isValidSnapshotRetention(key: SnapshotScheduleRetentionKey, value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= SNAPSHOT_SCHEDULE_RETENTION_MAX[key];
}
