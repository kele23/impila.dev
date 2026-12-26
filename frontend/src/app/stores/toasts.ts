import { reactive } from "vue";
import { translate, translateMessage } from "../lib/i18n";
import type { BaseRes } from "../lib/types";

export type ToastKind = "success" | "error" | "info" | "warning";

export interface ToastItem {
    id: number;
    kind: ToastKind;
    message: string;
}

const DEFAULT_TIMEOUTS: Record<ToastKind, number> = {
    success: 3800,
    info: 4200,
    warning: 5200,
    error: 6200,
};

export const toasts = reactive<ToastItem[]>([]);

const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextId = 1;

function removeToast(id: number): void {
    const index = toasts.findIndex((item) => item.id === id);
    if (index !== -1) {
        toasts.splice(index, 1);
    }
}

/** Push a toast whose message is already display-ready text. */
export function notify(kind: ToastKind, message: string, timeout = DEFAULT_TIMEOUTS[kind]): number {
    const id = nextId;
    nextId += 1;
    toasts.push({
        id,
        kind,
        message,
    });
    if (timeout > 0) {
        const timer = setTimeout(() => {
            timers.delete(id);
            removeToast(id);
        }, timeout);
        timers.set(id, timer);
    }
    return id;
}

export function dismissToast(id: number): void {
    const timer = timers.get(id);
    if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(id);
    }
    removeToast(id);
}

export function clearToasts(): void {
    for (const timer of timers.values()) {
        clearTimeout(timer);
    }
    timers.clear();
    toasts.splice(0, toasts.length);
}

export function toastSuccess(message: string, timeout?: number): number {
    return notify("success", message, timeout);
}

export function toastError(message: string, timeout?: number): number {
    return notify("error", message, timeout);
}

export function toastInfo(message: string, timeout?: number): number {
    return notify("info", message, timeout);
}

export function toastWarning(message: string, timeout?: number): number {
    return notify("warning", message, timeout);
}

/**
 * Show a success/error toast for a backend ack (honoring `msgi18n`) and return it.
 * Errors without a message fall back to a generic translated error.
 */
export function notifyAck<T extends BaseRes | undefined>(res: T): T {
    if (!res) {
        return res;
    }
    const hasMessage = typeof res.msg === "string" && res.msg.length > 0;
    if (res.ok) {
        if (hasMessage) {
            notify("success", translateMessage(res.msg, res.msgi18n === true));
        }
    } else if (hasMessage) {
        notify("error", translateMessage(res.msg, res.msgi18n === true));
    } else {
        notify("error", translate("appShell.actionFailed"));
    }
    return res;
}
