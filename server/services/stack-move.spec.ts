import { describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { MAX_STACK_DATA_BYTES, moveStack, StackMoveError, type MoveStackInput } from "./stack-move";
import type { TerminalSink } from "./terminals";

interface FakeStack {
    isManagedByDockge: boolean;
    getOperation: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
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

function peerRow(nodeId: string, name: string, scopes = ["read", "write", "admin"]): PeerRow {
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
    const runtime = {
        authz: {
            requireStackAccess: vi.fn(),
            getStackTags: vi.fn(() => ["media"]),
            requireStackCreate: vi.fn(),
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
    return { runtime, runtimeTyped: runtime as unknown as Runtime, localStacks, rows, statuses, events };
}

const INPUT: MoveStackInput = { stackName: "web", source: "", target: "node-b" };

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
});
