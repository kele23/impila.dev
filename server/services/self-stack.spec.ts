import { describe, expect, it, vi } from "vitest";
import type { CommandResult } from "./commands";
import { detectOwnComposeProject, ownContainerIdCandidates } from "./self-stack";

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        ...overrides,
    };
}

describe("ownContainerIdCandidates", () => {
    it("prefers the container ID from the hostname mount over a custom hostname", () => {
        const mountInfo = "5466 5325 259:2 /var/lib/docker/containers/abcdef1234567890/hostname /etc/hostname rw - ext4 /dev/sda rw\n";
        expect(ownContainerIdCandidates("custom-host", mountInfo)).toEqual(["abcdef1234567890", "custom-host"]);
    });

    it("falls back to the hostname and deduplicates candidates", () => {
        expect(ownContainerIdCandidates("abc123")).toEqual(["abc123"]);
        expect(ownContainerIdCandidates("abc123", "unrelated mount info")).toEqual(["abc123"]);
        expect(
            ownContainerIdCandidates("abc123", "1 2 3:4 /var/lib/docker/containers/abc123/hostname /etc/hostname rw - ext4 /dev/sda rw\n"),
        ).toEqual(["abc123"]);
    });
});

describe("detectOwnComposeProject", () => {
    it("returns the compose project label from the first candidate that resolves", async () => {
        const runner = vi.fn(async (_file: string, args: string[]) => {
            if (args[args.length - 1] === "missing") {
                return result({ code: 1, stderr: "Error: No such object: missing" });
            }
            return result({ stdout: "impila\n" });
        });

        await expect(detectOwnComposeProject(runner, ["missing", "abc123"])).resolves.toBe("impila");
        expect(runner).toHaveBeenCalledWith(
            "docker",
            ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', "missing"],
            { timeoutMs: 5000 },
        );
        expect(runner).toHaveBeenCalledWith(
            "docker",
            ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', "abc123"],
            { timeoutMs: 5000 },
        );
    });

    it("returns undefined when no candidate has a compose project label", async () => {
        const runner = vi.fn(async () => result({ stdout: "\n" }));
        await expect(detectOwnComposeProject(runner, ["abc123"])).resolves.toBeUndefined();

        const failing = vi.fn(async () => result({ code: null, error: new Error("spawn docker ENOENT") }));
        await expect(detectOwnComposeProject(failing, ["abc123"])).resolves.toBeUndefined();

        const throwing = vi.fn(async () => Promise.reject(new Error("boom")));
        await expect(detectOwnComposeProject(throwing, ["abc123"])).resolves.toBeUndefined();
    });
});
