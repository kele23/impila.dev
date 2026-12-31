import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import type { SnapshotSummary } from "./snapshot-types";
import { MIGRATION_RESTORE_EVENT, MOVE_PROGRESS_EVENT, SnapshotError } from "./snapshot-types";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "../../common/log-rotation";
import { createStackSnapshot, deleteStackSnapshot } from "./snapshots";
import { runCommand } from "./commands";
import { MAX_STACK_DATA_BYTES, moveStack, StackMoveError, type MoveStackInput } from "./stack-move";
import { assertRemoteSourceHasNoGatewayRoutes, prepareGatewayMove } from "./gateway-move";
import type { TerminalSink } from "./terminals";

const alertMocks = vi.hoisted(() => ({ notifyGatewayMoveIssue: vi.fn() }));

vi.mock("./ops-alerts", () => ({ notifyGatewayMoveIssue: alertMocks.notifyGatewayMoveIssue }));
vi.mock("./snapshots", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./snapshots")>();
    return { ...actual, createStackSnapshot: vi.fn(), deleteStackSnapshot: vi.fn() };
});
vi.mock("./commands", () => ({ runCommand: vi.fn() }));

const createStackSnapshotMock = vi.mocked(createStackSnapshot);
const deleteStackSnapshotMock = vi.mocked(deleteStackSnapshot);
const runCommandMock = vi.mocked(runCommand);

beforeEach(() => {
    alertMocks.notifyGatewayMoveIssue.mockReset();
    alertMocks.notifyGatewayMoveIssue.mockResolvedValue(undefined);
    createStackSnapshotMock.mockReset();
    deleteStackSnapshotMock.mockReset();
    deleteStackSnapshotMock.mockResolvedValue(undefined);
    runCommandMock.mockReset();
    runCommandMock.mockResolvedValue({ stdout: "", stderr: "unavailable", code: 1, signal: null });
});

interface FakeStack {
    isManagedByDockge: boolean;
    getOperation: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    name?: string;
    path?: string;
    status?: number;
    getComposeOptions?: () => string[];
    composeYAML?: string;
}

function makeStack(overrides: Partial<FakeStack> = {}): FakeStack {
    return {
        isManagedByDockge: true,
        getOperation: vi.fn(() => null),
        start: vi.fn(async () => 0),
        stop: vi.fn(async () => 0),
        delete: vi.fn(async () => 0),
        ...overrides,
    };
}

function peerRow(nodeId: string, name: string, scopes = ["read", "write", "admin"], capabilities: string[] = []): PeerRow {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id: 1,
        node_id: nodeId,
        name,
        url: "http://" + nodeId + ":5001",
        addresses: "[]",
        ed_public_key: "ed",
        x_public_key: "x",
        scopes: JSON.stringify(scopes),
        remote_version: null,
        remote_name: name,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(capabilities),
        gateway_data: null,
        created_at: now,
        updated_at: now,
    };
}

const sink = {
    id: "session-1",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
} satisfies TerminalSink;

function setup(peerHandler: (endpoint: string, event: string, args: unknown[]) => Promise<Record<string, unknown>>) {
    const localStacks = new Map<string, FakeStack>();
    const rows = new Map<string, PeerRow>();
    const statuses = new Map<string, string>();
    const events: Array<{ endpoint: string; event: string; args: unknown[] }> = [];
    const sessions = new Map<string, { userID: number; endpoint: string; sendAgentEvent: ReturnType<typeof vi.fn> }>();
    const runtime = {
        authz: {
            requireStackAccess: vi.fn(),
            getStackTags: vi.fn(() => ["media"]),
            requireStackCreate: vi.fn(),
            findActiveUser: vi.fn(() => ({ id: 7, role: "admin" })),
            canViewStack: vi.fn(() => true),
        },
        config: { stacksDir: "/virtual/stacks" },
        sessions,
        nodeIdentity: {
            getLocalInfo: () => ({ nodeId: "node-a", name: "Node A", url: null, fingerprint: "fp" }),
        },
        peers: {
            get: (nodeId: string) => rows.get(nodeId),
        },
        peerManager: {
            hasPeer: (nodeId: string) => rows.has(nodeId),
            getStatus: (nodeId: string) => statuses.get(nodeId) ?? "offline",
            call: vi.fn((endpoint: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
                events.push({ endpoint, event, args });
                void peerHandler(endpoint, event, args).then((reply) => onReply([reply]));
            }),
        },
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = localStacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
            getStackList: vi.fn(async () => localStacks),
        },
        fileService: {
            listDir: vi.fn(),
            read: vi.fn(),
            importStack: vi.fn(),
            removeStackDir: vi.fn(),
            listStackDataDir: vi.fn(),
            readStackDataChunk: vi.fn(),
            writeStackDataChunk: vi.fn(),
            ensureStackDataDir: vi.fn(),
        },
        sendStackList: vi.fn(async () => {}),
        accessControl: {
            setStackTagsInternal: vi.fn(),
            clearStackTags: vi.fn(),
        },
    };
    return { runtime, runtimeTyped: runtime as unknown as Runtime, localStacks, rows, statuses, events, sessions };
}

const INPUT: MoveStackInput = { stackName: "web", source: "", target: "node-b" };

function runningPort(stackName: string, hostPort: string, running = true) {
    const [startText, endText] = hostPort.split("-");
    return {
        stackName,
        service: "api",
        protocol: "tcp",
        hostIp: null,
        hostStart: Number(startText),
        hostEnd: Number(endText ?? startText),
        hostPort,
        running,
    };
}

function snapshotSummary(snapshotId = "20260101-120000-abcd"): SnapshotSummary {
    return {
        snapshotId,
        stackName: "web",
        createdAt: "2026-01-01T00:00:00.000Z",
        sizeBytes: 100,
        nodeId: "node-a",
        impilaVersion: "1.5.0",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };
}

