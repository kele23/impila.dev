import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { runCommand } from "./commands";
import { drainNode } from "./drain";
import { ADMIN_REQUIRED_MESSAGE } from "./authz";
import { moveStack, StackMoveError } from "./stack-move";
import type { TerminalSink } from "./terminals";

vi.mock("./stack-move", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./stack-move")>();
    return { ...actual, moveStack: vi.fn() };
});
vi.mock("./commands", () => ({ runCommand: vi.fn() }));

const moveStackMock = vi.mocked(moveStack);
const runCommandMock = vi.mocked(runCommand);

const sink = {
    id: "session-1",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
} satisfies TerminalSink;

interface FakeStack {
    name: string;
    isManagedByDockge: boolean;
    getOperation: ReturnType<typeof vi.fn>;
    path?: string;
    status?: number;
    getComposeOptions?: () => string[];
}

function makeStack(name: string): FakeStack {
    return { name, isManagedByDockge: true, getOperation: vi.fn(() => undefined) };
}

function peerRow(
    nodeId: string,
    name: string,
    scopes = ["read", "write", "admin"],
    capabilities: string[] = ["snapshot-store", "move-v2"],
): PeerRow {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id: 1,
        node_id: nodeId,
        name,
        url: null,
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

type PeerHandler = (endpoint: string, event: string, args: unknown[]) => Promise<Record<string, unknown>>;

const defaultPeerHandler: PeerHandler = async (_endpoint, event) =>
    event === "getStack" ? { ok: false, msg: "Stack not found" } : { ok: false, msg: "unexpected event" };

function setup() {
    const stacks = new Map<string, FakeStack>();
    const rows = new Map<string, PeerRow>();
    const statuses = new Map<string, string>();
    const manageable = new Set<string>();
    const events: Array<{ endpoint: string; event: string; args: unknown[] }> = [];
    let peerHandler: PeerHandler = defaultPeerHandler;
    const runtime = {
        authz: {
            requireUser: vi.fn(() => ({ id: 7, role: "admin" })),
            requireAdmin: vi.fn((_userId: number) => ({ id: 7, role: "admin" })),
            canManageStack: vi.fn((_user: unknown, _endpoint: string, name: string) => manageable.has(name)),
            requireStackAccess: vi.fn((_userId: number, _endpoint: string, name: string) => {
                if (!manageable.has(name)) {
                    throw new Error("You do not have permission to manage this stack.");
                }
                return { id: 7, role: "admin" };
            }),
            getStackTags: vi.fn((_endpoint: string, _stackName: string) => ["media"]),
            requireStackCreate: vi.fn((_userId: number, _target: string, _tags: string[]) => {}),
        },
        stackService: {
            getStackList: vi.fn(async () => stacks),
            getStack: vi.fn(async (name: string) => {
                const stack = stacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
        },
        peers: { get: (nodeId: string) => rows.get(nodeId) },
        peerManager: {
            hasPeer: (nodeId: string) => rows.has(nodeId),
            getStatus: (nodeId: string) => statuses.get(nodeId) ?? "offline",
            call: vi.fn((endpoint: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
                events.push({ endpoint, event, args });
                void peerHandler(endpoint, event, args).then((reply) => onReply([reply]));
            }),
        },
        config: { stacksDir: "/virtual/stacks" },
        sessions: new Map(),
        fileService: {
            listDir: vi.fn(
                async (
                    _stackName: string,
                    _subPath = "",
                ): Promise<{
                    entries: Array<{ name: string; isDirectory: boolean; size: number; mtimeMs: number }>;
                    truncated: boolean;
                }> => ({ entries: [], truncated: false }),
            ),
            read: vi.fn(async (_stackName: string, _rel: string): Promise<{ content: string; size: number; mtimeMs: number }> => ({
                content: "",
                size: 0,
                mtimeMs: 0,
            })),
        },
        accessControl: { setStackTagsInternal: vi.fn(), clearStackTags: vi.fn() },
    };
    return {
        runtime,
        typed: runtime as unknown as Runtime,
        stacks,
        rows,
        statuses,
        manageable,
        events,
        setPeerHandler(handler: PeerHandler) {
            peerHandler = handler;
        },
    };
}

function addStack(harness: ReturnType<typeof setup>, name: string, manageable = true) {
    harness.stacks.set(name, makeStack(name));
    if (manageable) {
        harness.manageable.add(name);
    }
}

function configureComposeStack(
    harness: ReturnType<typeof setup>,
    name: string,
    hostPort: string,
    serviceExtra: Record<string, unknown> = {},
) {
    const stack = harness.stacks.get(name);
    if (!stack) {
        throw new Error("Missing stack " + name);
    }
    stack.name = name;
    stack.path = "/virtual/stacks/" + name;
    stack.status = 3;
    stack.getComposeOptions = () => ["compose", "config", "--format", "json"];
    const previous = runCommandMock.getMockImplementation();
    runCommandMock.mockImplementation(async (file, args, options) => {
        if (options?.cwd === stack.path) {
            return {
                stdout: JSON.stringify({
                    services: { app: { ports: [{ target: 80, published: hostPort, protocol: "tcp" }], ...serviceExtra } },
                }),
                stderr: "",
                code: 0,
                signal: null,
            };
        }
        if (previous) {
            return previous(file, args, options);
        }
        return { stdout: "", stderr: "unavailable", code: 1, signal: null };
    });
}

function configureSourceFiles(harness: ReturnType<typeof setup>, filesByStack: Record<string, Record<string, string>>) {
    harness.runtime.fileService.listDir.mockImplementation(async (stackName: string) => {
        const files = filesByStack[stackName] ?? {};
        return {
            entries: Object.keys(files).map((name) => ({
                name,
                isDirectory: false,
                size: Buffer.byteLength(files[name]),
                mtimeMs: 1,
            })),
            truncated: false,
        };
    });
    harness.runtime.fileService.read.mockImplementation(async (stackName: string, rel: string) => {
        const content = filesByStack[stackName]?.[rel] ?? "";
        return { content, size: Buffer.byteLength(content), mtimeMs: 1 };
    });
}

function targetEntry(stackName: string, hostPort: string, running: boolean) {
    const [startText, endText] = hostPort.split("-");
    return {
        stackName,
        service: "app",
        protocol: "tcp",
        hostIp: null,
        hostStart: Number(startText),
        hostEnd: Number(endText ?? startText),
        hostPort,
        running,
    };
}

function addOnlineTarget(
    harness: ReturnType<typeof setup>,
    nodeId = "node-b",
    capabilities = ["snapshot-store", "move-v2"],
    scopes = ["read", "write", "admin"],
) {
    harness.rows.set(nodeId, peerRow(nodeId, "Node " + nodeId, scopes, capabilities));
    harness.statuses.set(nodeId, "online");
}

beforeEach(() => {
    moveStackMock.mockReset();
    runCommandMock.mockReset();
    runCommandMock.mockResolvedValue({ stdout: "", stderr: "unavailable", code: 1, signal: null });
});

describe("drainNode", () => {
    it("dry-run reports a plan for local managed stacks the user can manage", async () => {
        const harness = setup();
        addStack(harness, "web");
        addStack(harness, "api");
        addStack(harness, "secret", false);
        addOnlineTarget(harness);

        const result = await drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true });
        expect(result).toEqual({
            target: "node-b",
            dryRun: true,
            stacks: [
                { stackName: "api", status: "planned", mode: "v2" },
                { stackName: "web", status: "planned", mode: "v2" },
            ],
            moved: 0,
            failed: 0,
            stopped: false,
        });
        expect(moveStackMock).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.clearStackTags).not.toHaveBeenCalled();
        expect(harness.events.map((entry) => entry.event)).toEqual(["getStack", "getStack"]);
    });

    it("dry-run reports target, collision, create-access and capability failures without moving", async () => {
        const harness = setup();
        addStack(harness, "web");
        addStack(harness, "collide");
        addStack(harness, "forbidden");
        addOnlineTarget(harness);
        harness.setPeerHandler(async (_endpoint, event, args) => {
            if (event !== "getStack") {
                return { ok: false, msg: "unexpected event" };
            }
            if (args[0] === "collide") {
                return { ok: true, stack: { isManagedByDockge: true, operation: null } };
            }
            return { ok: false, msg: "Stack not found" };
        });
        harness.runtime.authz.getStackTags.mockImplementation((_endpoint: string, stackName: string) =>
            stackName === "forbidden" ? ["denied"] : ["media"],
        );
        harness.runtime.authz.requireStackCreate.mockImplementation((_userId: number, _target: string, tags: string[]) => {
            if (tags.includes("denied")) {
                throw new Error("You do not have permission to create a stack with tag: denied");
            }
        });

        const result = await drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true });
        expect(result.stacks).toEqual([
            { stackName: "collide", status: "failed", reason: "Target node already has a stack named collide" },
            { stackName: "forbidden", status: "failed", reason: "You do not have permission to create a stack with tag: denied" },
            { stackName: "web", status: "planned", mode: "v2" },
        ]);
        expect(result.moved).toBe(0);
        expect(result.failed).toBe(2);
        expect(result.stopped).toBe(false);
        expect(moveStackMock).not.toHaveBeenCalled();

        // Offline target, missing admin scope and missing move-v2 capability with keepSource.
        harness.statuses.set("node-b", "offline");
        const offline = await drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true, stackNames: ["web"] });
        expect(offline.stacks[0]).toMatchObject({ stackName: "web", status: "failed", reason: expect.stringMatching(/offline/) });

        harness.statuses.set("node-b", "online");
        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read"], ["move-v2"]));
        const noAdmin = await drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true, stackNames: ["web"] });
        expect(noAdmin.stacks[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/admin scope/) });

        harness.rows.set("node-b", peerRow("node-b", "Node B", ["read", "write", "admin"], []));
        const legacy = await drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true, stackNames: ["web"] });
        expect(legacy.stacks).toEqual([{ stackName: "web", status: "planned", mode: "legacy" }]);
        const keepSource = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            keepSource: true,
            stackNames: ["web"],
        });
        expect(keepSource.stacks[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/move-v2/) });
        expect(moveStackMock).not.toHaveBeenCalled();
    });

    it("reports explicit stack access, existence and name failures per stack", async () => {
        const harness = setup();
        addStack(harness, "web");
        addStack(harness, "secret", false);
        harness.manageable.add("missing");
        addOnlineTarget(harness);

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["secret", "missing", "../bad", "web"],
        });
        expect(result.stacks).toEqual([
            { stackName: "secret", status: "failed", reason: "You do not have permission to manage this stack." },
            { stackName: "missing", status: "failed", reason: "Stack not found" },
            { stackName: "../bad", status: "failed", reason: "Invalid stack name" },
            { stackName: "web", status: "planned", mode: "v2" },
        ]);
        expect(result.failed).toBe(3);
        expect(result.moved).toBe(0);
        // Invalid explicit names never reach the filesystem or the target peer.
        expect(harness.events).toHaveLength(1);
        expect(moveStackMock).not.toHaveBeenCalled();
    });

    it("moves stacks sequentially and stops at the first failure", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        addStack(harness, "c");
        addOnlineTarget(harness);
        moveStackMock.mockImplementation(async (_runtime, _sink, _userId, input) => {
            const stackName = input.stackName as string;
            if (stackName === "b") {
                throw new StackMoveError("move b failed");
            }
            return { stackName, source: "", target: "node-b", mode: "v2" as const };
        });

        const result = await drainNode(harness.typed, sink, 7, { target: "node-b" });
        expect(result).toEqual({
            target: "node-b",
            dryRun: false,
            stacks: [
                { stackName: "a", status: "moved", mode: "v2" },
                { stackName: "b", status: "failed", reason: "move b failed" },
            ],
            moved: 1,
            failed: 1,
            stopped: true,
        });
        expect(moveStackMock).toHaveBeenCalledTimes(2);
        expect(moveStackMock).toHaveBeenNthCalledWith(1, harness.runtime, sink, 7, {
            stackName: "a",
            source: "",
            target: "node-b",
            keepSource: false,
        });
        expect(moveStackMock).toHaveBeenNthCalledWith(2, harness.runtime, sink, 7, {
            stackName: "b",
            source: "",
            target: "node-b",
            keepSource: false,
        });
        expect(moveStackMock.mock.calls.some((call) => (call[3] as { stackName: string }).stackName === "c")).toBe(false);
    });

    it("reports legacy moves and passes keepSource through on success", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        addOnlineTarget(harness);
        moveStackMock.mockImplementation(async (_runtime, _sink, _userId, input) => ({
            stackName: input.stackName as string,
            source: "",
            target: "node-b",
        }));

        const result = await drainNode(harness.typed, sink, 7, { target: "node-b", keepSource: true });
        expect(result).toEqual({
            target: "node-b",
            dryRun: false,
            stacks: [
                { stackName: "a", status: "moved", mode: "legacy" },
                { stackName: "b", status: "moved", mode: "legacy" },
            ],
            moved: 2,
            failed: 0,
            stopped: false,
        });
        expect(moveStackMock).toHaveBeenCalledWith(harness.runtime, sink, 7, {
            stackName: "a",
            source: "",
            target: "node-b",
            keepSource: true,
        });
    });

    it("validates drain input", async () => {
        const harness = setup();
        await expect(drainNode(harness.typed, sink, 7, { target: "" })).rejects.toThrow(/Target node is required/);
        await expect(drainNode(harness.typed, sink, 7, { target: 5 })).rejects.toThrow(/Target node is required/);
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: "yes" })).rejects.toThrow(/dryRun must be a boolean/);
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", keepSource: "yes" })).rejects.toThrow(
            /keepSource must be a boolean/,
        );
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", stackNames: "web" })).rejects.toThrow(
            /stackNames must be an array of stack names/,
        );
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", stackNames: [7] })).rejects.toThrow(
            /stackNames must be an array of stack names/,
        );
        expect(moveStackMock).not.toHaveBeenCalled();
    });

    it("rejects non-admin users inside the service", async () => {
        const harness = setup();
        addStack(harness, "web");
        addOnlineTarget(harness);
        harness.runtime.authz.requireAdmin.mockImplementationOnce(() => {
            throw new Error(ADMIN_REQUIRED_MESSAGE);
        });

        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", dryRun: true })).rejects.toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(harness.runtime.authz.requireUser).toHaveBeenCalledWith(7);
        expect(harness.runtime.authz.requireAdmin).toHaveBeenCalledWith(7);
        expect(harness.runtime.stackService.getStackList).not.toHaveBeenCalled();
        expect(moveStackMock).not.toHaveBeenCalled();
    });

    it("dry-run reports active and declared port conflicts on the target", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080");
        configureComposeStack(harness, "b", "9091");
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event, args) => {
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-b",
                        entries: [targetEntry("existing", "8080", true), targetEntry("old", "9091", false)],
                        warnings: [{ stackName: "other", message: "unresolved" }],
                    },
                };
            }
            if (event === "getStack") {
                expect(args[0]).toBeTypeOf("string");
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
        });
        expect(result).toMatchObject({ target: "node-b", dryRun: true, moved: 0, failed: 1, stopped: false });
        expect(result.stacks[0]).toMatchObject({
            stackName: "a",
            status: "failed",
            reason: expect.stringMatching(/Port conflict on the target node: .*8080.*running stack 'existing'/),
            conflicts: [
                {
                    service: "app",
                    protocol: "tcp",
                    hostPort: "8080",
                    conflicts: [{ stackName: "existing", service: "app", hostPort: "8080", hostIp: null, running: true }],
                },
            ],
        });
        expect("mode" in result.stacks[0]).toBe(false);
        expect(result.stacks[1]).toMatchObject({
            stackName: "b",
            status: "planned",
            mode: "v2",
            conflicts: [
                {
                    service: "app",
                    protocol: "tcp",
                    hostPort: "9091",
                    conflicts: [{ stackName: "old", service: "app", hostPort: "9091", hostIp: null, running: false }],
                },
            ],
        });
        expect(moveStackMock).not.toHaveBeenCalled();
        expect(harness.events.filter((event) => event.event === "nodePorts")).toHaveLength(1);
    });

    it("dry-run treats previously planned stacks as running on the target", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080");
        configureComposeStack(harness, "b", "8080");
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            if (event === "getStack") {
                return { ok: false, msg: "Stack not found" };
            }
            return { ok: false, msg: "unexpected event" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
        });
        expect(result.stacks[0]).toEqual({
            stackName: "a",
            status: "planned",
            mode: "v2",
            conflicts: [],
        });
        expect(result.stacks[1]).toMatchObject({
            stackName: "b",
            status: "failed",
            reason: expect.stringMatching(/Port conflict on the target node: .*running stack 'a'/),
        });
        const conflict = (result.stacks[1] as { conflicts?: Array<{ conflicts: unknown[]; suggestedPort?: string }> }).conflicts?.[0];
        expect(conflict?.conflicts).toEqual([{ stackName: "a", service: "app", hostPort: "8080", hostIp: null, running: true }]);
        expect(conflict?.suggestedPort).toBe("8081");
        expect(result.failed).toBe(1);
        expect(result.moved).toBe(0);
    });

    it("dry-run carries inventory warnings for stacks with unresolved or missing compose ports", async () => {
        const harness = setup();
        addStack(harness, "a");
        const stack = harness.stacks.get("a");
        if (!stack) {
            throw new Error("Missing stack a");
        }
        stack.path = "/virtual/stacks/a";
        stack.status = 3;
        stack.getComposeOptions = () => ["compose", "config", "--format", "json"];
        runCommandMock.mockResolvedValue({ stdout: "", stderr: "unavailable", code: 1, signal: null });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a"],
        });
        expect(result.stacks[0]).toMatchObject({
            stackName: "a",
            status: "planned",
            mode: "v2",
            conflicts: [],
            warnings: [{ stackName: "a", message: expect.stringMatching(/No compose file found/) }],
        });
    });

    it("dry-run fails closed when a capability target cannot return its inventory", async () => {
        const harness = setup();
        addStack(harness, "a");
        configureComposeStack(harness, "a", "8080");
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: false, msg: "Node call timed out" };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a"],
        });
        expect(result.stacks).toEqual([
            { stackName: "a", status: "failed", reason: "Unable to read the port inventory of the target node" },
        ]);
        expect(result.failed).toBe(1);
        expect(result.moved).toBe(0);
        expect(moveStackMock).not.toHaveBeenCalled();
    });
    it("dry-run applies per-stack portRemaps, validates applicability and plans remapped entries", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080");
        configureComposeStack(harness, "b", "9090");
        configureSourceFiles(harness, {
            a: { "compose.yaml": 'services:\n  app:\n    ports:\n      - "8080:80"\n' },
        });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [targetEntry("existing", "8080", true)], warnings: [] } };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
            portRemaps: { a: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] },
        });
        expect(result.stacks[0]).toMatchObject({ stackName: "a", status: "planned", mode: "v2", conflicts: [] });
        expect(result.stacks[1]).toMatchObject({
            stackName: "b",
            status: "failed",
            reason: expect.stringMatching(/Port conflict on the target node: .*running stack 'a'/),
        });
        expect(result.failed).toBe(1);
        expect(moveStackMock).not.toHaveBeenCalled();
    });

    it("dry-run validates variable remaps against the source compose and .env", async () => {
        const harness = setup();
        addStack(harness, "a");
        configureComposeStack(harness, "a", "8080");
        configureSourceFiles(harness, {
            a: {
                "compose.yaml": 'services:\n  app:\n    ports:\n      - "${DRAIN_VAR}:80"\n',
                ".env": "DRAIN_VAR=8080\n",
            },
        });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [targetEntry("existing", "8080", true)], warnings: [] } };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a"],
            portRemaps: { a: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] },
        });
        expect(result.stacks[0]).toMatchObject({ stackName: "a", status: "planned", mode: "v2", conflicts: [] });
    });

    it("dry-run reports unapplicable per-stack remaps as failed rows", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080");
        configureComposeStack(harness, "b", "9090");
        configureSourceFiles(harness, {
            b: {
                "compose.yaml": "services:\n  app:\n    extends:\n      file: common.yaml\n      service: base\n",
            },
        });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return { ok: true, ports: { nodeId: "node-b", entries: [], warnings: [] } };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
            portRemaps: {
                b: [{ service: "app", hostPort: "9090", newHostPort: "9990" }],
            },
        });
        expect(result.stacks[0]).toMatchObject({ stackName: "a", status: "planned" });
        expect(result.stacks[1]).toMatchObject({
            stackName: "b",
            status: "failed",
            reason: expect.stringMatching(/Cannot apply portRemap to source compose file compose\.yaml: .*has no ports to change/),
        });
        expect(result.failed).toBe(1);
        expect(result.moved).toBe(0);
    });

    it("real run forwards parsed per-stack portRemaps after validating them up front", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureSourceFiles(harness, {
            a: { "compose.yaml": 'services:\n  app:\n    ports:\n      - "8080:80"\n' },
            b: { "compose.yaml": 'services:\n  app:\n    ports:\n      - "9090:80"\n' },
        });
        addOnlineTarget(harness);
        moveStackMock.mockImplementation(async (_runtime, _sink, _userId, input) => ({
            stackName: input.stackName as string,
            source: "",
            target: "node-b",
            mode: "v2" as const,
        }));

        const forwarded = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            stackNames: ["a"],
            portRemaps: { a: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] },
        });
        expect(forwarded.stacks).toEqual([{ stackName: "a", status: "moved", mode: "v2" }]);
        expect(moveStackMock).toHaveBeenLastCalledWith(harness.runtime, sink, 7, {
            stackName: "a",
            source: "",
            target: "node-b",
            keepSource: false,
            portRemap: [{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
        });

        moveStackMock.mockClear();
        await expect(
            drainNode(harness.typed, sink, 7, {
                target: "node-b",
                portRemaps: { b: "bad" },
            }),
        ).rejects.toThrow(/Invalid portRemaps for stack 'b': portRemap must be an array/);
        expect(moveStackMock).not.toHaveBeenCalled();
        expect(harness.events).toHaveLength(0);

        // An unapplicable remap on a later stack is rejected before any move runs.
        await expect(
            drainNode(harness.typed, sink, 7, {
                target: "node-b",
                stackNames: ["a", "b"],
                portRemaps: { b: [{ service: "app", hostPort: "1111", newHostPort: "2222" }] },
            }),
        ).rejects.toThrow(/Cannot apply portRemaps to stack 'b':/);
        expect(moveStackMock).not.toHaveBeenCalled();
        expect(harness.events).toHaveLength(0);
    });

    it("rejects invalid portRemaps maps before any drain action", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        addOnlineTarget(harness);

        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", stackNames: ["a"], portRemaps: [] })).rejects.toThrow(
            /portRemaps must be an object mapping stack names to port remap arrays/,
        );
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", stackNames: ["a"], portRemaps: { b: [] } })).rejects.toThrow(
            /Unknown stack in portRemaps: 'b'/,
        );
        const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_value, index) => ["s" + index, []]));
        await expect(drainNode(harness.typed, sink, 7, { target: "node-b", stackNames: ["a"], portRemaps: tooMany })).rejects.toThrow(
            /portRemaps accepts at most 200 stacks/,
        );
        await expect(
            drainNode(harness.typed, sink, 7, {
                target: "node-b",
                dryRun: true,
                stackNames: ["a", "b"],
                portRemaps: { b: [{ service: "app", hostPort: "8080", newHostPort: "9090" }], a: "bad" },
            }),
        ).rejects.toThrow(/Invalid portRemaps for stack 'a': portRemap must be an array/);
        expect(moveStackMock).not.toHaveBeenCalled();
        expect(harness.events).toHaveLength(0);
    });

    it("ignores live-only source bindings while keeping live-only target entries occupied", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080");
        configureComposeStack(harness, "b", "9999");
        const previous = runCommandMock.getMockImplementation();
        runCommandMock.mockImplementation(async (file, args, options) => {
            if (args[0] === "ps") {
                return {
                    stdout: JSON.stringify({
                        Labels: "com.docker.compose.project=a,com.docker.compose.service=app",
                        Ports: "0.0.0.0:9999->99/tcp",
                        State: "running",
                    }),
                    stderr: "",
                    code: 0,
                    signal: null,
                };
            }
            return previous!(file, args, options);
        });
        configureSourceFiles(harness, {
            a: { "compose.yaml": 'services:\n  app:\n    ports:\n      - "8080:80"\n' },
            b: { "compose.yaml": 'services:\n  app:\n    ports:\n      - "9999:99"\n' },
        });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-b",
                        entries: [{ ...targetEntry("live-target", "9999", true), declared: false, observed: true }],
                        warnings: [],
                    },
                };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
            portRemaps: { a: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] },
        });
        // Stack a's live-only 9999 binding must not be remapped, conflict with the
        // target's live-only 9999 entry, or become a planned entry for later stacks.
        expect(result.stacks[0]).toMatchObject({ stackName: "a", status: "planned", conflicts: [] });
        expect(result.stacks[1]).toMatchObject({ stackName: "b", status: "failed" });
        const bConflicts = result.stacks[1] as {
            conflicts?: Array<{ conflicts: Array<{ stackName: string }> }>;
        };
        expect(bConflicts.conflicts?.flatMap((conflict) => conflict.conflicts.map((target) => target.stackName))).toEqual(["live-target"]);
        expect(result.failed).toBe(1);
    });

    it("dry-run reports ingress conflicts without blocking and simulates planned ingress", async () => {
        const harness = setup();
        addStack(harness, "a");
        addStack(harness, "b");
        configureComposeStack(harness, "a", "8080", {
            labels: { "traefik.http.routers.a.rule": "Host(`web.example.com`)" },
        });
        configureComposeStack(harness, "b", "9090", {
            labels: { "traefik.http.routers.b.rule": "Host(`web.example.com`)" },
        });
        addOnlineTarget(harness, "node-b", ["snapshot-store", "move-v2", "port-inventory-v1"]);
        harness.setPeerHandler(async (_endpoint, event) => {
            if (event === "nodePorts") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "node-b",
                        entries: [],
                        ingress: [
                            { stackName: "existing", service: "proxy", host: "web.example.com", source: "traefik", running: true },
                            {
                                stackName: "gwroute",
                                service: "app",
                                host: "web.example.com",
                                source: "gateway",
                                running: true,
                                gatewayRouteId: "route-1",
                                gatewayRouteRole: "entry",
                                gatewayRouteKind: "stack",
                            },
                            {
                                stackName: "internal",
                                service: "app",
                                host: "web.example.com",
                                source: "gateway",
                                running: true,
                                gatewayRouteId: "route-backend",
                                gatewayRouteRole: "backend",
                                gatewayRouteKind: "stack",
                            },
                        ],
                        warnings: [],
                    },
                };
            }
            return { ok: false, msg: "Stack not found" };
        });

        const result = await drainNode(harness.typed, sink, 7, {
            target: "node-b",
            dryRun: true,
            stackNames: ["a", "b"],
        });
        expect(result.stacks[0]).toMatchObject({ stackName: "a", status: "planned", mode: "v2", conflicts: [] });
        expect(result.stacks[0].ingressConflicts).toEqual([
            {
                stackName: "a",
                nodeId: "local",
                service: "app",
                host: "web.example.com",
                source: "traefik",
                conflicts: [
                    { stackName: "existing", nodeId: "node-b", service: "proxy", host: "web.example.com", running: true },
                    { stackName: "gwroute", nodeId: "node-b", service: "app", host: "web.example.com", running: true },
                ],
            },
        ]);
        expect(result.stacks[1]).toMatchObject({ stackName: "b", status: "planned", conflicts: [] });
        expect(result.stacks[1].ingressConflicts?.[0].conflicts).toEqual(
            expect.arrayContaining([
                { stackName: "existing", nodeId: "node-b", service: "proxy", host: "web.example.com", running: true },
                { stackName: "gwroute", nodeId: "node-b", service: "app", host: "web.example.com", running: true },
                { stackName: "a", nodeId: "local", service: "app", host: "web.example.com", running: true },
            ]),
        );
        expect(result.failed).toBe(0);
    });
});
