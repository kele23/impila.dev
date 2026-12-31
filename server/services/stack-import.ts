import * as path from "node:path";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { log } from "../log";
import { syncStackLogRotationOverride } from "./ops-log-rotation";
import { applyPortRemapToFiles, parsePortRemapTransfer } from "./port-remap";
import type { TerminalSink } from "./terminals";

function notifyStackList(runtime: Runtime): void {
    try {
        const pending = runtime.sendStackList();
        if (pending && typeof pending.catch === "function") {
            void pending.catch((error) => {
                log.error("stack-move", error);
            });
        }
    } catch (error) {
        log.debug("stack-move", "sendStackList unavailable: " + (error instanceof Error ? error.message : String(error)));
    }
}

/**
 * Apply the optional target-side remap to imported files before anything is written.
 * Variable-driven remaps use the carried source resolution and check the target
 * process environment for locked variables (the target's global.env never changes
 * how the original source binding resolves).
 */
function applyImportRemap(stackName: string, files: unknown, remap: unknown): unknown {
    const transfer = parsePortRemapTransfer(remap);
    if (!transfer || transfer.portRemap.length === 0) {
        return files;
    }
    if (!files || typeof files !== "object" || Array.isArray(files)) {
        throw new ValidationError("Stack files must be an object when applying a port remap");
    }
    const fileMap = files as Record<string, unknown>;
    const textFiles: Record<string, string> = {};
    for (const [rel, value] of Object.entries(fileMap)) {
        if (typeof value !== "string") {
            throw new ValidationError("Stack files must contain text content when applying a port remap");
        }
        textFiles[rel] = value;
    }
    const envText = Object.prototype.hasOwnProperty.call(textFiles, ".env") ? textFiles[".env"] : null;
    try {
        return applyPortRemapToFiles(textFiles, transfer.portRemap, {
            envText,
            globalEnvText: null,
            environment: transfer.env,
            processEnvironment: {},
            lockEnvironment: process.env,
        });
    } catch (error) {
        throw new ValidationError(
            (error instanceof Error ? error.message : String(error)) || "Failed to apply the port remap on " + stackName,
        );
    }
}

/**
 * Import a stack's files on a node and create any optional data directories.
 * On a failed directory step the imported directory is removed so a failed
 * move does not leave a half-written stack on the target. An optional remap
 * transfer is validated and applied to the files before anything is written.
 */
export async function importStackFiles(
    runtime: Runtime,
    stackName: string,
    files: unknown,
    dirs: unknown,
    actor: { userId?: number | null },
    remap?: unknown,
): Promise<void> {
    const targetFiles = applyImportRemap(stackName, files, remap);
    await runtime.fileService.importStack(stackName, targetFiles, actor);
    if (dirs !== undefined) {
        try {
            if (!Array.isArray(dirs) || dirs.some((rel) => typeof rel !== "string" || rel.length === 0)) {
                throw new ValidationError("Stack data directories must be an array of non-empty strings");
            }
            for (const rel of dirs) {
                await runtime.fileService.ensureStackDataDir(stackName, rel);
            }
        } catch (error) {
            try {
                await runtime.fileService.removeStackDir(stackName);
            } catch (removeError) {
                log.warn(
                    "stack-move",
                    "Failed to clean up imported stack: " + (removeError instanceof Error ? removeError.message : String(removeError)),
                );
            }
            throw error;
        }
    }
    const stacksDir = (runtime as { config?: { stacksDir?: unknown } }).config?.stacksDir;
    if (typeof stacksDir === "string" && stacksDir.length > 0) {
        await syncStackLogRotationOverride(runtime, path.join(stacksDir, stackName));
    }
}

/**
 * Start a previously imported stack on a node. If starting fails, stop any
 * partially started services and remove the imported directory so a failed
 * move does not leave a half-written stack on the target.
 */
export async function startImportedStack(runtime: Runtime, sink: TerminalSink, stackName: string): Promise<void> {
    let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>> | undefined;
    try {
        stack = await runtime.stackService.getStack(stackName);
        await stack.start(sink);
        notifyStackList(runtime);
    } catch (error) {
        if (stack) {
            try {
                await stack.stop(sink);
            } catch (stopError) {
                log.debug(
                    "stack-move",
                    "Failed to stop partially started stack: " + (stopError instanceof Error ? stopError.message : String(stopError)),
                );
            }
        }
        try {
            await runtime.fileService.removeStackDir(stackName);
        } catch (removeError) {
            log.warn(
                "stack-move",
                "Failed to clean up imported stack: " + (removeError instanceof Error ? removeError.message : String(removeError)),
            );
        }
        notifyStackList(runtime);
        throw error;
    }
}

/** Remove an imported stack directory and notify the stack list. */
export async function removeImportedStack(runtime: Runtime, stackName: string): Promise<void> {
    await runtime.fileService.removeStackDir(stackName);
    notifyStackList(runtime);
}

/**
 * Import a stack's files on a node and start it. If starting fails, stop any
 * partially started services and remove the imported directory so a failed
 * move does not leave a half-written stack on the target.
 */
export async function importAndStartStack(
    runtime: Runtime,
    sink: TerminalSink,
    stackName: string,
    files: unknown,
    actor: { userId?: number | null },
    remap?: unknown,
): Promise<void> {
    await importStackFiles(runtime, stackName, files, undefined, actor, remap);
    await startImportedStack(runtime, sink, stackName);
}
