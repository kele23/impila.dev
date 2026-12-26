import { spawn } from "node:child_process";

export interface CommandResult {
    stdout: string;
    stderr: string;
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
    timedOut?: boolean;
}

/**
 * Spawn a command and always resolve with its output/status. Missing binaries
 * and non-zero exits are reported instead of throwing, so stack discovery can
 * stay graceful on hosts without Docker. PTY-backed stack actions (Terminal)
 * still fail visibly through their exit codes.
 */
export function runCommand(
    file: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; timeoutMs?: number } = {},
): Promise<CommandResult> {
    const maxBuffer = options.maxBuffer ?? 10 * 1024 * 1024;
    return new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let spawnError: Error | undefined;
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        let child;
        try {
            child = spawn(file, args, {
                cwd: options.cwd,
                env: options.env ?? process.env,
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (error) {
            resolve({
                stdout: "",
                stderr: "",
                code: null,
                signal: null,
                error: error instanceof Error ? error : new Error(String(error)),
                timedOut: false,
            });
            return;
        }

        const finish = (code: number | null, signal: NodeJS.Signals | null) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
            resolve({
                stdout,
                stderr,
                code,
                signal,
                error: spawnError,
                timedOut,
            });
        };

        child.stdout?.on("data", (chunk) => {
            if (stdout.length < maxBuffer) {
                stdout += chunk.toString();
            }
        });
        child.stderr?.on("data", (chunk) => {
            if (stderr.length < maxBuffer) {
                stderr += chunk.toString();
            }
        });
        child.on("error", (error) => {
            spawnError = error;
            finish(null, null);
        });
        child.on("close", (code, signal) => {
            finish(code, signal);
        });

        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                try {
                    child.kill("SIGKILL");
                } catch {
                    // process already gone
                }
                finish(null, "SIGKILL");
            }, options.timeoutMs);
            timer.unref?.();
        }
    });
}
