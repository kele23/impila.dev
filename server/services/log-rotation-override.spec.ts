import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "../../common/log-rotation";
import {
    analyzeStackLogRotation,
    buildLogRotationOverride,
    detectMainComposeFile,
    findUserOverrideFile,
    getLogRotationComposeFiles,
    hasComposeFileEnvOverride,
    removeStackLogRotationOverride,
    writeStackLogRotationOverride,
} from "./log-rotation-override";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeStack(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-log-rotation-"));
    tempDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
    }
    return dir;
}

const SETTINGS = { maxSize: "10m", maxFiles: 3 };
const CONFIG = { enabled: true, ...SETTINGS };

describe("buildLogRotationOverride", () => {
    it("adds logging options for every service, sorted and pinned to json-file", () => {
        const result = buildLogRotationOverride("services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n", null, SETTINGS);
        expect(result.ok).toBe(true);
        expect(result.services).toEqual(["db", "web"]);
        expect(result.overriddenServices).toEqual(["db", "web"]);
        expect(result.desiredDrivers).toEqual({ db: "json-file", web: "json-file" });
        expect(result.content).toContain("max-size: 10m");
        expect(result.content).toContain('max-file: "3"');
        expect(result.content).toContain("driver: json-file");
        expect(result.content!.indexOf("db:")).toBeLessThan(result.content!.indexOf("web:"));
    });

    it("resolves YAML anchors and merge keys when reading services", () => {
        const main = [
            "x-base: &base",
            "  image: nginx",
            "  logging:",
            "    driver: syslog",
            "services:",
            "  web:",
            "    <<: *base",
            "  api:",
            "    image: api",
            "",
        ].join("\n");
        const result = buildLogRotationOverride(main, null, SETTINGS);
        expect(result.ok).toBe(true);
        expect(result.services).toEqual(["api", "web"]);
        expect(result.overriddenServices).toEqual(["api"]);
        expect(result.unsupportedServices).toEqual([{ service: "web", driver: "syslog" }]);
        expect(result.content).not.toContain("web:");
    });

    it("preserves an explicit local driver and skips non-rotatable drivers", () => {
        const main = [
            "services:",
            "  local:",
            "    image: nginx",
            "    logging:",
            "      driver: local",
            "  none:",
            "    image: busybox",
            "    logging:",
            "      driver: none",
            "",
        ].join("\n");
        const result = buildLogRotationOverride(main, null, SETTINGS);
        expect(result.ok).toBe(true);
        expect(result.overriddenServices).toEqual(["local"]);
        expect(result.desiredDrivers).toEqual({ local: "local" });
        expect(result.unsupportedServices).toEqual([{ service: "none", driver: "none" }]);
        expect(result.content).not.toContain("driver: json-file");
        expect(result.content).toContain("max-size: 10m");
    });

    it("includes services added by an existing user override and uses its driver", () => {
        const main = "services:\n  web:\n    image: nginx\n";
        const userOverride = ["services:", "  web:", "    logging:", "      driver: local", "  worker:", "    image: worker", ""].join(
            "\n",
        );
        const result = buildLogRotationOverride(main, userOverride, SETTINGS);
        expect(result.ok).toBe(true);
        expect(result.services).toEqual(["web", "worker"]);
        expect(result.overriddenServices).toEqual(["web", "worker"]);
        expect(result.desiredDrivers).toEqual({ web: "local", worker: "json-file" });
    });

    it("returns no content when every service uses a non-rotatable driver", () => {
        const result = buildLogRotationOverride(
            "services:\n  web:\n    image: nginx\n    logging:\n      driver: journald\n",
            null,
            SETTINGS,
        );
        expect(result.ok).toBe(true);
        expect(result.content).toBeNull();
        expect(result.overriddenServices).toEqual([]);
        expect(result.unsupportedServices).toEqual([{ service: "web", driver: "journald" }]);
    });

    it("fails gracefully on invalid compose YAML, invalid user overrides and missing services", () => {
        expect(buildLogRotationOverride("services: [\n", null, SETTINGS)).toMatchObject({ ok: false, content: null });
        expect(buildLogRotationOverride("services:\n  web:\n    image: nginx\n", "services: [\n", SETTINGS)).toMatchObject({
            ok: false,
            content: null,
        });
        expect(buildLogRotationOverride("name: demo\n", null, SETTINGS)).toMatchObject({ ok: false, content: null });
        expect(buildLogRotationOverride("services: nope\n", null, SETTINGS)).toMatchObject({ ok: false, content: null });
        expect(buildLogRotationOverride("{}\n", null, SETTINGS)).toMatchObject({ ok: false, content: null });
    });
});

describe("compose file discovery", () => {
    it("detects custom compose names and their matching override families", () => {
        const dir = makeStack({
            "docker-compose.yml": "services:\n  web:\n    image: nginx\n",
            "docker-compose.override.yml": "services: {}\n",
        });
        expect(detectMainComposeFile(dir)).toBe("docker-compose.yml");
        expect(findUserOverrideFile(dir, "docker-compose.yml")).toBe("docker-compose.override.yml");
        expect(findUserOverrideFile(dir, "compose.yaml")).toBeNull();
    });

    it("matches Compose default base-file precedence when several files exist", () => {
        const dir = makeStack({
            "compose.yaml": "services: {}\n",
            "compose.yml": "services: {}\n",
            "docker-compose.yaml": "services: {}\n",
            "docker-compose.yml": "services: {}\n",
        });
        expect(detectMainComposeFile(dir)).toBe("compose.yaml");
        fs.unlinkSync(path.join(dir, "compose.yaml"));
        expect(detectMainComposeFile(dir)).toBe("compose.yml");
        fs.unlinkSync(path.join(dir, "compose.yml"));
        expect(detectMainComposeFile(dir)).toBe("docker-compose.yaml");
        fs.unlinkSync(path.join(dir, "docker-compose.yaml"));
        expect(detectMainComposeFile(dir)).toBe("docker-compose.yml");
    });
});