describe("moveStack", () => {
    it("moves a local stack to a paired node: stop, import/start, delete, migrate tags", async () => {
        const localStack = makeStack();
        const calls: string[] = [];
        const harness = setup(async (endpoint, event, args) => {
            calls.push(endpoint + ":" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "importStack") {
                expect(args[0]).toBe("web");
                expect(args[1]).toEqual({
                    "compose.yaml": "services:\n  app:\n    image: nginx\n",
                    ".env": "A=1\n",
                });
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: 32, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: 4, mtimeMs: 1 },
                { name: LOG_ROTATION_OVERRIDE_FILENAME, isDirectory: false, size: 48, mtimeMs: 1 },
                { name: LOG_ROTATION_TEMP_PREFIX + "123-1", isDirectory: false, size: 12, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === "compose.yaml" ? "services:\n  app:\n    image: nginx\n" : "A=1\n",
            size: 32,
            mtimeMs: 1,
        }));

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(harness.runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "web", "manage");
        expect(harness.runtime.authz.requireStackCreate).toHaveBeenCalledWith(7, "node-b", ["media"]);
        expect(calls).toEqual(["node-b:getStack", "node-b:importStack"]);
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
        expect(localStack.stop.mock.invocationCallOrder[0]).toBeLessThan(localStack.delete.mock.invocationCallOrder[0]);
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "node-b", "web", ["media"]);
        expect(harness.runtime.accessControl.clearStackTags).toHaveBeenCalledWith("", "web");
    });

    it("moves a peer stack to the local node: remote stop/delete, local import/start", async () => {
        const targetStack = makeStack();
        const harness = setup(async (endpoint, event) => {
            expect(endpoint).toBe("node-a");
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "listStackDir") {
                return { ok: true, entries: [{ name: "compose.yaml", isDirectory: false, size: 10, mtimeMs: 1 }], truncated: false };
            }
            if (event === "readStackFile") {
                return { ok: true, content: "services: {}\n", size: 14, mtimeMs: 1 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A"));
        harness.statuses.set("node-a", "online");
        harness.runtime.fileService.importStack.mockImplementation(async () => {
            harness.localStacks.set("web", targetStack);
        });

        const result = await moveStack(harness.runtimeTyped, sink, 7, { stackName: "web", source: "node-a", target: "" });
        expect(result).toEqual({ stackName: "web", source: "node-a", target: "" });
        expect(harness.events.map((call) => call.event)).toEqual(["getStack", "listStackDir", "readStackFile", "stopStack", "deleteStack"]);
        expect(harness.runtime.fileService.importStack).toHaveBeenCalledWith("web", { "compose.yaml": "services: {}\n" }, { userId: 7 });
        expect(targetStack.start).toHaveBeenCalledTimes(1);
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "", "web", ["media"]);
        expect(harness.runtime.accessControl.clearStackTags).toHaveBeenCalledWith("node-a", "web");
    });

    it("attributes a system move to the system actor consistently: null file actor, tags and snapshot", async () => {
        const targetStack = makeStack();
        const harness = setup(async (endpoint, event) => {
            expect(endpoint).toBe("node-a");
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "listStackDir") {
                return { ok: true, entries: [{ name: "compose.yaml", isDirectory: false, size: 10, mtimeMs: 1 }], truncated: false };
            }
            if (event === "readStackFile") {
                return { ok: true, content: "services: {}\n", size: 14, mtimeMs: 1 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A"));
        harness.statuses.set("node-a", "online");
        harness.runtime.fileService.importStack.mockImplementation(async () => {
            harness.localStacks.set("web", targetStack);
        });

        const result = await moveStack(harness.runtimeTyped, sink, null, { stackName: "web", source: "node-a", target: "" });
        expect(result).toEqual({ stackName: "web", source: "node-a", target: "" });
        expect(harness.runtime.fileService.importStack).toHaveBeenCalledWith("web", { "compose.yaml": "services: {}\n" }, { userId: null });
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(null, "", "web", ["media"]);
        expect(harness.runtime.authz.requireStackAccess).not.toHaveBeenCalled();
        expect(harness.runtime.authz.requireStackCreate).not.toHaveBeenCalled();
    });

    it("restarts the source when starting on the target fails", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "importStack") {
                return { ok: false, message: "compose up failed" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", isDirectory: false, size: 10, mtimeMs: 1 }],
            truncated: false,
        });
        harness.runtime.fileService.read.mockResolvedValue({ content: "services: {}\n", size: 14, mtimeMs: 1 });
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Failed to start the stack on the target node: compose up failed/,
        );
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.start).toHaveBeenCalledTimes(1);
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
    });

    it("rejects moves before stopping when authz, preflight or the target check fails", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) =>
            event === "getStack" ? { ok: false, msg: "Stack not found" } : { ok: false, msg: "unexpected event" },
        );
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");

        harness.runtime.authz.requireStackAccess.mockImplementationOnce(() => {
            throw new Error("You do not have access to this stack.");
        });
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/access/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.authz.requireStackAccess.mockReset();
        harness.runtime.authz.requireStackCreate.mockImplementationOnce(() => {
            throw new Error("You cannot create stacks with these tags.");
        });
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/create/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.authz.requireStackCreate.mockReset();
        harness.runtime.fileService.listDir.mockResolvedValue({ entries: [], truncated: true });
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/too many entries/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", isDirectory: false, size: 10, mtimeMs: 1 }],
            truncated: false,
        });
        harness.runtime.fileService.read.mockRejectedValue(new Error("binary"));
        await expect(moveStack(harness.runtimeTyped, sink, 17, INPUT)).rejects.toThrow(/Failed to read compose.yaml/);
        expect(localStack.stop).not.toHaveBeenCalled();

        // A peer without the admin scope cannot be used as either endpoint.
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write"]));
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/admin scope/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "offline");
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/offline/);
        expect(localStack.stop).not.toHaveBeenCalled();
    });

    it("rejects target collisions and source operations, and rejects same-node moves", async () => {
        const localStack = makeStack({ getOperation: vi.fn(() => ({ status: "running" })) });
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            return { ok: false, msg: "unexpected" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/operation is already running/);
        await expect(moveStack(harness.runtimeTyped, sink, 7, { stackName: "web", source: "", target: "" })).rejects.toThrow(
            /must be different/,
        );
        await expect(moveStack(harness.runtimeTyped, sink, 7, { stackName: "../evil", source: "", target: "node-b" })).rejects.toThrow(
            StackMoveError,
        );

        // Target already has the stack.
        const harness2 = setup(async () => ({ ok: true, stack: { isManagedByDockge: true, operation: null } }));
        harness2.localStacks.set("web", makeStack());
        harness2.rows.set("node-b", peerRow("node-b", "Node B"));
        harness2.statuses.set("node-b", "online");
        harness2.runtime.fileService.listDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", isDirectory: false, size: 10, mtimeMs: 1 }],
            truncated: false,
        });
        harness2.runtime.fileService.read.mockResolvedValue({ content: "services: {}\n", size: 14, mtimeMs: 1 });
        await expect(moveStack(harness2.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/already has a stack/);
        expect(harness2.localStacks.get("web")?.stop).not.toHaveBeenCalled();
    });

    it("streams local stack data to a paired node when copyData is enabled", async () => {
        const localStack = makeStack();
        const writes: Array<{ rel: string; offset: number; data: string }> = [];
        const calls: string[] = [];
        const harness = setup(async (endpoint, event, args) => {
            calls.push(endpoint + ":" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "importStackFiles") {
                expect(args[0]).toBe("web");
                expect(args[1]).toEqual({ "compose.yaml": "services: {}\n" });
                expect(args[2]).toEqual(["data", "empty"]);
                return { ok: true };
            }
            if (event === "writeStackDataChunk") {
                writes.push({ rel: args[1] as string, offset: args[2] as number, data: args[3] as string });
                return { ok: true };
            }
            if (event === "startImportedStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listStackDataDir.mockImplementation(async (_name: string, subPath: string) => {
            if (subPath === "") {
                return {
                    entries: [
                        { name: "data", type: "directory", size: 0 },
                        { name: "empty", type: "directory", size: 0 },
                        { name: "compose.yaml", type: "file", size: 14 },
                        { name: "notes.bin", type: "file", size: 5 },
                    ],
                    truncated: false,
                };
            }
            if (subPath === "data") {
                return { entries: [{ name: "db.bin", type: "file", size: 5 }], truncated: false };
            }
            return { entries: [], truncated: false };
        });
        harness.runtime.fileService.read.mockResolvedValue({ content: "services: {}\n", size: 14, mtimeMs: 1 });
        harness.runtime.fileService.readStackDataChunk.mockImplementation(
            async (_name: string, rel: string, offset: number, length: number) => ({
                data: Buffer.from(rel === "data/db.bin" ? "world" : "hello").subarray(offset, offset + length),
                size: 5,
            }),
        );

        const result = await moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(calls).toEqual([
            "node-b:getStack",
            "node-b:importStackFiles",
            "node-b:writeStackDataChunk",
            "node-b:writeStackDataChunk",
            "node-b:startImportedStack",
        ]);
        expect(writes).toEqual([
            { rel: "data/db.bin", offset: 0, data: Buffer.from("world").toString("base64") },
            { rel: "notes.bin", offset: 0, data: Buffer.from("hello").toString("base64") },
        ]);
        expect(harness.runtime.fileService.read).toHaveBeenCalledWith("web", "compose.yaml");
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("cleans up the partial target copy and restarts the source when data streaming fails", async () => {
        const localStack = makeStack();
        const calls: string[] = [];
        let writes = 0;
        const harness = setup(async (_endpoint, event) => {
            calls.push(event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "importStackFiles") {
                return { ok: true };
            }
            if (event === "writeStackDataChunk") {
                writes += 1;
                return writes === 1 ? { ok: true } : { ok: false, message: "disk full" };
            }
            if (event === "removeImportedStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", type: "file", size: 14 },
                { name: "a.bin", type: "file", size: 1 },
                { name: "b.bin", type: "file", size: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockResolvedValue({ content: "services: {}\n", size: 14, mtimeMs: 1 });
        harness.runtime.fileService.readStackDataChunk.mockResolvedValue({ data: Buffer.from("x"), size: 1 });

        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(
            /Failed to copy the stack to the target node: Failed to write b\.bin on the target node: disk full\. The source stack was restarted\./,
        );
        expect(calls).toEqual(["getStack", "importStackFiles", "writeStackDataChunk", "writeStackDataChunk", "removeImportedStack"]);
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.start).toHaveBeenCalledTimes(1);
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
    });

    it("streams data from a paired source into the local target when copyData is enabled", async () => {
        const targetStack = makeStack();
        const harness = setup(async (endpoint, event, args) => {
            expect(endpoint).toBe("node-a");
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "listStackDataDir") {
                if (args[1] === "") {
                    return {
                        ok: true,
                        entries: [
                            { name: "data", type: "directory", size: 0 },
                            { name: "compose.yaml", type: "file", size: 14 },
                        ],
                        truncated: false,
                    };
                }
                return { ok: true, entries: [{ name: "db.bin", type: "file", size: 5 }], truncated: false };
            }
            if (event === "readStackFile") {
                return { ok: true, content: "services: {}\n", size: 14, mtimeMs: 1 };
            }
            if (event === "readStackDataChunk") {
                expect(args[2]).toBe(0);
                expect(args[3]).toBe(5);
                return { ok: true, data: Buffer.from("hello").toString("base64"), size: 5 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A"));
        harness.statuses.set("node-a", "online");
        harness.runtime.fileService.importStack.mockImplementation(async () => {
            harness.localStacks.set("web", targetStack);
        });
        harness.runtime.fileService.ensureStackDataDir.mockResolvedValue(undefined);
        harness.runtime.fileService.writeStackDataChunk.mockResolvedValue({ size: 5 });

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            stackName: "web",
            source: "node-a",
            target: "",
            copyData: true,
        });
        expect(result).toEqual({ stackName: "web", source: "node-a", target: "" });
        expect(harness.runtime.fileService.importStack).toHaveBeenCalledWith("web", { "compose.yaml": "services: {}\n" }, { userId: 7 });
        expect(harness.runtime.fileService.ensureStackDataDir).toHaveBeenCalledWith("web", "data");
        expect(harness.runtime.fileService.writeStackDataChunk).toHaveBeenCalledWith("web", "data/db.bin", 0, Buffer.from("hello"));
        expect(targetStack.start).toHaveBeenCalledTimes(1);
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "", "web", ["media"]);
        expect(harness.runtime.accessControl.clearStackTags).toHaveBeenCalledWith("node-a", "web");
    });

    it("rejects unsafe or oversized source data before stopping when copyData is enabled", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) =>
            event === "getStack" ? { ok: false, msg: "Stack not found" } : { ok: false, msg: "unexpected event" },
        );
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: "yes" })).rejects.toThrow(/copyData must be a boolean/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", type: "file", size: 14 },
                { name: "link", type: "symlink", size: 0 },
            ],
            truncated: false,
        });
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(/symbolic link/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", type: "file", size: 14 },
                { name: "big.bin", type: "file", size: MAX_STACK_DATA_BYTES + 1 },
            ],
            truncated: false,
        });
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(/too large to copy/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listStackDataDir.mockResolvedValue({ entries: [], truncated: true });
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(/too many entries/);
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", type: "file", size: 14 }],
            truncated: false,
        });
        harness.runtime.fileService.read.mockRejectedValue(
            Object.assign(new Error("Binary files cannot be edited here"), { code: "binary" }),
        );
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(
            /plain text files under the 256 KiB source limit/,
        );
        expect(localStack.stop).not.toHaveBeenCalled();

        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", type: "file", size: 14 },
                { name: "fifo", type: "other", size: 0 },
            ],
            truncated: false,
        });
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, copyData: true })).rejects.toThrow(/unsupported file type/);
        expect(localStack.stop).not.toHaveBeenCalled();
    });

    it("moves a local stack to a move-v2 target: capture to the target store, restore remotely, migrate tags and delete the source", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                expect(args).toEqual(["web", "20260101-120000-abcd", true]);
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2"]));
        harness.statuses.set("node-b", "online");
        const sendAgentEvent = vi.fn();
        harness.sessions.set("browser-1", { userID: 7, endpoint: "node-peer", sendAgentEvent });
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onProgress?.("starting");
            input.onProgress?.("stopping");
            input.onProgress?.("capturing");
            input.onProgress?.("uploading");
            input.onProgress?.("finalizing");
            input.onProgress?.("restarting");
            return snapshotSummary();
        });

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(createStackSnapshotMock).toHaveBeenCalledWith(
            harness.runtimeTyped,
            sink,
            { userId: 7, endpoint: "" },
            expect.objectContaining({ stackName: "web", target: "node-b", lock: false, onProgress: expect.any(Function) }),
        );
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", MIGRATION_RESTORE_EVENT]);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.start).not.toHaveBeenCalled();
        expect(localStack.delete).toHaveBeenCalledTimes(1);
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "node-b", "web", ["media"]);
        expect(harness.runtime.accessControl.clearStackTags).toHaveBeenCalledWith("", "web");
        // The target migrationRestore handler owns staged-snapshot cleanup.
        expect(deleteStackSnapshotMock).not.toHaveBeenCalled();
        const progress = sendAgentEvent.mock.calls
            .filter((call) => call[0] === MOVE_PROGRESS_EVENT)
            .map((call) => call[1] as { ok: boolean; endpoint: string; progress: { stackName: string; phase: string } });
        expect(progress.every((entry) => entry.ok === true && entry.endpoint === "" && entry.progress.stackName === "web")).toBe(true);
        expect(progress.map((entry) => entry.progress.phase)).toEqual([
            "preflight",
            "stopping",
            "capturing",
            "uploading",
            "finalizing",
            "finalizing",
            "restoring",
            "starting-target",
            "deleting-source",
            "done",
        ]);
        expect(harness.runtime.authz.canViewStack).toHaveBeenCalledWith({ id: 7, role: "admin" }, "", "web");
    });

    it("attributes a system v2 move to the system actor consistently: null snapshot actor and tags", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        const result = await moveStack(harness.runtimeTyped, sink, null, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(createStackSnapshotMock).toHaveBeenCalledWith(
            harness.runtimeTyped,
            sink,
            { userId: null, endpoint: "" },
            expect.objectContaining({ stackName: "web", target: "node-b", lock: false }),
        );
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(null, "node-b", "web", ["media"]);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
        expect(harness.runtime.authz.requireStackAccess).not.toHaveBeenCalled();
        expect(harness.runtime.authz.requireStackCreate).not.toHaveBeenCalled();
    });

    it("clones locally with keepSource: keeps the source and its tags but still migrates target tags and cleans up", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        const sendAgentEvent = vi.fn();
        harness.sessions.set("browser-1", { userID: 7, endpoint: "", sendAgentEvent });
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        const result = await moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, keepSource: true });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(createStackSnapshotMock).toHaveBeenCalledWith(
            harness.runtimeTyped,
            sink,
            { userId: 7, endpoint: "" },
            expect.objectContaining({ keepStopped: false }),
        );
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.clearStackTags).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "node-b", "web", ["media"]);
        expect(deleteStackSnapshotMock).not.toHaveBeenCalled();
        const phases = sendAgentEvent.mock.calls
            .filter((call) => call[0] === MOVE_PROGRESS_EVENT)
            .map((call) => (call[1] as { progress: { phase: string } }).progress.phase);
        expect(phases).toContain("starting-target");
        expect(phases).not.toContain("deleting-source");
        expect(phases[phases.length - 1]).toBe("done");
    });

    it("leaves the source and staged cleanup to the target when the target restore fails", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: false, msg: "restore failed on target" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        const sendAgentEvent = vi.fn();
        harness.sessions.set("browser-1", { userID: 7, endpoint: "", sendAgentEvent });
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toBeInstanceOf(StackMoveError);
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /restore failed on target\. The source stack was left stopped and the target state is uncertain; check the target before retrying\./,
        );
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.start).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.clearStackTags).not.toHaveBeenCalled();
        expect(deleteStackSnapshotMock).not.toHaveBeenCalled();
        const failed = sendAgentEvent.mock.calls
            .filter((call) => call[0] === MOVE_PROGRESS_EVENT)
            .map((call) => (call[1] as { progress: { phase: string; message?: string } }).progress)
            .find((entry) => entry.phase === "failed");
        expect(failed?.message).toBe(
            "restore failed on target. The source stack was left stopped and the target state is uncertain; check the target before retrying.",
        );
    });

    it("leaves staged cleanup to the target after migrationRestore was invoked and reports the remote error", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: false, msg: "remote restore failed" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/remote restore failed/);
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(deleteStackSnapshotMock).not.toHaveBeenCalled();
    });

    it("removes the staged snapshot on the source when capture finalizes and the post-finalize restart fails", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onFinalized?.(snapshotSummary());
            throw new SnapshotError("Snapshot 20260101-120000-abcd was created, but restarting the stack failed: restart boom");
        });

        let caught: unknown;
        try {
            await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(StackMoveError);
        expect((caught as Error).message).toContain("restart boom");
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack"]);
        expect(deleteStackSnapshotMock).toHaveBeenCalledWith(harness.runtimeTyped, {
            stackName: "web",
            snapshotId: "20260101-120000-abcd",
            target: "node-b",
            lock: false,
        });
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.clearStackTags).not.toHaveBeenCalled();
    });

    it("restarts a running source stack when the target restore explicitly did not start", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: false, msg: "restore failed on target", started: false };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /restore failed on target\. The source stack was restarted\./,
        );
        expect(localStack.start).toHaveBeenCalledTimes(1);
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        expect(createStackSnapshotMock).toHaveBeenCalledWith(
            harness.runtimeTyped,
            sink,
            { userId: 7, endpoint: "" },
            expect.objectContaining({ keepStopped: true, onSourceStopped: expect.any(Function) }),
        );
    });

    it("does not restart the source when the target restore call times out or loses the connection", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });
        const originalCall = harness.runtime.peerManager.call.getMockImplementation();
        harness.runtime.peerManager.call.mockImplementation((endpoint, event, args, onReply) => {
            if (event === MIGRATION_RESTORE_EVENT) {
                harness.events.push({ endpoint, event, args });
                throw new Error("socket closed");
            }
            originalCall?.(endpoint, event, args, onReply);
        });

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /socket closed\. The source stack was left stopped and the target state is uncertain; check the target before retrying\./,
        );
        expect(localStack.start).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.clearStackTags).not.toHaveBeenCalled();
    });

    it("does not restart the source when the target reports started:true after a cleanup failure", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return {
                    ok: false,
                    msg: "Stack was restored but failed to start: start boom. Cleanup also failed: cleanup boom",
                    started: true,
                };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Cleanup also failed: cleanup boom\. The source stack was left stopped and the target state is uncertain; check the target before retrying\./,
        );
        expect(localStack.start).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
    });

    it("reports a failed source restart after the target restore did not start", async () => {
        const localStack = makeStack({ start: vi.fn(async () => Promise.reject(new Error("start boom"))) });
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: false, msg: "restore failed on target", started: false };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /restore failed on target\. Restarting the source stack also failed: start boom/,
        );
        expect(localStack.start).toHaveBeenCalledTimes(1);
    });

    it("does not restart the source on failures before it was stopped", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockRejectedValue(new SnapshotError("capture failed before stop"));

        let caught: unknown;
        try {
            await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        } catch (error) {
            caught = error;
        }
        expect((caught as Error).message).toContain("capture failed before stop");
        expect((caught as Error).message).not.toContain("restarted");
        expect(localStack.start).not.toHaveBeenCalled();
    });

    it("does not start an originally stopped source when the target restore fails", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: false, msg: "restore failed on target" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        let caught: unknown;
        try {
            await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        } catch (error) {
            caught = error;
        }
        expect((caught as Error).message).toContain("restore failed on target");
        expect((caught as Error).message).not.toContain("restarted");
        expect(localStack.start).not.toHaveBeenCalled();
    });

    it("does not restart the source when removing it fails after the target is running", async () => {
        const localStack = makeStack({ delete: vi.fn(async () => Promise.reject(new Error("delete boom"))) });
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Stack is running on the target node, but removing the source failed: delete boom/,
        );
        expect(localStack.start).not.toHaveBeenCalled();
    });
    it("falls back to the legacy move when the target lacks move-v2 and rejects keepSource", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "importStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", isDirectory: false, size: 32, mtimeMs: 1 }],
            truncated: false,
        });
        harness.runtime.fileService.read.mockResolvedValue({
            content: "services:\n  app:\n    image: nginx\n",
            size: 32,
            mtimeMs: 1,
        });

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect("mode" in result).toBe(false);
        expect(createStackSnapshotMock).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "importStack"]);
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);

        harness.events.length = 0;
        localStack.stop.mockClear();
        localStack.delete.mockClear();
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, keepSource: true })).rejects.toThrow(
            /keepSource requires a target node that supports move-v2/,
        );
        expect(createStackSnapshotMock).not.toHaveBeenCalled();
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(harness.events).toHaveLength(0);
        await expect(moveStack(harness.runtimeTyped, sink, 7, { ...INPUT, keepSource: "yes" })).rejects.toThrow(
            /keepSource must be a boolean/,
        );

        // keepSource is also rejected for a remote-to-local move (legacy path).
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["move-v2"]));
        harness.statuses.set("node-a", "online");
        await expect(
            moveStack(harness.runtimeTyped, sink, 7, { stackName: "web", source: "node-a", target: "", keepSource: true }),
        ).rejects.toThrow(/keepSource requires a target node that supports move-v2/);
        expect(localStack.stop).not.toHaveBeenCalled();
    });
});

