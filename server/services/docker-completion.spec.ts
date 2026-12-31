import { describe, expect, it, vi } from "vitest";
import {
    DOCKER_COMPLETION_MAX_OUTPUT_BYTES,
    DOCKER_COMPLETION_MAX_SUGGESTIONS,
    DOCKER_COMPLETION_TIMEOUT_MS,
    DOCKER_COMPLETION_UNSUPPORTED_TTL_MS,
    DockerCompletionService,
    dockerCompletionArgv,
    parseDockerCompletionOutput,
    type DockerCompletionExecResult,
} from "./docker-completion";

function execResult(overrides: Partial<DockerCompletionExecResult> = {}): DockerCompletionExecResult {
    return { stdout: "", stderr: "", code: 0, ...overrides };
}

function makeRunner(result: DockerCompletionExecResult | (() => DockerCompletionExecResult)) {
    return vi.fn(async (_args: string[], _options: { cwd?: string; timeoutMs: number }) =>
        typeof result === "function" ? result() : result,
    );
}

describe("docker completion protocol parser", () => {
    it("parses value lines, descriptions and the directive", () => {
        const parsed = parseDockerCompletionOutput("up\tCreate and start containers\nps\nup\n:4\n");
        expect(parsed).toMatchObject({ supported: true, directive: 4, truncated: false });
        expect(parsed.suggestions).toEqual([{ value: "up", description: "Create and start containers" }, { value: "ps" }]);
    });

    it("ignores active help lines, blank lines and CRLF", () => {
        const parsed = parseDockerCompletionOutput("_activeHelp_hint\r\n\r\nlogs\tView logs\r\n:0\r\n");
        expect(parsed.suggestions).toEqual([{ value: "logs", description: "View logs" }]);
        expect(parsed.directive).toBe(0);
    });

    it("rejects empty output, missing directives and directive errors", () => {
        expect(parseDockerCompletionOutput("")).toMatchObject({ supported: false, suggestions: [] });
        expect(parseDockerCompletionOutput("up\nps\n")).toMatchObject({ supported: false, suggestions: [] });
        expect(parseDockerCompletionOutput("up\n:1\n")).toMatchObject({ supported: false, suggestions: [], directive: 1 });
    });

    it("filters unsafe or overlong values and cleans descriptions", () => {
        const parsed = parseDockerCompletionOutput("safe\tline\nvalue\n--ok\n--bad;rm\nhas space\n" + "x".repeat(300) + "\n:4\n");
        expect(parsed.suggestions.map((item) => item.value)).toEqual(["safe", "value", "--ok"]);
        expect(parsed.truncated).toBe(true);
        const longDescription = parseDockerCompletionOutput("safe\t" + "d".repeat(500) + "\n:4\n");
        expect(longDescription.suggestions[0].description?.length).toBe(160);
    });

    it("caps suggestions and flags oversized output", () => {
        const lines = Array.from({ length: 600 }, (_, index) => "item-" + index + "\tdescription for item " + index);
        const parsed = parseDockerCompletionOutput(lines.join("\n") + "\n:4\n");
        expect(parsed.supported).toBe(true);
        expect(parsed.suggestions.length).toBeLessThanOrEqual(DOCKER_COMPLETION_MAX_SUGGESTIONS);
        expect(parsed.truncated).toBe(true);
        const huge = "item\n".repeat(Math.ceil(DOCKER_COMPLETION_MAX_OUTPUT_BYTES / 5) + 10) + ":4\n";
        expect(parseDockerCompletionOutput(huge).truncated).toBe(true);
    });
});

