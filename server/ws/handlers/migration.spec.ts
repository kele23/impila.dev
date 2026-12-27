import { createHash } from "node:crypto";
import { promises as fsAsync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    const runtime = {
        config: { stacksDir, backupDir },
        sendStackList: vi.fn(async () => {}),
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = stacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
        },
    };
    return { runtime, stacks };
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
        const reply = await invoke(harness.runtime, peerSession("node-remote"), ["web", snapshotId, false, "node-other"]);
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
        expect(reply).toMatchObject({ ok: false, msg: expect.stringMatching(/failed to start: start boom/) });
        expect(failingStack.start).toHaveBeenCalledTimes(1);
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(backupDir, "node-remote", "web", snapshotId))).rejects.toThrow();
    });
});
