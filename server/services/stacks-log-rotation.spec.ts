import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "../../common/log-rotation";
import { setActiveLogRotationConfig } from "./log-rotation-override";
import { Stack, type StackService } from "./stacks";

const tempDirs: string[] = [];

afterEach(() => {
    setActiveLogRotationConfig(null);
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
const ACTIVE = { enabled: true, ...SETTINGS };
const COMPOSE = "services:\n  web:\n    image: nginx\n";

describe("Stack log rotation compose arguments", () => {
    it("keeps the byte-identical compose argv for stacks without rotation", async () => {
        const { stack, exec } = makeStack({ "compose.yaml": COMPOSE });
        expect(stack.getComposeOptions("up", "-d")).toEqual(["compose", "up", "-d"]);
        const sink = { endpoint: "", id: "s" } as unknown as Parameters<Stack["startService"]>[0];
        await stack.startService(sink, "web");
        expect(exec).toHaveBeenLastCalledWith(sink, "compose--demo", "docker", ["compose", "up", "-d", "web"], stack.path);
    });

    it("lazily generates the override from the active config for deploy/config commands", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE });
        setActiveLogRotationConfig(ACTIVE);
        const config = stack.getComposeOptions("up", "-d", "--remove-orphans");
        expect(config).toEqual(["compose", "-f", "compose.yaml", "-f", LOG_ROTATION_OVERRIDE_FILENAME, "up", "-d", "--remove-orphans"]);
        const override = fs.readFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8");
        expect(override).toContain("max-size: 10m");
        expect(override).toContain('max-file: "3"');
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
        setActiveLogRotationConfig(ACTIVE);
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

    it("uses full compose options for service actions only when rotation applies", async () => {
        const { stack, stackDir, exec } = makeStack({ "compose.yaml": COMPOSE });
        const sink = { endpoint: "", id: "s" } as unknown as Parameters<Stack["startService"]>[0];
        setActiveLogRotationConfig(ACTIVE);
        await stack.startService(sink, "web");
        expect(exec).toHaveBeenLastCalledWith(
            sink,
            "compose--demo",
            "docker",
            ["compose", "-f", "compose.yaml", "-f", LOG_ROTATION_OVERRIDE_FILENAME, "up", "-d", "web"],
            stack.path,
        );
        expect(fs.existsSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
    });

    it("removes a stale override when rotation is disabled and keeps argv unchanged", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE });
        fs.writeFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "stale\n", "utf8");
        fs.writeFileSync(path.join(stackDir, LOG_ROTATION_TEMP_PREFIX + "123-1"), "tmp\n", "utf8");
        setActiveLogRotationConfig({ enabled: false, ...SETTINGS });
        expect(stack.getComposeOptions("up", "-d")).toEqual(["compose", "up", "-d"]);
        expect(fs.existsSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        expect(fs.existsSync(path.join(stackDir, LOG_ROTATION_TEMP_PREFIX + "123-1"))).toBe(false);
    });

    it("regenerates from the active config instead of reverting to settings embedded in an old override", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE });
        const stale = "services:\n  web:\n    logging:\n      options:\n        max-size: 1m\n        max-file: '1'\n";
        fs.writeFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), stale, "utf8");
        setActiveLogRotationConfig({ enabled: true, maxSize: "50m", maxFiles: 5 });
        expect(stack.getComposeOptions("up", "-d")).toContain(LOG_ROTATION_OVERRIDE_FILENAME);
        const override = fs.readFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8");
        expect(override).toContain("max-size: 50m");
        expect(override).toContain('max-file: "5"');
    });

    it("skips the override when COMPOSE_FILE is set in the process or stack .env", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE, ".env": "COMPOSE_FILE=alt.yaml\n" });
        setActiveLogRotationConfig(ACTIVE);
        expect(stack.getComposeOptions("up", "-d")).toEqual(["compose", "up", "-d"]);
        expect(fs.existsSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        fs.writeFileSync(path.join(stackDir, ".env"), "LOCAL=1\n", "utf8");
        const previous = process.env.COMPOSE_FILE;
        process.env.COMPOSE_FILE = "alt.yaml";
        try {
            expect(stack.getComposeOptions("up", "-d")).toEqual(["compose", "up", "-d"]);
            expect(fs.existsSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        } finally {
            if (previous === undefined) {
                delete process.env.COMPOSE_FILE;
            } else {
                process.env.COMPOSE_FILE = previous;
            }
        }
    });

    it("offers read-only compose options that never rewrite or delete the generated override", () => {
        const { stack, stackDir } = makeStack({ "compose.yaml": COMPOSE });
        const stale = "stale generated content\n";
        fs.writeFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), stale, "utf8");
        setActiveLogRotationConfig(ACTIVE);
        expect(stack.getComposeOptionsReadOnly("ps", "-a", "-q")).toEqual(["compose", "ps", "-a", "-q"]);
        expect(fs.readFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8")).toBe(stale);
        setActiveLogRotationConfig({ enabled: false, ...SETTINGS });
        stack.getComposeOptionsReadOnly("ps", "-a", "-q");
        expect(fs.readFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8")).toBe(stale);
    });
});
