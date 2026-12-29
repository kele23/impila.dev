import { getComposeTerminalName } from "../../common/util-common";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "../services/commands";
import type { Stack } from "../services/stacks";
import { McpToolError, toToolError } from "./errors";
import { combineCommandOutput, MAX_TOOL_OUTPUT_BYTES, OutputBuffer, truncateOutput } from "./output";

export const STACK_OPERATION_TIMEOUT_MS = 120_000;
export const STACK_LOGS_TIMEOUT_MS = 30_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 60_000;

export interface OperationResult {
    ok: boolean;
    output: string;
    exitCode: number | null;
    truncated?: boolean;
    timedOut?: boolean;
}

export type CommandRunner = typeof runCommand;

/**
 * Run a stack operation through the existing TerminalService using a headless
 * sink, capturing ANSI-stripped output bounded to MAX_TOOL_OUTPUT_BYTES. A
 * timeout force-kills the PTY and returns a well-formed timeout error instead
 * of hanging; callers never get a long-lived keep-alive terminal.
 */
export async function runStackOperation(
    runtime: Runtime,
    stack: Stack,
    action: (sink: OutputBuffer) => Promise<number | void>,
    timeoutMs = STACK_OPERATION_TIMEOUT_MS,
): Promise<OperationResult> {
    const sink = new OutputBuffer("mcp-" + stack.name + "-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    const terminalName = getComposeTerminalName("", stack.name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const execPromise = Promise.resolve().then(() => action(sink));
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            const terminal = runtime.terminalService.getTerminal(terminalName);
            terminal?.forceKill();
            reject(
                new McpToolError("timeout", "Stack operation timed out after " + timeoutMs + " ms", {
                    output: sink.getOutput(),
                    exitCode: null,
                    truncated: sink.truncated,
                    timedOut: true,
                }),
            );
        }, timeoutMs);
        timer.unref?.();
    });

    try {
        const result = await Promise.race([execPromise, timeoutPromise]);
        return {
            ok: true,
            output: sink.getOutput(),
            exitCode: typeof result === "number" ? result : 0,
            truncated: sink.truncated,
        };
    } catch (error) {
        if (error instanceof McpToolError) {
            throw error;
        }
        const toolError = toToolError(error);
        throw new McpToolError(toolError.code, toolError.message, {
            output: sink.getOutput(),
            exitCode: null,
            truncated: sink.truncated,
            timedOut,
        });
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

function finishCommand(result: CommandResult, label: string): OperationResult {
    const { output, truncated } = truncateOutput(combineCommandOutput(result.stdout, result.stderr));
    if (result.timedOut) {
        throw new McpToolError("timeout", "docker compose " + label + " timed out", {
            output,
            exitCode: null,
            truncated,
            timedOut: true,
        });
    }
    if (result.error) {
        throw new McpToolError("docker_unavailable", result.error.message, {
            output,
            exitCode: result.code,
            truncated,
        });
    }
    if (result.code !== 0) {
        throw new McpToolError(
            "command_failed",
            (result.stderr.trim() || "docker compose " + label + " exited with code " + String(result.code)).slice(0, 2000),
            { output, exitCode: result.code, truncated },
        );
    }
    return { ok: true, output, exitCode: result.code ?? 0, truncated };
}

export async function runStackLogs(
    stack: Stack,
    options: { tail: number; service?: string; timeoutMs?: number },
    runner: CommandRunner = runCommand,
): Promise<OperationResult> {
    const args = stack.getComposeOptions("logs", "--no-color", "--tail", String(options.tail));
    if (options.service) {
        args.push(options.service);
    }
    const result = await runner("docker", args, {
        cwd: stack.path,
        maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
        timeoutMs: options.timeoutMs ?? STACK_LOGS_TIMEOUT_MS,
    });
    return finishCommand(result, "logs");
}

export async function runStackExec(
    stack: Stack,
    options: { service: string; command: string; timeoutMs?: number },
    runner: CommandRunner = runCommand,
): Promise<OperationResult> {
    if (stack.managedKind) {
        throw new McpToolError("validation", "Stacks managed by Impila cannot be modified.");
    }
    const args = stack.getComposeOptions("exec", "-T", options.service, "sh", "-lc", options.command);
    const result = await runner("docker", args, {
        cwd: stack.path,
        maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
        timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
    });
    return finishCommand(result, "exec");
}
