import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { log } from "../log";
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
 * Import a stack's files on a node and create any optional data directories.
 * On a failed directory step the imported directory is removed so a failed
 * move does not leave a half-written stack on the target.
 */
export async function importStackFiles(
    runtime: Runtime,
    stackName: string,
    files: unknown,
    dirs: unknown,
    actor: { userId?: number },
): Promise<void> {
    await runtime.fileService.importStack(stackName, files, actor);
    if (dirs === undefined) {
        return;
    }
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
    actor: { userId?: number },
): Promise<void> {
    await importStackFiles(runtime, stackName, files, undefined, actor);
    await startImportedStack(runtime, sink, stackName);
}
