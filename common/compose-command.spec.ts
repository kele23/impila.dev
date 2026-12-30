import { describe, expect, it } from "vitest";
import { getComposeCommandArgs } from "./compose-command";

describe("getComposeCommandArgs", () => {
    it("builds a plain command", () => {
        expect(getComposeCommandArgs("ps", ["--format", "json"])).toEqual(["compose", "ps", "--format", "json"]);
    });

    it("injects only the global env file when present", () => {
        expect(
            getComposeCommandArgs("up", ["-d"], {
                globalEnv: true,
                stackEnv: false,
            }),
        ).toEqual(["compose", "--env-file", "../global.env", "up", "-d"]);
    });

    it("injects the stack env file after the global one", () => {
        expect(
            getComposeCommandArgs("up", ["-d"], {
                globalEnv: true,
                stackEnv: true,
            }),
        ).toEqual(["compose", "--env-file", "../global.env", "--env-file", "./.env", "up", "-d"]);
    });

    it("keeps --build in the up options", () => {
        expect(
            getComposeCommandArgs("up", ["-d", "--build", "--remove-orphans"], {
                globalEnv: true,
                stackEnv: true,
            }),
        ).toEqual(["compose", "--env-file", "../global.env", "--env-file", "./.env", "up", "-d", "--build", "--remove-orphans"]);
    });

    it("ignores the stack env file without the global one (current behavior)", () => {
        expect(
            getComposeCommandArgs("up", [], {
                globalEnv: false,
                stackEnv: true,
            }),
        ).toEqual(["compose", "up"]);
    });

    it("passes explicit compose files before env files without changing the no-override argv", () => {
        expect(getComposeCommandArgs("up", ["-d"], { globalEnv: true, stackEnv: true }, [])).toEqual([
            "compose",
            "--env-file",
            "../global.env",
            "--env-file",
            "./.env",
            "up",
            "-d",
        ]);
        expect(
            getComposeCommandArgs("up", ["-d"], { globalEnv: true, stackEnv: true }, [
                "docker-compose.yml",
                "docker-compose.override.yml",
                ".impila-log-rotation.yaml",
            ]),
        ).toEqual([
            "compose",
            "-f",
            "docker-compose.yml",
            "-f",
            "docker-compose.override.yml",
            "-f",
            ".impila-log-rotation.yaml",
            "--env-file",
            "../global.env",
            "--env-file",
            "./.env",
            "up",
            "-d",
        ]);
    });
});
