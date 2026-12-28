import { createHash } from "node:crypto";
import { promises as fsAsync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNNING } from "../../../common/util-common";
import type { RpcContext, RpcReply } from "../context";
import { runCommand } from "../../services/commands";
import { beginSnapshot, finalizeSnapshot, writeSnapshotChunk } from "../../services/snapshot-store";
import { MIGRATION_RESTORE_EVENT, type SnapshotPart } from "../../services/snapshot-types";
import { migrationHandlers } from "./migration";

vi.mock("../../services/commands", () => ({ runCommand: vi.fn() }));

const runCommandMock = vi.mocked(runCommand);

let root = "";
let stacksDir = "";
let backupDir = "";

beforeEach(async () => {
    root = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-migration-"));
    stacksDir = path.join(root, "stacks");
    backupDir = path.join(root, "backups");
    await fsAsync.mkdir(stacksDir);
    await fsAsync.mkdir(backupDir);
    runCommandMock.mockReset();
    runCommandMock.mockImplementation(async (file, args, opts) => {
        if (file === "docker" && args[0] === "compose" && args.includes("config") && args.includes("json")) {
            const projectName = path.basename(opts?.cwd ?? "web");
            return {
                stdout: JSON.stringify({ name: projectName, volumes: {}, services: {} }),
                stderr: "",
                code: 0,
                signal: null,
            };
        }
        return { stdout: "", stderr: "unexpected command: " + file + " " + args.join(" "), code: 1, signal: null };
    });
});

afterEach(async () => {
    await fsAsync.rm(root, { recursive: true, force: true });
});

function sha256Hex(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

async function writeStagedSnapshot(ownerNodeId: string, stackName: string, snapshotId: string, files: Record<string, string>) {
    await beginSnapshot(backupDir, ownerNodeId, stackName, snapshotId);
    const parts: SnapshotPart[] = [];
    for (const rel of Object.keys(files).sort()) {
        const content = Buffer.from(files[rel], "utf8");
        const storePath = "stack/" + rel;
        await writeSnapshotChunk(
            backupDir,
            ownerNodeId,
            stackName,
            snapshotId,
            storePath,
            0,
            content.length > 0 ? content : Buffer.alloc(0),
        );
        parts.push({ path: storePath, kind: "stack-file", size: content.length, sha256: sha256Hex(content) });
    }
    await finalizeSnapshot(backupDir, ownerNodeId, stackName, snapshotId, {
        format: 1,
        snapshotId,
        stackName,
        createdAt: new Date().toISOString(),
        nodeId: ownerNodeId,
        impilaVersion: "1.5.0",
        consistency: "stopped",
        compose: { projectName: stackName, volumes: [] },
        parts,
        warnings: [],
    });
}

interface FakeStack {
    name: string;
    start: ReturnType<typeof vi.fn>;
}

function makeHarness() {
    const stacks = new Map<string, FakeStack>();
    const localStacks = new Map<string, Record<string, unknown>>();
    const runtime = {
        config: { stacksDir, backupDir },
        nodeIdentity: {
            getLocalInfo: () => ({ nodeId: "node-target", name: "Target", url: null, fingerprint: "fp" }),
        },
        sendStackList: vi.fn(async () => {}),
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = stacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
            getStackList: vi.fn(async () => localStacks),
        },
    };
    return { runtime, stacks, localStacks };
}

function addRunningLocalStack(
    harness: ReturnType<typeof makeHarness>,
    name: string,
    publishedPort: string,
    services = { app: { ports: [{ target: 80, published: publishedPort, protocol: "tcp" }] } },
) {
    const stackPath = path.join(stacksDir, name);
    harness.localStacks.set(name, {
        name,
        path: stackPath,
        status: RUNNING,
        isManagedByDockge: true,
        getComposeOptions: () => ["compose", "config", "--format", "json"],
    });
    return { stackPath, services };
}

function composeConfigMock(harness: ReturnType<typeof makeHarness>, configs: Record<string, unknown>) {
    runCommandMock.mockImplementation(async (file, args, opts) => {
        if (file === "docker" && args[0] === "compose" && args.includes("config") && args.includes("json")) {
            const cwd = path.resolve(opts?.cwd ?? "");
            for (const [dir, config] of Object.entries(configs)) {
                if (path.resolve(dir) === cwd) {
                    return { stdout: JSON.stringify(config), stderr: "", code: 0, signal: null };
                }
            }
            const projectName = path.basename(cwd);
            return { stdout: JSON.stringify({ name: projectName, volumes: {}, services: {} }), stderr: "", code: 0, signal: null };
        }
        void harness;
        return { stdout: "", stderr: "unexpected command: " + file + " " + args.join(" "), code: 1, signal: null };
    });
}

