import { reactive } from "vue";

export interface ConfirmOptions {
    title?: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
}

export const confirmState = reactive<{
    open: boolean;
    title: string;
    message: string;
    confirmLabel: string;
    cancelLabel: string;
    danger: boolean;
}>({
    open: false,
    title: "",
    message: "",
    confirmLabel: "",
    cancelLabel: "",
    danger: false,
});

let pendingResolve: ((value: boolean) => void) | null = null;

/** Open the global confirm dialog and resolve with the user choice. */
export function confirm(options: ConfirmOptions): Promise<boolean> {
    if (pendingResolve) {
        const previous = pendingResolve;
        pendingResolve = null;
        previous(false);
    }
    return new Promise<boolean>((resolve) => {
        pendingResolve = resolve;
        confirmState.open = true;
        confirmState.title = options.title ?? "";
        confirmState.message = options.message;
        confirmState.confirmLabel = options.confirmLabel ?? "";
        confirmState.cancelLabel = options.cancelLabel ?? "";
        confirmState.danger = options.danger ?? false;
    });
}

/** Resolve the currently open confirm dialog (called by the host). */
export function resolveConfirm(value: boolean): void {
    const resolve = pendingResolve;
    pendingResolve = null;
    confirmState.open = false;
    if (resolve) {
        resolve(value);
    }
}
