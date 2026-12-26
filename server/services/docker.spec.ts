import { describe, expect, it, vi } from "vitest";
import type { CommandResult } from "./commands";
import { detectDockerMode, dockerModeFromSecurityOptions } from "./docker";

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        ...overrides,
    };
}

describe("dockerModeFromSecurityOptions", () => {
    it("detects the rootless marker in docker info security options", () => {
        expect(dockerModeFromSecurityOptions(["name=seccomp,profile=builtin", "name=cgroupns", "name=rootless"])).toBe("rootless");
        expect(dockerModeFromSecurityOptions(["name=ROOTLESS"])).toBe("rootless");
    });

    it("treats non-rootless daemons as rootful and malformed values as unknown", () => {
        expect(dockerModeFromSecurityOptions(["name=seccomp,profile=builtin", "name=cgroupns"])).toBe("rootful");
        expect(dockerModeFromSecurityOptions([])).toBe("rootful");
        expect(dockerModeFromSecurityOptions(null)).toBe("unknown");
        expect(dockerModeFromSecurityOptions({})).toBe("unknown");
        expect(dockerModeFromSecurityOptions([42])).toBe("unknown");
    });
});

describe("detectDockerMode", () => {
    it("queries docker info and parses the reported mode", async () => {
        const runner = vi.fn(async () => result({ stdout: '["name=seccomp","name=rootless"]\n' }));
        const detected = await detectDockerMode(runner);

        expect(detected).toEqual({ mode: "rootless" });
        expect(runner).toHaveBeenCalledWith("docker", ["info", "--format", "{{json .SecurityOptions}}"], { timeoutMs: 5000 });
    });

    it("reports an unreachable daemon as unavailable", async () => {
        const missing = await detectDockerMode(vi.fn(async () => result({ code: null, error: new Error("spawn docker ENOENT") })));
        expect(missing).toEqual({ mode: "unavailable", error: "spawn docker ENOENT" });

        const forbidden = await detectDockerMode(
            vi.fn(async () => result({ code: 1, stderr: "permission denied while trying to connect to the Docker daemon socket\n" })),
        );
        expect(forbidden).toEqual({ mode: "unavailable", error: "permission denied while trying to connect to the Docker daemon socket" });
    });

    it("reports empty, malformed or throwing output as unknown", async () => {
        expect(await detectDockerMode(vi.fn(async () => result({ stdout: "" })))).toMatchObject({ mode: "unknown" });
        expect(await detectDockerMode(vi.fn(async () => result({ stdout: "not json" })))).toMatchObject({ mode: "unknown" });
        expect(await detectDockerMode(vi.fn(async () => Promise.reject(new Error("boom"))))).toEqual({
            mode: "unavailable",
            error: "boom",
        });
    });
});