function peerSession(peerNodeId = "node-remote", userID = 0) {
    return {
        id: "peer:" + peerNodeId,
        peerNodeId,
        endpoint: "",
        userID,
        peerAuthorized: true,
        isConnected: () => true,
        onTerminalWrite() {},
        onTerminalExit() {},
    };
}

function browserSession() {
    return {
        id: "browser-1",
        endpoint: "",
        userID: 1,
        isConnected: () => true,
        onTerminalWrite() {},
        onTerminalExit() {},
    };
}

async function invoke(runtime: unknown, session: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    const reply = vi.fn();
    const context = { runtime, session } as unknown as RpcContext;
    await migrationHandlers[MIGRATION_RESTORE_EVENT](context, args, reply as unknown as RpcReply);
    return reply.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe("migrationRestore peer handler", () => {
    it("derives the snapshot owner from the peer session and restores the staged snapshot as a new stack", async () => {
        const snapshotId = "20260101-120000-abcd";
        const harness = makeHarness();
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": "services: {}\n" });

        // A spoofed extra argument must never override the peer session owner.
        const reply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            undefined,
            { env: { IMPILA_NOOP: "1" } },
            "node-other",
        ]);
        expect(reply).toEqual({ ok: true, stackName: "web" });
        expect(await fsAsync.readFile(path.join(stacksDir, "web", "compose.yaml"), "utf8")).toBe("services: {}\n");
        expect(harness.runtime.sendStackList).toHaveBeenCalled();
        expect(await fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId)).catch(() => null)).toBeNull();
    });

    it("forwards the optional start flag and starts the restored stack", async () => {
        const snapshotId = "20260101-120001-abcd";
        const harness = makeHarness();
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": "services: {}\n" });
        const restoredStack: FakeStack = { name: "web", start: vi.fn(async () => 0) };
        let calls = 0;
        harness.runtime.stackService.getStack.mockImplementation(async (name: string) => {
            calls += 1;
            if (calls === 1) {
                throw new Error("Stack not found");
            }
            if (name === "web") {
                return restoredStack;
            }
            throw new Error("Stack not found");
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), ["web", snapshotId, true]);
        expect(reply).toEqual({ ok: true, stackName: "web" });
        expect(restoredStack.start).toHaveBeenCalledTimes(1);
        // The staged snapshot is removed on the target even after a successful restore.
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });

    it("rejects browser sessions and sessions without a peer node id", async () => {
        const snapshotId = "20260101-120002-abcd";
        const harness = makeHarness();
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": "services: {}\n" });

        const browserReply = await invoke(harness.runtime, browserSession(), ["web", snapshotId, false]);
        expect(browserReply).toMatchObject({ ok: false, msg: expect.stringMatching(/peer tunnel/i) });
        const malformed = peerSession("node-remote");
        delete (malformed as { peerNodeId?: string }).peerNodeId;
        const malformedReply = await invoke(harness.runtime, malformed, ["web", snapshotId, false]);
        expect(malformedReply).toMatchObject({ ok: false, msg: expect.stringMatching(/calling peer node/i) });
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
    });

    it("validates arguments and maps restore errors to { ok: false, msg }", async () => {
        const snapshotId = "20260101-120003-abcd";
        const harness = makeHarness();
        const session = peerSession("node-remote");

        expect(await invoke(harness.runtime, session, ["Bad Name", snapshotId, false])).toMatchObject({
            ok: false,
            started: false,
            msg: "Invalid stack name",
        });
        expect(await invoke(harness.runtime, session, ["web", "../bad", false])).toMatchObject({
            ok: false,
            msg: "Invalid snapshot id",
        });
        expect(await invoke(harness.runtime, session, ["web", snapshotId, "yes"])).toMatchObject({
            ok: false,
            msg: "start must be a boolean",
        });
        expect(await invoke(harness.runtime, session, ["web", snapshotId, false])).toMatchObject({
            ok: false,
            msg: expect.stringMatching(/does not exist/i),
        });

        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": "services: {}\n" });
        harness.stacks.set("web", { name: "web", start: vi.fn(async () => 0) });
        expect(await invoke(harness.runtime, session, ["web", snapshotId, false])).toMatchObject({
            ok: false,
            msg: "Stack already exists",
        });
        // A failed restore still removes the staged snapshot on the target.
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });

    it("removes the target stack and staged snapshot when starting the restored stack fails", async () => {
        const snapshotId = "20260101-120004-abcd";
        const harness = makeHarness();
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": "services: {}\n" });
        const failingStack: FakeStack = {
            name: "web",
            start: vi.fn(async () => {
                throw new Error("start boom");
            }),
        };
        let calls = 0;
        harness.runtime.stackService.getStack.mockImplementation(async (name: string) => {
            calls += 1;
            if (calls === 1) {
                throw new Error("Stack not found");
            }
            if (name === "web") {
                return failingStack;
            }
            throw new Error("Stack not found");
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), ["web", snapshotId, true]);
        expect(reply).toMatchObject({ ok: false, started: true, msg: expect.stringMatching(/failed to start: start boom/) });
        expect(failingStack.start).toHaveBeenCalledTimes(1);
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });
    it("rewrites the restored compose file with the optional 4th portRemap before validation", async () => {
        const snapshotId = "20260101-120005-abcd";
        const harness = makeHarness();
        const compose = ["services:", "  app:", "    image: nginx", "    # keep comment", "    ports:", '      - "8080:80"', ""].join("\n");
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": compose });
        const other = addRunningLocalStack(harness, "other", "8080");
        runCommandMock.mockImplementation(async (file, args, opts) => {
            if (file === "docker" && args[0] === "compose" && args.includes("config") && args.includes("json")) {
                const cwd = path.resolve(opts?.cwd ?? "");
                if (cwd === path.resolve(path.join(stacksDir, "web"))) {
                    return {
                        stdout: JSON.stringify({
                            name: "web",
                            volumes: {},
                            services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
                        }),
                        stderr: "",
                        code: 0,
                        signal: null,
                    };
                }
                if (cwd === path.resolve(other.stackPath)) {
                    return {
                        stdout: JSON.stringify({ name: "other", volumes: {}, services: other.services }),
                        stderr: "",
                        code: 0,
                        signal: null,
                    };
                }
            }
            return { stdout: "", stderr: "unexpected", code: 1, signal: null };
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(reply).toEqual({ ok: true, stackName: "web" });
        const restored = await fsAsync.readFile(path.join(stacksDir, "web", "compose.yaml"), "utf8");
        expect(restored).toContain("9090:80");
        expect(restored).toContain("# keep comment");
        expect(restored).not.toContain("8080:80");
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });

    it("rejects an unresolved active conflict and a remap that introduces a new collision", async () => {
        const harness = makeHarness();
        const other = addRunningLocalStack(harness, "other", "8080");
        const snapshotId = "20260101-120006-abcd";
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "8080:80"\n',
        });
        composeConfigMock(harness, {
            [path.join(stacksDir, "web")]: {
                name: "web",
                volumes: {},
                services: { app: { ports: [{ target: 80, published: "8080", protocol: "tcp" }] } },
            },
            [other.stackPath]: { name: "other", volumes: {}, services: other.services },
        });

        const conflictReply = await invoke(harness.runtime, peerSession("node-remote"), ["web", snapshotId, false]);
        expect(conflictReply).toMatchObject({
            ok: false,
            msg: expect.stringMatching(/Port conflict on the target node: .*8080.*running stack 'other'/),
        });
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();

        // A remap that moves the port onto another running stack is rejected before rewriting.
        const collisionSnapshotId = "20260101-120007-abcd";
        const collisionHarness = makeHarness();
        const busy = addRunningLocalStack(collisionHarness, "busy", "9090");
        await writeStagedSnapshot("node-remote", "web", collisionSnapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "8080:80"\n',
        });
        composeConfigMock(collisionHarness, {
            [busy.stackPath]: { name: "busy", volumes: {}, services: busy.services },
        });
        const remapReply = await invoke(collisionHarness.runtime, peerSession("node-remote"), [
            "web",
            collisionSnapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(remapReply).toMatchObject({
            ok: false,
            msg: expect.stringMatching(/portRemap for service 'app' host port 9090 conflicts with running stack 'busy'/),
        });
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", collisionSnapshotId))).rejects.toThrow();
    });

    it("rejects variable-driven remaps and malformed 4th arguments while cleaning up", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120008-abcd";
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "${PORT}:80"\n',
        });
        const variableReply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(variableReply).toMatchObject({ ok: false, started: false, msg: expect.stringMatching(/compose variable/) });
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();

        const badSnapshotId = "20260101-120009-abcd";
        await writeStagedSnapshot("node-remote", "web", badSnapshotId, { "compose.yaml": "services: {}\n" });
        const badReply = await invoke(harness.runtime, peerSession("node-remote"), ["web", badSnapshotId, false, "not-an-array"]);
        expect(badReply).toMatchObject({ ok: false, started: false, msg: expect.stringMatching(/portRemap must be an array/) });
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", badSnapshotId))).rejects.toThrow();
    });
    it("rewrites the restored .env for variable-driven remaps and creates .env for defaults", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120010-abcd";
        const compose = ["services:", "  app:", "    ports:", '      - "${IMPILA_TARGET_VAR}:80"', ""].join("\n");
        const envContent = "# keep me\nIMPILA_TARGET_VAR=8080\n";
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": compose,
            ".env": envContent,
        });
        const targetDir = path.join(stacksDir, "web");
        runCommandMock.mockImplementation(async (file, args, opts) => {
            if (file === "docker" && args[0] === "compose" && args.includes("config") && args.includes("json")) {
                const cwd = path.resolve(opts?.cwd ?? "");
                if (cwd === path.resolve(targetDir)) {
                    return {
                        stdout: JSON.stringify({
                            name: "web",
                            volumes: {},
                            services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
                        }),
                        stderr: "",
                        code: 0,
                        signal: null,
                    };
                }
                return {
                    stdout: JSON.stringify({ name: path.basename(cwd), volumes: {}, services: {} }),
                    stderr: "",
                    code: 0,
                    signal: null,
                };
            }
            return { stdout: "", stderr: "unexpected", code: 1, signal: null };
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(reply).toEqual({ ok: true, stackName: "web" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(compose);
        expect(await fsAsync.readFile(path.join(targetDir, ".env"), "utf8")).toBe("# keep me\nIMPILA_TARGET_VAR=9090\n");

        const defaultHarness = makeHarness();
        const defaultSnapshotId = "20260101-120011-abcd";
        const defaultCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_TARGET_DEFAULT:-8080}:80"', ""].join("\n");
        await writeStagedSnapshot("node-remote", "defaulted", defaultSnapshotId, { "compose.yaml": defaultCompose });
        const defaultTargetDir = path.join(stacksDir, "defaulted");
        runCommandMock.mockImplementation(async (file, args, opts) => {
            if (file === "docker" && args[0] === "compose" && args.includes("config") && args.includes("json")) {
                return {
                    stdout: JSON.stringify({
                        name: path.basename(opts?.cwd ?? "web"),
                        volumes: {},
                        services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
                    }),
                    stderr: "",
                    code: 0,
                    signal: null,
                };
            }
            return { stdout: "", stderr: "unexpected", code: 1, signal: null };
        });
        const created = await invoke(defaultHarness.runtime, peerSession("node-remote"), [
            "defaulted",
            defaultSnapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(created).toEqual({ ok: true, stackName: "defaulted" });
        expect(await fsAsync.readFile(path.join(defaultTargetDir, "compose.yaml"), "utf8")).toBe(defaultCompose);
        expect(await fsAsync.readFile(path.join(defaultTargetDir, ".env"), "utf8")).toBe("IMPILA_TARGET_DEFAULT=9090\n");
    });

    it("resolves the restored variable from the carried source environment, not the target global.env", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120013-abcd";
        const compose = ["services:", "  app:", "    ports:", '      - "${IMPILA_CARRIED_PORT}:80"', ""].join("\n");
        await writeStagedSnapshot("node-remote", "web", snapshotId, { "compose.yaml": compose });
        // A different value in the target global.env must not change how the source binding resolves.
        await fsAsync.writeFile(path.join(stacksDir, "global.env"), "IMPILA_CARRIED_PORT=7070\n", "utf8");
        const targetDir = path.join(stacksDir, "web");
        composeConfigMock(harness, {
            [targetDir]: {
                name: "web",
                volumes: {},
                services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
            },
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            { env: { IMPILA_CARRIED_PORT: "8080" } },
        ]);
        expect(reply).toEqual({ ok: true, stackName: "web" });
        expect(await fsAsync.readFile(path.join(targetDir, ".env"), "utf8")).toBe("IMPILA_CARRIED_PORT=9090\n");
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(compose);
    });

    it("does not resolve source bindings from the target global.env", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120014-abcd";
        await fsAsync.writeFile(path.join(stacksDir, "global.env"), "IMPILA_TARGET_GLOBAL_ONLY=8080\n", "utf8");
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "${IMPILA_TARGET_GLOBAL_ONLY}:80"\n',
        });

        const reply = await invoke(harness.runtime, peerSession("node-remote"), [
            "web",
            snapshotId,
            false,
            [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        ]);
        expect(reply).toMatchObject({ ok: false, started: false, msg: expect.stringMatching(/compose variable/) });
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });

    it("rejects a carried source variable locked by the target process environment", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120015-abcd";
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "${IMPILA_CARRIED_LOCKED}:80"\n',
        });
        process.env.IMPILA_CARRIED_LOCKED = "8080";
        try {
            const reply = await invoke(harness.runtime, peerSession("node-remote"), [
                "web",
                snapshotId,
                false,
                [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
                { env: { IMPILA_CARRIED_LOCKED: "8080" } },
            ]);
            expect(reply).toMatchObject({
                ok: false,
                started: false,
                msg: expect.stringMatching(/compose variable 'IMPILA_CARRIED_LOCKED'.*locked in the server process environment/),
            });
            await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
            await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
        } finally {
            delete process.env.IMPILA_CARRIED_LOCKED;
        }
    });

    it("rejects malformed carried environment arguments while cleaning up", async () => {
        const cases: Array<{ value: unknown; pattern: RegExp }> = [
            { value: "not-an-object", pattern: /port remap environment must be a plain object/ },
            { value: [], pattern: /port remap environment must be a plain object/ },
            { value: { env: { "1BAD": "1" } }, pattern: /Invalid variable name in port remap environment: '1BAD'/ },
            { value: { env: { GOOD: 123 } }, pattern: /Invalid value for variable 'GOOD' in port remap environment/ },
            { value: { env: { GOOD: "x".repeat(4097) } }, pattern: /Invalid value for variable 'GOOD' in port remap environment/ },
            {
                value: { env: Object.fromEntries(Array.from({ length: 201 }, (_v, i) => ["VAR_" + i, "1"])) },
                pattern: /port remap environment accepts at most 200 variables/,
            },
            { value: { env: {}, extra: "x" }, pattern: /Unknown field 'extra' in port remap environment argument/ },
        ];
        let index = 0;
        for (const item of cases) {
            index += 1;
            const harness = makeHarness();
            const snapshotId = "20260101-121" + String(index).padStart(3, "0") + "-abcd";
            await writeStagedSnapshot("node-remote", "web", snapshotId, {
                "compose.yaml": 'services:\n  app:\n    ports:\n      - "${PORT}:80"\n',
            });
            const reply = await invoke(harness.runtime, peerSession("node-remote"), [
                "web",
                snapshotId,
                false,
                [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
                item.value,
            ]);
            expect(reply).toMatchObject({ ok: false, started: false, msg: expect.stringMatching(item.pattern) });
            await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
        }
    });

    it("refuses a variable remap locked by the target process environment and cleans up", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120012-abcd";
        await writeStagedSnapshot("node-remote", "web", snapshotId, {
            "compose.yaml": 'services:\n  app:\n    ports:\n      - "${IMPILA_LOCKED_PORT}:80"\n',
            ".env": "IMPILA_LOCKED_PORT=8080\n",
        });
        process.env.IMPILA_LOCKED_PORT = "8080";
        try {
            const reply = await invoke(harness.runtime, peerSession("node-remote"), [
                "web",
                snapshotId,
                false,
                [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            ]);
            expect(reply).toMatchObject({
                ok: false,
                msg: expect.stringMatching(/compose variable 'IMPILA_LOCKED_PORT'.*locked in the server process environment/),
            });
            await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
            await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
        } finally {
            delete process.env.IMPILA_LOCKED_PORT;
        }
    });
});