describe("DockerCompletionService", () => {
    it("builds the canonical argv array", () => {
        expect(dockerCompletionArgv(["compose", "ps", ""])).toEqual(["__complete", "compose", "ps", ""]);
        expect(dockerCompletionArgv([])).toEqual(["__complete"]);
    });

    it("runs the injected runner with argv, cwd and a clamped timeout", async () => {
        const runner = makeRunner(execResult({ stdout: "up\nps\n:4\n" }));
        const service = new DockerCompletionService({ runner, timeoutMs: 5000 });
        const result = await service.complete(["compose", "up", ""], "/opt/stacks/demo");
        expect(result.supported).toBe(true);
        expect(result.suggestions.map((item) => item.value)).toEqual(["up", "ps"]);
        expect(runner).toHaveBeenCalledWith(["compose", "up", ""], { cwd: "/opt/stacks/demo", timeoutMs: 500 });
        expect(DOCKER_COMPLETION_TIMEOUT_MS).toBeLessThanOrEqual(500);
    });

    it("caches successful results per args and cwd until the TTL expires", async () => {
        let now = 1000;
        const runner = makeRunner(execResult({ stdout: "up\n:4\n" }));
        const service = new DockerCompletionService({ runner, now: () => now, cacheTtlMs: 500 });
        await service.complete(["compose", "up", ""], "/stacks/demo");
        await service.complete(["compose", "up", ""], "/stacks/demo");
        expect(runner).toHaveBeenCalledTimes(1);
        await service.complete(["compose", "ps", ""], "/stacks/demo");
        expect(runner).toHaveBeenCalledTimes(2);
        now += 501;
        await service.complete(["compose", "up", ""], "/stacks/demo");
        expect(runner).toHaveBeenCalledTimes(3);
    });

    it("falls back cleanly on timeout, spawn errors and rejections", async () => {
        const timeoutRunner = makeRunner(execResult({ code: null, timedOut: true }));
        const timeoutService = new DockerCompletionService({ runner: timeoutRunner });
        expect(await timeoutService.complete(["ps", ""])).toMatchObject({ supported: false, suggestions: [] });
        await timeoutService.complete(["ps", ""]);
        expect(timeoutRunner).toHaveBeenCalledTimes(2);

        const throwingRunner = vi.fn(async () => {
            throw new Error("boom");
        });
        const throwingService = new DockerCompletionService({ runner: throwingRunner as never });
        expect(await throwingService.complete(["ps", ""])).toMatchObject({ supported: false, suggestions: [] });
    });

    it("feature-detects a missing Docker CLI and stops spawning during the negative TTL", async () => {
        let now = 1000;
        let missing = true;
        const runner = vi.fn(async () =>
            missing ? execResult({ code: null, error: new Error("spawn docker ENOENT") }) : execResult({ stdout: "ps\n:4\n" }),
        );
        const service = new DockerCompletionService({ runner, now: () => now });
        expect(await service.complete(["ps", ""])).toMatchObject({ supported: false });
        missing = false;
        expect(await service.complete(["ps", ""])).toMatchObject({ supported: false });
        expect(runner).toHaveBeenCalledTimes(1);
        now += DOCKER_COMPLETION_UNSUPPORTED_TTL_MS + 1;
        expect((await service.complete(["ps", ""])).supported).toBe(true);
        expect(runner).toHaveBeenCalledTimes(2);
    });

    it("feature-detects an unsupported __complete command from stderr", async () => {
        let now = 1000;
        const runner = makeRunner(execResult({ stderr: 'unknown command "__complete" for "docker"', code: 1 }));
        const service = new DockerCompletionService({ runner, now: () => now });
        expect(await service.complete(["ps", ""])).toMatchObject({ supported: false });
        await service.complete(["ps", ""]);
        expect(runner).toHaveBeenCalledTimes(1);
        service.reset();
        await service.complete(["ps", ""]);
        expect(runner).toHaveBeenCalledTimes(2);
    });

    it("does not disable completion globally for query-level stderr errors", async () => {
        let now = 1000;
        let calls = 0;
        const runner = vi.fn(async () => {
            calls += 1;
            return calls === 1 ? execResult({ stderr: "unknown flag: --bogus", code: 1 }) : execResult({ stdout: "ps\n:4\n" });
        });
        const service = new DockerCompletionService({ runner, now: () => now });
        expect(await service.complete(["compose", "up", "--bogus"])).toMatchObject({ supported: false });
        now += 1;
        expect((await service.complete(["compose", "ps", ""])).supported).toBe(true);
        expect(runner).toHaveBeenCalledTimes(2);
    });

    it("does not spawn for invalid arguments or unsafe control characters", async () => {
        const runner = makeRunner(execResult({ stdout: "ps\n:4\n" }));
        const service = new DockerCompletionService({ runner });
        expect(await service.complete(["ps", "bad\u0000arg"])).toMatchObject({ supported: false });
        expect(await service.complete(["x".repeat(2048)])).toMatchObject({ supported: false });
        expect(await service.complete(Array.from({ length: 200 }, () => "a"))).toMatchObject({ supported: false });
        expect(runner).not.toHaveBeenCalled();
    });

    it("bounds oversized runner output through the parser", async () => {
        const stdout = Array.from({ length: 300 }, (_, index) => "item-" + index).join("\n") + "\n:4\n";
        const runner = makeRunner(execResult({ stdout }));
        const service = new DockerCompletionService({ runner });
        const result = await service.complete(["ps", ""]);
        expect(result.suggestions.length).toBeLessThanOrEqual(DOCKER_COMPLETION_MAX_SUGGESTIONS);
        expect(result.truncated).toBe(true);
    });
});
