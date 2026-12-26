import { computed, reactive } from "vue";
import { compareVersions } from "compare-versions";
import { onEvent } from "../lib/socket";
import type { InfoPush } from "../lib/types";

export const appInfo = reactive<{
    version: string | null;
    latestVersion: string | null;
    isContainer: boolean;
    primaryHostname: string | null;
    dockerMode: "rootless" | "rootful" | "unavailable" | "unknown" | null;
}>({
    version: null,
    latestVersion: null,
    isContainer: false,
    primaryHostname: null,
    dockerMode: null,
});

// Compiled to a static string by vite.config.ts (`define`).
// eslint-disable-next-line no-undef
export const frontendVersion = typeof FRONTEND_VERSION !== "undefined" ? FRONTEND_VERSION : "";

export const hasNewVersion = computed<boolean>(() => {
    if (!appInfo.latestVersion || !appInfo.version) {
        return false;
    }
    try {
        return compareVersions(appInfo.latestVersion, appInfo.version) >= 1;
    } catch {
        return false;
    }
});

export const versionMatched = computed<boolean>(() => {
    if (!appInfo.version || !frontendVersion) {
        return true;
    }
    return appInfo.version === frontendVersion;
});

let initialized = false;

function applyInfo(info: InfoPush): void {
    const previousVersion = appInfo.version;
    appInfo.version = info.version ?? null;
    appInfo.latestVersion = info.latestVersion ?? null;
    appInfo.isContainer = info.isContainer === true;
    appInfo.primaryHostname = info.primaryHostname ?? null;
    appInfo.dockerMode = info.dockerMode ?? null;
    if (previousVersion && appInfo.version && previousVersion !== appInfo.version) {
        // The backend was upgraded while this SPA was open: reload, as the legacy mixin did.
        location.reload();
    }
}

/** Register the top-level info/refresh pushes. Idempotent. */
export function initAppInfo(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    onEvent("info", (raw) => {
        if (raw && typeof raw === "object") {
            applyInfo(raw as InfoPush);
        }
    });
    onEvent("refresh", () => {
        location.reload();
    });
}