describe("stack override files", () => {
    it("writes, skips unchanged content, refreshes on service changes and removes stale files", () => {
        const dir = makeStack({
            "compose.yaml": "services:\n  web:\n    image: nginx\n",
            "compose.override.yaml": 'services:\n  web:\n    ports: ["8080:80"]\n',
        });
        const first = writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS);
        expect(first).toMatchObject({ ok: true, changed: true, removed: false });
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
        expect(first.content).toContain("web:");

        const second = writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS);
        expect(second).toMatchObject({ ok: true, changed: false });

        expect(getLogRotationComposeFiles(dir, "compose.yaml", CONFIG)).toEqual([
            "compose.yaml",
            "compose.override.yaml",
            LOG_ROTATION_OVERRIDE_FILENAME,
        ]);

        fs.writeFileSync(path.join(dir, "compose.yaml"), "services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n");
        expect(getLogRotationComposeFiles(dir, "compose.yaml", CONFIG)).toBeDefined();
        const refreshed = fs.readFileSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8");
        expect(refreshed).toContain("db:");
        expect(refreshed).toContain("web:");
        expect(refreshed).toContain("max-size: 10m");

        fs.writeFileSync(path.join(dir, "compose.yaml"), "services:\n  web:\n    image: nginx\n    logging:\n      driver: none\n");
        const unsupported = writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS);
        expect(unsupported).toMatchObject({ ok: true, content: null, removed: true });
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
    });

    it("returns undefined without config or when disabled; regenerates on compose changes", () => {
        const dir = makeStack({ "compose.yaml": "services:\n  web:\n    image: nginx\n" });
        expect(getLogRotationComposeFiles(dir, "compose.yaml", null)).toBeUndefined();
        expect(getLogRotationComposeFiles(dir, "compose.yaml", { enabled: false, ...SETTINGS })).toBeUndefined();
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);

        expect(getLogRotationComposeFiles(dir, "compose.yaml", CONFIG)).toEqual(["compose.yaml", LOG_ROTATION_OVERRIDE_FILENAME]);
        fs.writeFileSync(path.join(dir, "compose.yaml"), "services: [\n");
        expect(getLogRotationComposeFiles(dir, "compose.yaml", CONFIG)).toBeUndefined();
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);

        fs.writeFileSync(path.join(dir, "compose.yaml"), "services:\n  web:\n    image: nginx\n");
        fs.writeFileSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME), "not: [valid\n");
        expect(getLogRotationComposeFiles(dir, "compose.yaml", { enabled: true, maxSize: "20m", maxFiles: 2 })).toEqual([
            "compose.yaml",
            LOG_ROTATION_OVERRIDE_FILENAME,
        ]);
        expect(fs.readFileSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8")).toContain("max-size: 20m");
    });

    it("removes a stale override when disabled or when COMPOSE_FILE is set", () => {
        const dir = makeStack({ "compose.yaml": "services:\n  web:\n    image: nginx\n", ".env": "COMPOSE_FILE=alt.yaml\n" });
        fs.writeFileSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME), "stale\n", "utf8");
        expect(hasComposeFileEnvOverride(dir)).toBe(true);
        expect(writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS).ok).toBe(false);
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        fs.writeFileSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME), "stale\n", "utf8");
        expect(getLogRotationComposeFiles(dir, "compose.yaml", CONFIG)).toBeUndefined();
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);

        fs.unlinkSync(path.join(dir, ".env"));
        expect(writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS).changed).toBe(true);
        expect(getLogRotationComposeFiles(dir, "compose.yaml", { enabled: false, ...SETTINGS })).toBeUndefined();
        expect(fs.existsSync(path.join(dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
    });

    it("cleans up interrupted atomic-write temp files", () => {
        const dir = makeStack({ "compose.yaml": "services:\n  web:\n    image: nginx\n" });
        const temp = path.join(dir, LOG_ROTATION_TEMP_PREFIX + "999-1");
        fs.writeFileSync(temp, "partial", "utf8");
        expect(writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS).changed).toBe(true);
        expect(fs.existsSync(temp)).toBe(false);
        fs.writeFileSync(temp, "partial", "utf8");
        expect(removeStackLogRotationOverride(dir)).toBe(true);
        expect(fs.existsSync(temp)).toBe(false);
    });

    it("exposes analysis results and removes overrides on request", () => {
        const dir = makeStack({ "compose.yaml": "services:\n  web:\n    image: nginx\n" });
        const analysis = analyzeStackLogRotation(dir, "compose.yaml", SETTINGS);
        expect(analysis.build.ok).toBe(true);
        expect(analysis.userOverrideFile).toBeNull();
        expect(writeStackLogRotationOverride(dir, "compose.yaml", SETTINGS).changed).toBe(true);
        expect(removeStackLogRotationOverride(dir)).toBe(true);
        expect(removeStackLogRotationOverride(dir)).toBe(false);
    });
});
