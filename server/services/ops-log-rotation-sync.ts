import { log } from "../log";
import type { Runtime } from "../runtime";
import {
    detectMainComposeFile,
    hasComposeFileEnvOverride,
    removeStackLogRotationOverride,
    writeStackLogRotationOverride,
} from "./log-rotation-override";
import type { OpsLogRotationConfig } from "./ops-types";

export interface LogRotationSyncStackResult {
    stackName: string;
    action: "written" | "removed" | "unchanged" | "error" | "skipped";
    error?: string;
}

export interface LogRotationSyncResult {
    stacks: LogRotationSyncStackResult[];
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Keep the generated log rotation override files in sync with the configured
 * settings and each stack's current compose files. Enabled: regenerate or
 * remove the per-stack override (skipping Impila-managed stacks such as the
 * gateway); disabled: remove every generated override. Never throws; failures
 * are logged and reported per stack so stack management stays unaffected.
 */
export async function syncLogRotationOverrides(runtime: Runtime, config: OpsLogRotationConfig): Promise<LogRotationSyncResult> {
    const result: LogRotationSyncResult = { stacks: [] };
    const stackService = runtime.stackService as
        | { getStackList?: () => Promise<Map<string, { path?: string; managedKind?: string | null; isManagedByDockge?: boolean }>> }
        | undefined;
    if (!stackService || typeof stackService.getStackList !== "function") {
        return result;
    }
    let stacks: Map<string, { path?: string; managedKind?: string | null; isManagedByDockge?: boolean }>;
    try {
        stacks = await stackService.getStackList();
    } catch (error) {
        log.warn("ops", "Failed to list stacks for log rotation sync: " + messageOf(error));
        return result;
    }
    const names = Array.from(stacks.keys()).sort();
    for (const stackName of names) {
        const stack = stacks.get(stackName);
        if (!stack || typeof stack.path !== "string" || stack.path.length === 0) {
            continue;
        }
        try {
            const managedKind = stack.managedKind ?? null;
            if (!config.enabled || managedKind !== null || stack.isManagedByDockge === false) {
                if (removeStackLogRotationOverride(stack.path)) {
                    result.stacks.push({ stackName, action: "removed" });
                }
                continue;
            }
            if (hasComposeFileEnvOverride(stack.path)) {
                removeStackLogRotationOverride(stack.path);
                const error = "COMPOSE_FILE is set; skipping the generated log rotation override";
                log.warn("ops", "Log rotation override skipped for stack " + stackName + ": " + error);
                result.stacks.push({ stackName, action: "skipped", error });
                continue;
            }
            const mainFile = detectMainComposeFile(stack.path);
            if (mainFile === null) {
                const removed = removeStackLogRotationOverride(stack.path);
                result.stacks.push({ stackName, action: removed ? "removed" : "unchanged" });
                continue;
            }
            const write = writeStackLogRotationOverride(stack.path, mainFile, config);
            if (!write.ok) {
                log.warn("ops", "Log rotation override skipped for stack " + stackName + ": " + (write.error ?? "unknown error"));
                result.stacks.push({ stackName, action: "error", error: write.error ?? "unknown error" });
                continue;
            }
            if (write.content === null) {
                result.stacks.push({ stackName, action: write.removed ? "removed" : "unchanged" });
                continue;
            }
            result.stacks.push({ stackName, action: write.changed ? "written" : "unchanged" });
        } catch (error) {
            const message = messageOf(error);
            log.warn("ops", "Log rotation override sync failed for stack " + stackName + ": " + message);
            result.stacks.push({ stackName, action: "error", error: message });
        }
    }
    return result;
}