describe("moveStack port conflicts and remap", () => {
    const COMPOSE_WITH_PORT = [
        "services:",
        "  app:",
        "    image: nginx",
        "    # keep this comment",
        "    ports:",
        '      - "8080:80"',
        "",
    ].join("\n");

    function configureLocalSource(harness: ReturnType<typeof setup>, stackName: string, localStack: FakeStack) {
        localStack.name = stackName;
        localStack.path = "/virtual/stacks/" + stackName;
        localStack.status = 3;
        localStack.getComposeOptions = () => ["compose", "config", "--format", "json"];
        runCommandMock.mockImplementation(async (_file, _args, options) => {
            if (options?.cwd === localStack.path) {
                return {
                    stdout: JSON.stringify({
                        services: { app: { ports: [{ target: 80, published: "8080", protocol: "tcp" }] } },
                    }),
                    stderr: "",
                    code: 0,
                    signal: null,
                };
            }
            return { stdout: "", stderr: "unavailable", code: 1, signal: null };
        });
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [{ name: "compose.yaml", isDirectory: false, size: COMPOSE_WITH_PORT.length, mtimeMs: 1 }],
            truncated: false,
        });
        harness.runtime.fileService.read.mockResolvedValue({
            content: COMPOSE_WITH_PORT,
            size: COMPOSE_WITH_PORT.length,
            mtimeMs: 1,
        });
    }

    it("blocks an active conflict with a running target stack before stopping the source", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: { nodeId: "node-b", entries: [runningPort("busy", "8080")], warnings: [] },
                };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Port conflict on the target node: host port 8080 \(tcp\) of service 'app' conflicts with running stack 'busy'/,
        );
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts"]);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.fileService.importStack).not.toHaveBeenCalled();
        expect(harness.runtime.fileService.listDir).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
    });

    it("reports declared conflicts with stopped target stacks without blocking the move", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: { nodeId: "node-b", entries: [runningPort("old", "8080", false)], warnings: [] },
                };
            }
            if (event === "importStack") {
                expect(args[1]).toEqual({ "compose.yaml": COMPOSE_WITH_PORT });
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts", "importStack"]);
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("rewrites the compose file for a legacy peer target when portRemap resolves the conflict", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: { nodeId: "node-b", entries: [runningPort("busy", "8080")], warnings: [] },
                };
            }
            if (event === "importStack") {
                importedFiles = args[1] as Record<string, string>;
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            ...INPUT,
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(importedFiles?.["compose.yaml"]).toContain("9090:80");
        expect(importedFiles?.["compose.yaml"]).toContain("# keep this comment");
        expect(importedFiles?.["compose.yaml"]).not.toContain("8080:80");
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts", "importStack"]);
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("rejects a remap that still collides with a running target stack before touching the source", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: { nodeId: "node-b", entries: [runningPort("busy", "9090")], warnings: [] },
                };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/portRemap for service 'app' host port 9090 conflicts with running stack 'busy'/);
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts"]);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.runtime.fileService.listDir).not.toHaveBeenCalled();
    });

    it("passes portRemap as the 4th migrationRestore argument on a move-v2 target", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: { nodeId: "node-b", entries: [runningPort("busy", "8080")], warnings: [] },
                };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                expect(args).toEqual([
                    "web",
                    "20260101-120000-abcd",
                    true,
                    [{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
                ]);
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "port-inventory-v1"]),
        );
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            ...INPUT,
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts", MIGRATION_RESTORE_EVENT]);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("carries a source variable resolved only from the local global.env to the move-v2 target", async () => {
        const tempStacksDir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-move-global-"));
        try {
            await fsAsync.writeFile(path.join(tempStacksDir, "global.env"), "IMPILA_GLOBAL_ONLY=8080\n", "utf8");
            const localStack = makeStack();
            const variableCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_GLOBAL_ONLY}:80"', ""].join("\n");
            const harness = setup(async (_endpoint, event, args) => {
                if (event === "getStack") {
                    return { ok: false, msg: "Stack not found" };
                }
                if (event === "nodePorts") {
                    return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
                }
                if (event === MIGRATION_RESTORE_EVENT) {
                    expect(args[3]).toEqual([{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }]);
                    expect(args[4]).toEqual({ env: { IMPILA_GLOBAL_ONLY: "8080" } });
                    return { ok: true, stackName: "web" };
                }
                return { ok: false, msg: "unexpected event" };
            });
            harness.runtime.config.stacksDir = tempStacksDir;
            harness.localStacks.set("web", localStack);
            configureLocalSource(harness, "web", localStack);
            harness.runtime.fileService.listDir.mockResolvedValue({
                entries: [{ name: "compose.yaml", isDirectory: false, size: variableCompose.length, mtimeMs: 1 }],
                truncated: false,
            });
            harness.runtime.fileService.read.mockResolvedValue({
                content: variableCompose,
                size: variableCompose.length,
                mtimeMs: 1,
            });
            harness.rows.set(
                "node-b",
                peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "port-inventory-v1"]),
            );
            harness.statuses.set("node-b", "online");
            createStackSnapshotMock.mockResolvedValue(snapshotSummary());

            const result = await moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            });
            expect(result).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
            expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts", MIGRATION_RESTORE_EVENT]);
        } finally {
            await fsAsync.rm(tempStacksDir, { recursive: true, force: true });
        }
    });

    it("rejects portRemap when the target or source node lacks the port-inventory capability", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], []));
        harness.statuses.set("node-b", "online");

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/portRemap requires a target node that supports port-inventory/);
        expect(harness.events).toHaveLength(0);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(harness.runtime.authz.requireStackAccess).not.toHaveBeenCalled();
        expect(createStackSnapshotMock).not.toHaveBeenCalled();

        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], []));
        harness.statuses.set("node-a", "online");
        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                stackName: "web",
                source: "node-a",
                target: "",
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/portRemap requires a source node that supports port-inventory/);
        expect(harness.events).toHaveLength(0);
    });

    it("rewrites the compose file before importing into a local target from a peer source", async () => {
        const targetStack = makeStack();
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-a",
                        entries: [
                            {
                                stackName: "web",
                                service: "app",
                                protocol: "tcp",
                                hostIp: null,
                                hostStart: 8080,
                                hostEnd: 8080,
                                hostPort: "8080",
                                running: true,
                            },
                        ],
                        warnings: [],
                    },
                };
            }
            if (event === "listStackDir") {
                return {
                    ok: true,
                    entries: [{ name: "compose.yaml", isDirectory: false, size: COMPOSE_WITH_PORT.length, mtimeMs: 1 }],
                    truncated: false,
                };
            }
            if (event === "readStackFile") {
                return { ok: true, content: COMPOSE_WITH_PORT, size: COMPOSE_WITH_PORT.length, mtimeMs: 1 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event: " + event + " " + JSON.stringify(args) };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-a", "online");
        harness.runtime.fileService.importStack.mockImplementation(async () => {
            harness.localStacks.set("web", targetStack);
        });

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            stackName: "web",
            source: "node-a",
            target: "",
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "node-a", target: "" });
        const imported = harness.runtime.fileService.importStack.mock.calls[0]?.[1] as Record<string, string>;
        expect(imported["compose.yaml"]).toContain("9090:80");
        expect(imported["compose.yaml"]).toContain("# keep this comment");
        expect(imported["compose.yaml"]).not.toContain("8080:80");
        expect(harness.events.map((entry) => entry.event)).toEqual([
            "getStack",
            "nodePorts",
            "listStackDir",
            "readStackFile",
            "listStackDir",
            "readStackFile",
            "stopStack",
            "deleteStack",
        ]);
        expect(targetStack.start).toHaveBeenCalledTimes(1);
    });

    it("rejects a variable-driven port remap before stopping or snapshotting the source", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        const variableCompose = ["services:", "  app:", "    ports:", '      - "${PORT}:80"', ""].join("\n");
        harness.runtime.fileService.read.mockResolvedValue({
            content: variableCompose,
            size: variableCompose.length,
            mtimeMs: 1,
        });
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "port-inventory-v1"]),
        );
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockResolvedValue(snapshotSummary());

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/Cannot apply portRemap to source compose file compose\.yaml: .*compose variable/);
        expect(createStackSnapshotMock).not.toHaveBeenCalled();
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.start).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts"]);
    });

    it("rejects a port remap for inherited ports before stopping the peer source", async () => {
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-a",
                        entries: [
                            {
                                stackName: "web",
                                service: "app",
                                protocol: "tcp",
                                hostIp: null,
                                hostStart: 8080,
                                hostEnd: 8080,
                                hostPort: "8080",
                                running: true,
                            },
                        ],
                        warnings: [],
                    },
                };
            }
            if (event === "listStackDir") {
                return {
                    ok: true,
                    entries: [{ name: "compose.yaml", isDirectory: false, size: 60, mtimeMs: 1 }],
                    truncated: false,
                };
            }
            if (event === "readStackFile") {
                const inheritedCompose = ["services:", "  app:", "    extends:", "      file: common.yaml", "      service: base", ""].join(
                    "\n",
                );
                return { ok: true, content: inheritedCompose, size: inheritedCompose.length, mtimeMs: 1 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-a", "online");

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                stackName: "web",
                source: "node-a",
                target: "",
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/Cannot apply portRemap to source compose file compose\.yaml: .*has no ports to change/);
        const events = harness.events.map((entry) => entry.event);
        expect(events).toEqual(["getStack", "nodePorts", "listStackDir", "readStackFile"]);
        expect(events).not.toContain("stopStack");
        expect(harness.runtime.fileService.importStack).not.toHaveBeenCalled();
    });

    it("fails closed before stopping when a capability peer cannot return its inventory", async () => {
        const localStack = makeStack();
        const harness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: false, msg: "Node call timed out" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "port-inventory-v1"]),
        );
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Unable to read the port inventory of the target node/,
        );
        expect(createStackSnapshotMock).not.toHaveBeenCalled();
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts"]);

        // A capability-advertising source peer that fails the inventory call also fails closed.
        const sourceHarness = setup(async (_endpoint, event) => {
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "nodePorts") {
                return { ok: false, msg: "Node call timed out" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        sourceHarness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["port-inventory-v1"]));
        sourceHarness.statuses.set("node-a", "online");
        await expect(moveStack(sourceHarness.runtimeTyped, sink, 7, { stackName: "web", source: "node-a", target: "" })).rejects.toThrow(
            /Unable to read the port inventory of the source node/,
        );
        expect(sourceHarness.events.map((entry) => entry.event)).toEqual(["getStack", "nodePorts"]);
    });
    it("sends original files and the source-resolved variable context to a legacy peer target", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        let remapTransfer: unknown;
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "importStack") {
                importedFiles = args[1] as Record<string, string>;
                remapTransfer = args[2];
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        const variableCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_VAR_PORT}:80"', ""].join("\n");
        const envContent = "# keep\nIMPILA_VAR_PORT=8080\n";
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: variableCompose.length, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === ".env" ? envContent : variableCompose,
            size: rel === ".env" ? envContent.length : variableCompose.length,
            mtimeMs: 1,
        }));
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1", "port-remap-transfer-v1"]),
        );
        harness.statuses.set("node-b", "online");

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            ...INPUT,
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(importedFiles?.["compose.yaml"]).toBe(variableCompose);
        expect(importedFiles?.[".env"]).toBe("# keep\nIMPILA_VAR_PORT=8080\n");
        expect(remapTransfer).toEqual({
            portRemap: [{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
            env: { IMPILA_VAR_PORT: "8080" },
        });
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("rejects a remote legacy variable remap locked on the target before starting and restarts the source", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        let remapTransfer: unknown;
        const sourceCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_LOCKED_VAR}:80"', ""].join("\n");
        const envContent = "IMPILA_LOCKED_VAR=8080\n";
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "importStack") {
                importedFiles = args[1] as Record<string, string>;
                remapTransfer = args[2];
                return {
                    ok: false,
                    code: "validation",
                    message:
                        "Cannot remap the compose variable 'IMPILA_LOCKED_VAR' because it is locked in the server process environment; unset it or edit the stack .env manually",
                };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: sourceCompose.length, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === ".env" ? envContent : sourceCompose,
            size: rel === ".env" ? envContent.length : sourceCompose.length,
            mtimeMs: 1,
        }));
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1", "port-remap-transfer-v1"]),
        );
        harness.statuses.set("node-b", "online");

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(
            /locked in the server process environment; unset it or edit the stack \.env manually\. The source stack was restarted\./,
        );
        expect(importedFiles?.["compose.yaml"]).toBe(sourceCompose);
        expect(importedFiles?.[".env"]).toBe(envContent);
        expect(remapTransfer).toEqual({
            portRemap: [{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
            env: { IMPILA_LOCKED_VAR: "8080" },
        });
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.start).toHaveBeenCalledTimes(1);
        expect(localStack.delete).not.toHaveBeenCalled();
    });

    it("pre-rewrites variable-driven remaps literally for an old legacy peer that ignores the import remap argument", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        let remapArg: unknown = "not-called";
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "importStack") {
                importedFiles = args[1] as Record<string, string>;
                remapArg = args[2];
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        const variableCompose = ["services:", "  app:", "    ports:", '      - "8080:80"', '      - "${IMPILA_OLD_VAR}:81"', ""].join("\n");
        const envContent = "# keep\nIMPILA_OLD_VAR=8080\n";
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: variableCompose.length, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === ".env" ? envContent : variableCompose,
            size: rel === ".env" ? envContent.length : variableCompose.length,
            mtimeMs: 1,
        }));
        // An old peer advertises the inventory capability but not port-remap-transfer-v1.
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            ...INPUT,
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(importedFiles?.["compose.yaml"]).toContain("9090:80");
        expect(importedFiles?.["compose.yaml"]).toContain("9090:81");
        expect(importedFiles?.["compose.yaml"]).not.toContain("IMPILA_OLD_VAR");
        expect(importedFiles?.["compose.yaml"]).not.toContain("8080");
        expect(importedFiles?.[".env"]).toBe("# keep\nIMPILA_OLD_VAR=9090\n");
        expect(remapArg).toBeUndefined();
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });

    it("pre-rewrites variable-driven remaps literally for an old peer in copyData mode", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        let importedDirs: unknown;
        let remapArg: unknown = "not-called";
        const sourceCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_OLD_COPY}:80"', ""].join("\n");
        const envContent = "IMPILA_OLD_COPY=8080\n";
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "importStackFiles") {
                importedFiles = args[1] as Record<string, string>;
                importedDirs = args[2];
                remapArg = args[3];
                return { ok: true };
            }
            if (event === "startImportedStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: sourceCompose.length, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listStackDataDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", type: "file", size: sourceCompose.length },
                { name: ".env", type: "file", size: envContent.length },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === ".env" ? envContent : sourceCompose,
            size: rel === ".env" ? envContent.length : sourceCompose.length,
            mtimeMs: 1,
        }));

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            ...INPUT,
            copyData: true,
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(importedFiles?.["compose.yaml"]).toContain("9090:80");
        expect(importedFiles?.["compose.yaml"]).not.toContain("IMPILA_OLD_COPY");
        expect(importedFiles?.[".env"]).toBe("IMPILA_OLD_COPY=9090\n");
        expect(importedDirs).toEqual([]);
        expect(remapArg).toBeUndefined();
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
    });
    it("restarts the source when an old legacy peer fails after a pre-rewritten variable remap", async () => {
        const localStack = makeStack();
        let importedFiles: Record<string, string> | undefined;
        const sourceCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_OLD_FAIL}:80"', ""].join("\n");
        const envContent = "IMPILA_OLD_FAIL=8080\n";
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "importStack") {
                importedFiles = args[1] as Record<string, string>;
                return { ok: false, code: "validation", message: "compose validation failed" };
            }
            return { ok: false, msg: "unexpected event" };
        });
        harness.localStacks.set("web", localStack);
        configureLocalSource(harness, "web", localStack);
        harness.runtime.fileService.listDir.mockResolvedValue({
            entries: [
                { name: "compose.yaml", isDirectory: false, size: sourceCompose.length, mtimeMs: 1 },
                { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
            ],
            truncated: false,
        });
        harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
            content: rel === ".env" ? envContent : sourceCompose,
            size: rel === ".env" ? envContent.length : sourceCompose.length,
            mtimeMs: 1,
        }));
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-b", "online");

        await expect(
            moveStack(harness.runtimeTyped, sink, 7, {
                ...INPUT,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            }),
        ).rejects.toThrow(/compose validation failed\. The source stack was restarted\./);
        expect(importedFiles?.["compose.yaml"]).toContain("9090:80");
        expect(importedFiles?.["compose.yaml"]).not.toContain("IMPILA_OLD_FAIL");
        expect(importedFiles?.[".env"]).toBe("IMPILA_OLD_FAIL=9090\n");
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.start).toHaveBeenCalledTimes(1);
        expect(localStack.delete).not.toHaveBeenCalled();
    });

    it("applies a variable-driven port remap from a peer source into a local target", async () => {
        const targetStack = makeStack();
        const variableCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_PEER_VAR}:80"', ""].join("\n");
        const envContent = "IMPILA_PEER_VAR=8080\n";
        const harness = setup(async (_endpoint, event, args) => {
            if (event === "getStack") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-a",
                        entries: [
                            {
                                stackName: "web",
                                service: "app",
                                protocol: "tcp",
                                hostIp: null,
                                hostStart: 8080,
                                hostEnd: 8080,
                                hostPort: "8080",
                                running: true,
                            },
                        ],
                        warnings: [],
                    },
                };
            }
            if (event === "listStackDir") {
                return {
                    ok: true,
                    entries: [
                        { name: "compose.yaml", isDirectory: false, size: variableCompose.length, mtimeMs: 1 },
                        { name: ".env", isDirectory: false, size: envContent.length, mtimeMs: 1 },
                    ],
                    truncated: false,
                };
            }
            if (event === "readStackFile") {
                const rel = String(args[1]);
                const content = rel === ".env" ? envContent : variableCompose;
                return { ok: true, content, size: content.length, mtimeMs: 1 };
            }
            if (event === "stopStack" || event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["port-inventory-v1"]));
        harness.statuses.set("node-a", "online");
        harness.runtime.fileService.importStack.mockImplementation(async () => {
            harness.localStacks.set("web", targetStack);
        });

        const result = await moveStack(harness.runtimeTyped, sink, 7, {
            stackName: "web",
            source: "node-a",
            target: "",
            portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
        });
        expect(result).toEqual({ stackName: "web", source: "node-a", target: "" });
        const imported = harness.runtime.fileService.importStack.mock.calls[0]?.[1] as Record<string, string>;
        expect(imported["compose.yaml"]).toBe(variableCompose);
        expect(imported[".env"]).toBe("IMPILA_PEER_VAR=9090\n");
        expect(harness.events.some((entry) => entry.event === "stopStack")).toBe(true);
        expect(targetStack.start).toHaveBeenCalledTimes(1);
    });

    it("does not resolve peer source variables from the coordinator process environment", async () => {
        process.env.IMPILA_COORD_ONLY_PORT = "8080";
        try {
            const variableCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_COORD_ONLY_PORT}:80"', ""].join("\n");
            const harness = setup(async (_endpoint, event, args) => {
                if (event === "getStack") {
                    return { ok: true, stack: { isManagedByDockge: true, operation: null } };
                }
                if (event === "nodePorts") {
                    return {
                        ok: true,
                        ports: {
                            nodeId: "node-a",
                            entries: [
                                {
                                    stackName: "web",
                                    service: "app",
                                    protocol: "tcp",
                                    hostIp: null,
                                    hostStart: 8080,
                                    hostEnd: 8080,
                                    hostPort: "8080",
                                    running: true,
                                },
                            ],
                            warnings: [],
                        },
                    };
                }
                if (event === "listStackDir") {
                    return {
                        ok: true,
                        entries: [{ name: "compose.yaml", isDirectory: false, size: variableCompose.length, mtimeMs: 1 }],
                        truncated: false,
                    };
                }
                if (event === "readStackFile") {
                    const rel = String(args[1]);
                    if (rel === "compose.yaml") {
                        return { ok: true, content: variableCompose, size: variableCompose.length, mtimeMs: 1 };
                    }
                    return { ok: false, msg: "File not found" };
                }
                return { ok: false, msg: "unexpected event: " + event };
            });
            harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["port-inventory-v1"]));
            harness.statuses.set("node-a", "online");

            await expect(
                moveStack(harness.runtimeTyped, sink, 7, {
                    stackName: "web",
                    source: "node-a",
                    target: "",
                    portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
                }),
            ).rejects.toThrow(/Cannot apply portRemap to source compose file compose\.yaml: .*compose variable 'IMPILA_COORD_ONLY_PORT'/);
            const events = harness.events.map((entry) => entry.event);
            expect(events).not.toContain("stopStack");
            expect(events).not.toContain("importStack");
            expect(harness.runtime.fileService.importStack).not.toHaveBeenCalled();
        } finally {
            delete process.env.IMPILA_COORD_ONLY_PORT;
        }
    });
});

