import { CREATED_FILE, CREATED_STACK, EXITED, RUNNING } from "../../../../common/util-common";
import { formatBytes } from "../../util-hoststats";

export { formatBytes };

export type StatusTone = "ok" | "warn" | "err" | "neutral";

/** Legacy completeStackList key: local `name_`, remote `name_endpoint`. */
export function stackKey(name: string, endpoint = ""): string {
    return name + "_" + endpoint;
}

/** Visual tone for a stack status code (common/util-common status constants). */
export function statusTone(status: number): StatusTone {
    switch (status) {
        case RUNNING:
            return "ok";
        case CREATED_STACK:
        case CREATED_FILE:
            return "warn";
        case EXITED:
            return "neutral";
        default:
            return "neutral";
    }
}

/** Compact machine duration ("6d 4h", "2m 14s", "12s"). */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) {
        return "0s";
    }
    const totalSeconds = Math.floor(ms / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) {
        return days + "d " + hours + "h";
    }
    if (hours > 0) {
        return hours + "h " + minutes + "m";
    }
    if (minutes > 0) {
        return minutes + "m " + seconds + "s";
    }
    return seconds + "s";
}

/** Locale-aware short date/time for a millisecond timestamp (or date string). */
export function formatDateTime(value: number | string | Date, locale?: string): string {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        return "";
    }
    return new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
    }).format(date);
}

/** First character for avatars, uppercase; falls back when the name is empty. */
export function initialOf(name: string | null | undefined, fallback = "?"): string {
    if (typeof name === "string" && name.length > 0) {
        return name.charAt(0).toUpperCase();
    }
    return fallback;
}
