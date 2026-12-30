import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("../../scripts/setup-rootless.sh", import.meta.url));
const composePath = fileURLToPath(new URL("../../compose.rootless.yaml", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-rootless-test-"));
    tempDirs.push(dir);
    return dir;
}

function shellPath(value: string): string {
    return process.platform === "win32" ? value.replaceAll("\\", "/") : value;
}

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("rootless bootstrap script", () => {
    it("is executable and passes bash syntax checking", () => {
        if (process.platform !== "win32") {
            expect(fs.statSync(scriptPath).mode & 0o111).not.toBe(0);
        }
        const check = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
        expect(check.status).toBe(0);
        expect(check.stderr).toBe("");
    });

    it("describes its options and exits cleanly for --help", () => {
        const help = spawnSync("bash", [scriptPath, "--help"], { encoding: "utf8" });
        expect(help.status).toBe(0);
        expect(help.stdout).toContain("--dry-run");
        expect(help.stdout).toContain("--skip-smoke");
        expect(help.stdout).toContain("--upstream");
        expect(help.stdout).toContain("never calls sudo");
    });

    it("prints the generated env and compose command without touching the filesystem in dry-run", () => {
        const base = tempDir();
        const dataDir = path.join(base, "data");
        const stacksDir = path.join(base, "stacks");
        const envFile = path.join(base, ".env.rootless");
        const run = spawnSync("bash", [scriptPath, "--dry-run", "--data-dir", dataDir, "--stacks-dir", stacksDir, "--env-file", envFile], {
            encoding: "utf8",
        });
        const uid = spawnSync("bash", ["-c", "id -u"], { encoding: "utf8" }).stdout.trim();

        expect(run.status).toBe(0);
        expect(run.stderr).toContain("Dry run: no changes will be made.");
        expect(run.stderr).toContain(`DOCKER_SOCKET=/run/user/${uid}/docker.sock`);
        expect(run.stderr).toContain(`IMPILA_DATA_DIR=${shellPath(dataDir)}`);
        expect(run.stderr).toContain(`IMPILA_STACKS_DIR=${shellPath(stacksDir)}`);
        expect(run.stderr).toContain("compose.rootless.yaml up -d");
        expect(run.stderr).toContain("export DOCKER_HOST=unix://");
        expect(fs.existsSync(dataDir)).toBe(false);
        expect(fs.existsSync(stacksDir)).toBe(false);
        expect(fs.existsSync(envFile)).toBe(false);
    });

    it("rejects dangerous or conflicting directories before doing any work", () => {
        const base = tempDir();
        const same = path.join(base, "same");
        const rootDir = spawnSync("bash", [scriptPath, "--dry-run", "--data-dir", "/"], { encoding: "utf8" });
        expect(rootDir.status).not.toBe(0);
        expect(rootDir.stderr).toContain("Refusing to use / as the data directory");

        const conflict = spawnSync("bash", [scriptPath, "--dry-run", "--data-dir", same, "--stacks-dir", same], { encoding: "utf8" });
        expect(conflict.status).not.toBe(0);
        expect(conflict.stderr).toContain("data and stacks directories must differ");
        expect(fs.existsSync(same)).toBe(false);
    });

    it("ships a rootless compose profile that only mounts the rootless socket", () => {
        const compose = fs.readFileSync(composePath, "utf8");
        expect(compose).toContain('user: "0:0"');
        expect(compose).toContain("no-new-privileges:true");
        expect(compose).toContain("${DOCKER_SOCKET:?");
        expect(compose).toContain("${IMPILA_STACKS_DIR:?Set IMPILA_STACKS_DIR}:${IMPILA_STACKS_DIR:?Set IMPILA_STACKS_DIR}");
        expect(compose).not.toMatch(/^\s*-\s*\/var\/run\/docker\.sock:/m);
        expect(compose).not.toMatch(/^\s*-\s*PUID=/m);
        expect(compose).not.toMatch(/^\s*-\s*PGID=/m);
    });
});