const MOVABLE_COMPOSE = ["services:", "  app:", "    image: nginx", "    labels:", '      impila.movable: "true"', ""].join("\n");
const UNMARKED_COMPOSE = ["services:", "  app:", "    image: nginx", ""].join("\n");

function moveRoute(overrides: Record<string, unknown> = {}) {
    return {
        id: "route-1",
        enabled: true,
        kind: "stack",
        role: "local",
        stack: "web",
        service: "app",
        targetPort: 3000,
        upstreams: [],
        healthChecks: true,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        healthPath: "/health",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "none",
        tlsCertRef: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function fakeGateway(
    timeline: string[],
    options: {
        routes?: ReturnType<typeof moveRoute>[];
        facts?: Record<string, unknown>;
        factsError?: Error;
        drain?: Record<string, unknown>;
    } = {},
) {
    const routes = options.routes ?? [moveRoute()];
    return {
        getEnabledStackRoutes: vi.fn(() => routes),
        collectMovePlacementFacts: vi.fn(async () => {
            timeline.push("facts");
            if (options.factsError) {
                throw options.factsError;
            }
            return options.facts ?? { app: { replicas: 2, alternativeHealthyTargets: 1 } };
        }),
        suspendStackRoutesForMove: vi.fn(async () => {
            timeline.push("suspend");
            return routes.map((route) => ({ route }));
        }),
        waitForRouteDrain: vi.fn(async () => {
            timeline.push("drain-wait");
            return (
                options.drain ?? {
                    drained: true,
                    waitedMs: 5,
                    remainingRequests: 0,
                    remainingStreams: 0,
                    timedOut: false,
                }
            );
        }),
        restoreSuspendedRoutes: vi.fn(async () => {
            timeline.push("restore-source");
        }),
        removeStackRoutesAfterMove: vi.fn(async () => {
            timeline.push("remove-source-routes");
            return routes.map((route) => route.id);
        }),
    };
}

function configureLocalFiles(harness: ReturnType<typeof setup>, compose: string): void {
    harness.runtime.fileService.listDir.mockResolvedValue({
        entries: [{ name: "compose.yaml", isDirectory: false, size: compose.length, mtimeMs: 1 }],
        truncated: false,
    });
    harness.runtime.fileService.read.mockImplementation(async (_name: string, rel: string) => ({
        content: rel === "compose.yaml" ? compose : "",
        size: compose.length,
        mtimeMs: 1,
    }));
}

function setupFactHarness(gatewayOptions: Parameters<typeof fakeGateway>[1]) {
    const timeline: string[] = [];
    const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
    const harness = setup(async (_endpoint, event) => {
        if (event === "getStack") {
            return { ok: false, msg: "Stack not found" };
        }
        if (event === "getGatewayStatus") {
            return { ok: true, status: { enabled: true, routes: [] } };
        }
        return { ok: false, msg: "unexpected event: " + event };
    });
    const gateway = fakeGateway(timeline, gatewayOptions);
    (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
    harness.localStacks.set("web", localStack);
    harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
    harness.statuses.set("node-b", "online");
    return { harness, gateway, localStack, timeline };
}

describe("moveStack gateway-aware drain/move", () => {
    it("retracts and drains source routes, moves, health-gates the destination route and cleans up", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        localStack.stop.mockImplementation(async () => {
            timeline.push("stop-source");
            return 0;
        });
        localStack.delete.mockImplementation(async () => {
            timeline.push("delete-source");
            return 0;
        });
        const harness = setup(async (_endpoint, event, args) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            if (event === "importStack") {
                return { ok: true };
            }
            if (event === "gatewayMoveRoute") {
                expect(args[0]).toBe("web");
                expect(args[1]).toMatchObject({
                    route: { id: "route-1", role: "local", stack: "web", service: "app", hostnames: ["app.example.com"] },
                });
                return { ok: true, route: { id: "route-1", enabled: true } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");
        configureLocalFiles(harness, MOVABLE_COMPOSE);

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(timeline).toEqual([
            "peer:getStack",
            "peer:getGatewayStatus",
            "facts",
            "suspend",
            "drain-wait",
            "stop-source",
            "peer:importStack",
            "peer:gatewayMoveRoute",
            "delete-source",
            "remove-source-routes",
        ]);
        expect(gateway.restoreSuspendedRoutes).not.toHaveBeenCalled();
        expect(gateway.removeStackRoutesAfterMove).toHaveBeenCalledWith("web", { preserveStaticCertificates: true });
        expect(localStack.stop).toHaveBeenCalledTimes(1);
        expect(localStack.delete).toHaveBeenCalledTimes(1);
        expect(alertMocks.notifyGatewayMoveIssue).not.toHaveBeenCalled();
    });

    it("refuses an unmarked stack before retracting its routes", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: UNMARKED_COMPOSE });
        const harness = setup(async (_endpoint, event) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");
        configureLocalFiles(harness, UNMARKED_COMPOSE);

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Stack 'web' is not eligible for a gateway-aware move: .*not marked movable/,
        );
        expect(gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(gateway.waitForRouteDrain).not.toHaveBeenCalled();
        expect(alertMocks.notifyGatewayMoveIssue).toHaveBeenCalledWith(
            harness.runtimeTyped,
            expect.objectContaining({
                stackName: "web",
                source: "",
                target: "node-b",
                status: "refused",
                message: expect.stringContaining("not marked movable"),
            }),
        );
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).not.toContain("importStack");
        expect(timeline).not.toContain("suspend");
    });

    it("ignores enabled entry routes on a local source and keeps the manual move flow", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: UNMARKED_COMPOSE });
        localStack.stop.mockImplementation(async () => {
            timeline.push("stop-source");
            return 0;
        });
        localStack.delete.mockImplementation(async () => {
            timeline.push("delete-source");
            return 0;
        });
        const harness = setup(async (_endpoint, event) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            if (event === "importStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline, { routes: [moveRoute({ id: "route-entry", role: "entry" })] });
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");
        configureLocalFiles(harness, UNMARKED_COMPOSE);

        const result = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(result).toEqual({ stackName: "web", source: "", target: "node-b" });
        expect(timeline).toEqual(["peer:getStack", "stop-source", "peer:importStack", "delete-source"]);
        expect(gateway.collectMovePlacementFacts).not.toHaveBeenCalled();
        expect(gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(gateway.waitForRouteDrain).not.toHaveBeenCalled();
        expect(gateway.restoreSuspendedRoutes).not.toHaveBeenCalled();
        expect(gateway.removeStackRoutesAfterMove).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).not.toContain("getGatewayStatus");
        expect(harness.events.map((entry) => entry.event)).not.toContain("gatewayMoveRoute");
    });

    it("fails closed when live placement facts are missing or unavailable", async () => {
        const missing = setupFactHarness({ facts: {} });
        await expect(moveStack(missing.harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /not eligible for a gateway-aware move: .*has no live health facts/,
        );
        expect(missing.gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(missing.localStack.stop).not.toHaveBeenCalled();

        const unavailable = setupFactHarness({ factsError: new Error("docker ps failed") });
        await expect(moveStack(unavailable.harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /live facts are missing or invalid \(docker ps failed\)/,
        );
        expect(unavailable.gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(unavailable.localStack.stop).not.toHaveBeenCalled();
    });

    it("refuses target preflight failures without touching the source", async () => {
        const cases: Array<{
            name: string;
            capabilities: string[];
            scopes: string[];
            status?: Record<string, unknown>;
            message: RegExp;
        }> = [
            {
                name: "missing gateway-move-v1 capability",
                capabilities: ["move-v2"],
                scopes: ["read", "write", "admin"],
                message: /does not support gateway-aware moves/,
            },
            {
                name: "missing admin scope",
                capabilities: ["gateway-move-v1"],
                scopes: ["read", "write"],
                message: /does not grant the admin scope required to move stacks/,
            },
            {
                name: "gateway disabled",
                capabilities: ["gateway-move-v1"],
                scopes: ["read", "write", "admin"],
                status: { enabled: false, routes: [] },
                message: /has the Impila gateway disabled/,
            },
            {
                name: "target already has a stack route",
                capabilities: ["gateway-move-v1"],
                scopes: ["read", "write", "admin"],
                status: { enabled: true, routes: [{ id: "route-x", kind: "stack", enabled: true }] },
                message: /already has a gateway route for stack 'web'/,
            },
        ];
        for (const entry of cases) {
            const timeline: string[] = [];
            const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
            const harness = setup(async (_endpoint, event) => {
                timeline.push("peer:" + event);
                if (event === "getStack") {
                    return { ok: false, msg: "Stack not found" };
                }
                if (event === "getGatewayStatus") {
                    return { ok: true, status: entry.status ?? { enabled: true, routes: [] } };
                }
                return { ok: false, msg: "unexpected event: " + event };
            });
            const gateway = fakeGateway(timeline);
            (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
            harness.localStacks.set("web", localStack);
            harness.rows.set("node-b", peerRow("node-b", "Node B", entry.scopes, entry.capabilities));
            harness.statuses.set("node-b", "online");
            await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT), entry.name).rejects.toThrow(entry.message);
            expect(gateway.suspendStackRoutesForMove, entry.name).not.toHaveBeenCalled();
            expect(gateway.waitForRouteDrain, entry.name).not.toHaveBeenCalled();
            expect(localStack.stop, entry.name).not.toHaveBeenCalled();
            expect(
                harness.events.map((event) => event.event),
                entry.name,
            ).not.toContain("importStack");
        }
    });

    it("ignores disabled and entry routes when checking a remote source", async () => {
        const harness = setup(async (_endpoint, event) => {
            if (event === "getGatewayStatus") {
                return {
                    ok: true,
                    status: {
                        enabled: true,
                        routes: [
                            { id: "route-off", kind: "stack", role: "local", enabled: false },
                            { id: "route-entry", kind: "stack", role: "entry", enabled: true },
                        ],
                    },
                };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["gateway-v1", "gateway-move-v1"]));
        await expect(assertRemoteSourceHasNoGatewayRoutes(harness.runtimeTyped, "node-a", "web")).resolves.toBeUndefined();

        const enabled = setup(async (_endpoint, event) => {
            if (event === "getGatewayStatus") {
                return {
                    ok: true,
                    status: {
                        enabled: true,
                        routes: [{ id: "route-backend", kind: "stack", role: "backend", enabled: true }],
                    },
                };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        enabled.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["gateway-v1", "gateway-move-v1"]));
        await expect(assertRemoteSourceHasNoGatewayRoutes(enabled.runtimeTyped, "node-a", "web")).rejects.toThrow(
            /enabled local\/backend gateway route\(s\) \(route-backend\)/,
        );
    });

    it("requires read, write and admin peer scopes explicitly in gateway-aware target preflight", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        const harness = setup(async () => ({ ok: false, msg: "unexpected event" }));
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", [], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");

        await expect(prepareGatewayMove(harness.runtimeTyped, sink, "web", "node-b")).rejects.toThrow(
            /read, write, admin scope\(s\) required for a gateway-aware move/,
        );
        expect(gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(localStack.stop).not.toHaveBeenCalled();
    });

    it("restores source routes when a move fails before touching the destination", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        const harness = setup(async (_endpoint, event) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");
        harness.runtime.fileService.listDir.mockRejectedValue(new Error("source read failed"));

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(/source read failed/);
        expect(timeline).toEqual(["peer:getStack", "peer:getGatewayStatus", "facts", "suspend", "drain-wait", "restore-source"]);
        expect(gateway.removeStackRoutesAfterMove).not.toHaveBeenCalled();
        expect(gateway.restoreSuspendedRoutes).toHaveBeenCalledTimes(1);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(localStack.start).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(harness.events.map((event) => event.event)).not.toContain("importStack");
        expect(harness.events.map((event) => event.event)).not.toContain("deleteGatewayRoute");
        expect(harness.events.map((event) => event.event)).not.toContain("deleteStack");
    });

    it("aborts and restores source routes when the in-flight wait times out", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        const harness = setup(async (_endpoint, event) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline, {
            drain: {
                drained: false,
                waitedMs: 30_000,
                remainingRequests: 2,
                remainingStreams: 1,
                timedOut: true,
                reason: "Timed out after 30000ms waiting for gateway route(s) route-1 to drain; 2 request(s) and 1 stream(s) still active.",
            },
        });
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Cannot move stack 'web' safely: Timed out after 30000ms.*The source routes were restored\./,
        );
        expect(gateway.restoreSuspendedRoutes).toHaveBeenCalledTimes(1);
        expect(localStack.stop).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).not.toContain("importStack");
        expect(timeline).toEqual(["peer:getStack", "peer:getGatewayStatus", "facts", "suspend", "drain-wait", "restore-source"]);
        expect(alertMocks.notifyGatewayMoveIssue).toHaveBeenCalledWith(
            harness.runtimeTyped,
            expect.objectContaining({
                stackName: "web",
                status: "refused",
                message: expect.stringContaining("Timed out after 30000ms"),
            }),
        );
    });

    it("rolls back the target route, target stack and source state when the destination health gate fails", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        localStack.stop.mockImplementation(async () => {
            timeline.push("stop-source");
            return 0;
        });
        localStack.start.mockImplementation(async () => {
            timeline.push("start-source");
            return 0;
        });
        localStack.delete.mockImplementation(async () => {
            timeline.push("delete-source");
            return 0;
        });
        const harness = setup(async (_endpoint, event) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            if (event === "importStack") {
                return { ok: true };
            }
            if (event === "gatewayMoveRoute") {
                return {
                    ok: false,
                    msg: "Gateway health gate failed for moved route route-1 on stack web: destination targets are not healthy",
                };
            }
            if (event === "deleteGatewayRoute") {
                return { ok: true };
            }
            if (event === "deleteStack") {
                return { ok: true };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-b", "online");
        configureLocalFiles(harness, MOVABLE_COMPOSE);

        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT)).rejects.toThrow(
            /Gateway health gate failed for moved route route-1.*source stack and source routes were restored/,
        );
        expect(timeline).toContain("suspend");
        expect(timeline).toContain("drain-wait");
        expect(timeline).toContain("peer:importStack");
        expect(timeline).toContain("peer:gatewayMoveRoute");
        expect(timeline).toContain("peer:deleteGatewayRoute");
        expect(timeline).toContain("peer:deleteStack");
        expect(timeline).toContain("start-source");
        expect(timeline).toContain("restore-source");
        expect(timeline).not.toContain("delete-source");
        expect(timeline.indexOf("peer:deleteGatewayRoute")).toBeLessThan(timeline.indexOf("peer:deleteStack"));
        expect(timeline.indexOf("peer:deleteStack")).toBeLessThan(timeline.indexOf("start-source"));
        expect(timeline.indexOf("start-source")).toBeLessThan(timeline.indexOf("restore-source"));
        expect(gateway.restoreSuspendedRoutes).toHaveBeenCalled();
        expect(gateway.removeStackRoutesAfterMove).not.toHaveBeenCalled();
        expect(localStack.delete).not.toHaveBeenCalled();
        expect(alertMocks.notifyGatewayMoveIssue).toHaveBeenCalledWith(
            harness.runtimeTyped,
            expect.objectContaining({
                stackName: "web",
                source: "",
                target: "node-b",
                status: "failed",
                rollback: "restored",
                message: expect.stringContaining("Gateway health gate failed"),
            }),
        );
    });

    it("suppresses gateway-move alerts when the caller records its own placement alert", async () => {
        const { harness } = setupFactHarness({ factsError: new Error("docker ps failed") });
        await expect(moveStack(harness.runtimeTyped, sink, 7, INPUT, { suppressGatewayAlerts: true })).rejects.toThrow(
            /live facts are missing or invalid \(docker ps failed\)/,
        );
        expect(alertMocks.notifyGatewayMoveIssue).not.toHaveBeenCalled();
    });

    it("refuses a remote-source move when the source node has enabled gateway routes", async () => {
        const harness = setup(async (endpoint, event) => {
            if (event === "getStack") {
                if (endpoint === "node-a") {
                    return { ok: true, stack: { isManagedByDockge: true } };
                }
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                expect(endpoint).toBe("node-a");
                return { ok: true, status: { enabled: true, routes: [{ id: "route-1", kind: "stack", enabled: true }] } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        harness.rows.set("node-a", peerRow("node-a", "Node A", ["read", "write", "admin"], ["gateway-v1", "gateway-move-v1"]));
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], ["gateway-move-v1"]));
        harness.statuses.set("node-a", "online");
        harness.statuses.set("node-b", "online");

        await expect(moveStack(harness.runtimeTyped, sink, 7, { stackName: "web", source: "node-a", target: "node-b" })).rejects.toThrow(
            /gateway-aware moves must start from the node that owns the routes/,
        );
        expect(harness.events.map((entry) => entry.event)).not.toContain("stopStack");
        expect(harness.events.map((entry) => entry.event)).not.toContain("importStack");
        expect(alertMocks.notifyGatewayMoveIssue).toHaveBeenCalledWith(
            harness.runtimeTyped,
            expect.objectContaining({
                stackName: "web",
                source: "node-a",
                target: "node-b",
                status: "refused",
                message: expect.stringContaining("gateway-aware moves must start from the node that owns the routes"),
            }),
        );
    });

    it("health-gates and enables the destination route during a move-v2 flow and restores it for clones", async () => {
        const timeline: string[] = [];
        const localStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        localStack.delete.mockImplementation(async () => {
            timeline.push("delete-source");
            return 0;
        });
        const harness = setup(async (_endpoint, event, args) => {
            timeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            if (event === "gatewayMoveRoute") {
                expect(args[1]).toMatchObject({
                    route: { id: "route-1", role: "local", stack: "web", service: "app" },
                });
                return { ok: true, route: { id: "route-1", enabled: true } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const gateway = fakeGateway(timeline);
        (harness.runtime as unknown as { gateway?: unknown }).gateway = gateway;
        harness.localStacks.set("web", localStack);
        harness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "gateway-move-v1"]),
        );
        harness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            timeline.push("snapshot");
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        const moved = await moveStack(harness.runtimeTyped, sink, 7, INPUT);
        expect(moved).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(timeline).toEqual([
            "peer:getStack",
            "peer:getGatewayStatus",
            "facts",
            "suspend",
            "drain-wait",
            "snapshot",
            "peer:" + MIGRATION_RESTORE_EVENT,
            "peer:gatewayMoveRoute",
            "delete-source",
            "remove-source-routes",
        ]);

        const cloneTimeline: string[] = [];
        const cloneStack = makeStack({ composeYAML: MOVABLE_COMPOSE });
        const cloneHarness = setup(async (_endpoint, event) => {
            cloneTimeline.push("peer:" + event);
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            if (event === "getGatewayStatus") {
                return { ok: true, status: { enabled: true, routes: [] } };
            }
            if (event === MIGRATION_RESTORE_EVENT) {
                return { ok: true, stackName: "web" };
            }
            if (event === "gatewayMoveRoute") {
                return { ok: true, route: { id: "route-1", enabled: true } };
            }
            return { ok: false, msg: "unexpected event: " + event };
        });
        const cloneGateway = fakeGateway(cloneTimeline);
        (cloneHarness.runtime as unknown as { gateway?: unknown }).gateway = cloneGateway;
        cloneHarness.localStacks.set("web", cloneStack);
        cloneHarness.rows.set(
            "node-b",
            peerRow("node-b", "Node B", ["read", "write", "admin"], ["snapshot-store", "move-v2", "gateway-move-v1"]),
        );
        cloneHarness.statuses.set("node-b", "online");
        createStackSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
            input.onSourceStopped?.();
            return snapshotSummary();
        });

        const cloned = await moveStack(cloneHarness.runtimeTyped, sink, 7, { ...INPUT, keepSource: true });
        expect(cloned).toEqual({ stackName: "web", source: "", target: "node-b", mode: "v2" });
        expect(cloneStack.delete).not.toHaveBeenCalled();
        expect(cloneGateway.restoreSuspendedRoutes).toHaveBeenCalledTimes(1);
        expect(cloneGateway.removeStackRoutesAfterMove).not.toHaveBeenCalled();
        expect(cloneTimeline).toContain("restore-source");
        expect(cloneTimeline).toContain("peer:gatewayMoveRoute");
    });
});
