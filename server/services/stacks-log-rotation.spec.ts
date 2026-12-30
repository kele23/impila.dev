import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_ROTATION_OVERRIDE_FILENAME } from "../../common/log-rotation";
import { writeStackLogRotationOverride } from "./log-rotation-override";
import { Stack, type StackService } from "./stacks";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeStack(files: Record<string, string>, name = "demo") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-stack-log-rotation-"));
    tempDirs.push(dir);
    const stackDir = path.join(dir, name);
    fs.mkdirSync(stackDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(stackDir, rel), content, "utf8");
    }
    const exec = vi.fn(async () => 0);
    const service = {
        stacksDir: dir,
        terminalService: { exec },
        settings: {},
    } as unknown as StackService;
    return { dir, stackDir, exec, stack: new Stack(service, name) };
}

const SETTINGS = { maxSize: "10m", maxFiles: 3 };
const COMPOSE = "services:\n  web:\n    image: nginx\n";

describe("Stack log rotation compose arguments", () => {
    it("keeps the byte-identical compose argv for stacks without a generated override", async () => {
        const { stack, exec } = makeStack({ "compose.yaml": COMPOSE });
        expect(stack.getComposeOptions("up", "-d")).toEqual(["compose", "up", "-d"]);
        const sink = { endpoint: "", id: "s" } as unknown as Parameters<Stack["startService"]>[0];
        await stack.startService(sink, "web");
        expect(exec).toHaveBeenLastCalledWith(sink, "compose--demo", "docker", ["compose", "up", "-d", "web"], stack.path);
    });

    it("adds -f main and generated override for deploy/config/status commands", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE });
        expect(writeStackLogRotationOverride(stackDir, "compose.yaml", SETTINGS).changed).toBe(true);
        expect(stack.getComposeOptions("up", "-d", "--remove-orphans")).toEqual([
            "compose",
            "-f",
            "compose.yaml",
            "-f",
            LOG_ROTATION_OVERRIDE_FILENAME,
            "up",
            "-d",
            "--remove-orphans",
        ]);
        expect(stack.getComposeOptions("config", "--format", "json")).toEqual([
            "compose",
            "-f",
            "compose.yaml",
            "-f",
            LOG_ROTATION_OVERRIDE_FILENAME,
            "config",
            "--format",
            "json",
        ]);
    });

    it("includes custom compose names, the user override and env files", () => {
        const { dir, stack, stackDir } = makeStack({
            "docker-compose.yml": COMPOSE,
            "docker-compose.override.yml": 'services:\n  web:\n    ports: ["8080:80"]\n',
        });
        fs.writeFileSync(path.join(dir, "global.env"), "GLOBAL=1\n");
        fs.writeFileSync(path.join(stackDir, ".env"), "LOCAL=1\n");
        expect(writeStackLogRotationOverride(stackDir, "docker-compose.yml", SETTINGS).changed).toBe(true);
        expect(stack.getComposeOptions("up", "-d")).toEqual([
            "compose",
            "-f",
            "docker-compose.yml",
            "-f",
            "docker-compose.override.yml",
            "-f",
            LOG_ROTATION_OVERRIDE_FILENAME,
            "--env-file",
            "../global.env",
            "--env-file",
            "./.env",
            "up",
            "-d",
        ]);
    });

    it("uses full compose options for service actions only when override exists", async () => {
        const { stack, stackDir, exec } = makeStack({ "compose.yaml": COMPOSE });
        const sink = { endpoint: "", id: "s" } as unknown as Parameters<Stack["startService"]>[0];
        expect(writeStackLogRotationOverride(stackDir, "compose.yaml", SETTINGS).changed).toBe(true);
        await stack.startService(sink, "web");
        expect(exec).toHaveBeenLastCalledWith(
            sink,
            "compose--demo",
            "docker",
            ["compose", "-f", "compose.yaml", "-f", LOG_ROTATION_OVERRIDE_FILENAME, "up", "-d", "web"],
            stack.path,
        );
    });
});
