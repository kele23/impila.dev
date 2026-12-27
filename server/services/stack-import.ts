import type { Runtime } from "../runtime";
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
    await runtime.fileService.importStack(stackName, files, actor);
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
