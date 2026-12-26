import { describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import type { Stack } from "../services/stacks";
import { runStackExec, runStackLogs, runStackOperation } from "./operations";
import { MAX_TOOL_OUTPUT_BYTES, OutputBuffer, stripAnsi } from "./output";

function fakeStack(overrides: Record<string, unknown> = {}): Stack {
    return {
        name: "demo",
        path: "/stacks/demo",
        getComposeOptions: (command: string, ...extra: string[]) => ["compose", command, ...extra],
        ...overrides,
    } as unknown as Stack;
}

function fakeRuntime(getTerminal = vi.fn()): Runtime {
    return {
        terminalService: { getTerminal },
        sendStackList: vi.fn(async () => undefined),
    } as unknown as Runtime;
}

describe("OutputBuffer", () => {
    it("strips ANSI and caps captured output", () => {
        const buffer = new OutputBuffer("sink", 16);
        buffer.onTerminalWrite("t", "\u001b[32mhello\u001b[0m");
        expect(buffer.getOutput()).toBe("hello");
        expect(buffer.truncated).toBe(false);
        buffer.onTerminalWrite("t", " world, this is long");
        expect(buffer.truncated).toBe(true);
        expect(Buffer.byteLength(buffer.getOutput())).toBeLessThanOrEqual(16);
        expect(stripAnsi("a\u001b[31mb\u001b[0mc")).toBe("abc");
        expect(buffer.isConnected()).toBe(true);
    });
});

describe("runStackLogs", () => {
    it("runs bounded, non-following compose logs and combines output", async () => {
        const runner = vi.fn(async () => ({
            stdout: "\u001b[32mline 1\u001b[0m\n",
            stderr: "warning\n",
            code: 0,
            signal: null,
        }));
        const result = await runStackLogs(fakeStack(), { tail: 50, service: "web" }, runner);
        expect(result).toEqual({ ok: true, output: "line 1\nwarning\n", exitCode: 0, truncated: false });
        expect(runner).toHaveBeenCalledWith("docker", ["compose", "logs", "--no-color", "--tail", "50", "web"], {
            cwd: "/stacks/demo",
            maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
            timeoutMs: 30_000,
        });
    });

    it("caps oversized logs", async () => {
        const result = await runStackLogs(fakeStack(), { tail: 1000 }, async () => ({
            stdout: "a".repeat(MAX_TOOL_OUTPUT_BYTES + 100),
            stderr: "",
            code: 0,
            signal: null,
        }));
        expect(result.truncated).toBe(true);
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    });

    it("maps timeouts, non-zero exits and spawn failures to tool errors", async () => {
        await expect(
            runStackLogs(fakeStack(), { tail: 10 }, async () => ({
                stdout: "partial",
                stderr: "",
                code: null,
                signal: "SIGKILL",
                timedOut: true,
            })),
        ).rejects.toMatchObject({ code: "timeout", details: { output: "partial", timedOut: true } });
        await expect(
            runStackLogs(fakeStack(), { tail: 10 }, async () => ({ stdout: "", stderr: "no such service", code: 1, signal: null })),
        ).rejects.toMatchObject({ code: "command_failed", details: { exitCode: 1, output: "no such service" } });
        await expect(
            runStackLogs(fakeStack(), { tail: 10 }, async () => ({
                stdout: "",
                stderr: "",
                code: null,
                signal: null,
                error: new Error("spawn docker ENOENT"),
            })),
        ).rejects.toMatchObject({ code: "docker_unavailable" });
    });
});

describe("runStackExec", () => {
    it("runs docker compose exec -T with the requested timeout", async () => {
        const runner = vi.fn(async () => ({ stdout: "hi\n", stderr: "", code: 0, signal: null }));
        const result = await runStackExec(fakeStack(), { service: "web", command: "echo hi", timeoutMs: 60000 }, runner);
        expect(result).toEqual({ ok: true, output: "hi\n", exitCode: 0, truncated: false });
        expect(runner).toHaveBeenCalledWith("docker", ["compose", "exec", "-T", "web", "sh", "-lc", "echo hi"], {
            cwd: "/stacks/demo",
            maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
            timeoutMs: 60000,
        });
    });

    it("returns a timeout error with partial output", async () => {
        await expect(
            runStackExec(fakeStack(), { service: "web", command: "sleep 100" }, async () => ({
                stdout: "started",
                stderr: "",
                code: null,
                signal: "SIGKILL",
                timedOut: true,
            })),
        ).rejects.toMatchObject({
            code: "timeout",
            details: { output: "started", timedOut: true, exitCode: null },
        });
    });
});

describe("runStackOperation", () => {
    it("collects output from a headless sink and returns the exit code", async () => {
        const result = await runStackOperation(fakeRuntime(), fakeStack(), async (sink) => {
            sink.onTerminalWrite("compose--demo", "\u001b[32mdeployed\u001b[0m");
            return 0;
        });
        expect(result).toEqual({ ok: true, output: "deployed", exitCode: 0, truncated: false });
    });

    it("force-kills the PTY on timeout and returns a bounded error", async () => {
        const forceKill = vi.fn();
        const getTerminal = vi.fn(() => ({ forceKill }));
        await expect(
            runStackOperation(fakeRuntime(getTerminal), fakeStack(), () => new Promise<number>(() => {}), 20),
        ).rejects.toMatchObject({ code: "timeout", details: { timedOut: true, output: "", exitCode: null } });
        expect(getTerminal).toHaveBeenCalledWith("compose--demo");
        expect(forceKill).toHaveBeenCalledTimes(1);
    });

    it("maps concurrent-operation errors to a clear busy code", async () => {
        await expect(
            runStackOperation(fakeRuntime(), fakeStack(), async () => {
                throw new Error("Another operation is already running, please try again later.");
            }),
        ).rejects.toMatchObject({ code: "busy", message: "Another operation is already running on this stack." });
    });
});
