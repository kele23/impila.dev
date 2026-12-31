import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Runtime } from "../runtime";
import { FileService } from "../services/files";
import { StackService } from "../services/stacks";
import type { SettingsService } from "../services/settings";
import type { TerminalService } from "../services/terminals";
import type { ApiScope, ApiTokenPrincipal } from "../services/api-tokens";
import { buildMcpServer, executeMcpToolForPeer, MCP_SNAPSHOT_REMOTE_TIMEOUT_MS, MCP_TOOLS, mcpToolScopeForPeer } from "./tools";
import { OutputBuffer } from "./output";

const snapshotMocks = vi.hoisted(() => ({
    listSnapshotTargets: vi.fn(),
    createStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
    restoreStackSnapshot: vi.fn(),
    deleteStackSnapshot: vi.fn(),
}));

const snapshotJobMocks = vi.hoisted(() => ({
    runStackSnapshot: vi.fn(),
    listSnapshotRuns: vi.fn(),
    getSnapshotSchedule: vi.fn(),
    upsertSnapshotSchedule: vi.fn(),
    deleteSnapshotSchedule: vi.fn(),
    listSnapshotStatuses: vi.fn(),
    clearStackBackupState: vi.fn(),
}));

vi.mock("../services/snapshots", () => snapshotMocks);
vi.mock("../services/snapshot-jobs", () => snapshotJobMocks);

const moveMocks = vi.hoisted(() => ({
    moveStack: vi.fn(),
}));

const drainMocks = vi.hoisted(() => ({
    drainNode: vi.fn(),
}));

const opsConfigMocks = vi.hoisted(() => ({
    getOpsConfigPublic: vi.fn(),
    setOpsConfig: vi.fn(),
}));

const opsAlertMocks = vi.hoisted(() => ({
    listAlertEvents: vi.fn(),
    testOpsWebhook: vi.fn(),
}));

const opsRunMocks = vi.hoisted(() => ({
    listOpsRuns: vi.fn(),
}));

const opsInventoryMocks = vi.hoisted(() => ({
    getOpsInventory: vi.fn(),
}));

const portInventoryMocks = vi.hoisted(() => ({
    getOpsPorts: vi.fn(),
    previewMoveStackPorts: vi.fn(),
}));

const opsPolicyMocks = vi.hoisted(() => ({
    runOpsPolicyTick: vi.fn(),
}));

const opsHygieneMocks = vi.hoisted(() => ({
    runOpsHygiene: vi.fn(),
}));

const opsLogRotationMocks = vi.hoisted(() => ({
    getOpsLogRotationStatus: vi.fn(),
    runOpsLogRotation: vi.fn(),
}));

const selfUpdateMocks = vi.hoisted(() => ({
    getStatus: vi.fn(),
    check: vi.fn(),
    apply: vi.fn(),
}));

const placementMocks = vi.hoisted(() => {
    class GatewayPlacementError extends Error {
        readonly code: string;
        readonly details?: Record<string, unknown>;
        constructor(code: string, message: string, details?: Record<string, unknown>) {
            super(message);
            this.name = "GatewayPlacementError";
            this.code = code;
            this.details = details;
        }
    }
    return {
        previewGatewayPlacement: vi.fn(),
        executeGatewayPlacement: vi.fn(),
        GatewayPlacementError,
    };
});

vi.mock("../services/stack-move", () => moveMocks);
vi.mock("../services/drain", () => drainMocks);
vi.mock("../services/ops-config", () => opsConfigMocks);
vi.mock("../services/ops-alerts", () => opsAlertMocks);
vi.mock("../services/ops-runs", () => opsRunMocks);
vi.mock("../services/ops-inventory", () => opsInventoryMocks);
vi.mock("../services/port-inventory", () => portInventoryMocks);
vi.mock("../services/ops-policies", () => opsPolicyMocks);
vi.mock("../services/ops-hygiene", () => opsHygieneMocks);
vi.mock("../services/ops-log-rotation", () => opsLogRotationMocks);
vi.mock("../services/gateway-placement-run", () => placementMocks);

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function principal(scopes: ApiScope[]): ApiTokenPrincipal {
    return { tokenId: 11, userId: 7, username: "alice", role: "admin", scopes };
}

function makeRuntime(overrides: Record<string, unknown> = {}) {
    const mcpAudit = { record: vi.fn() };
    const authz = {
        requireUser: vi.fn((userId: number) => ({ id: userId, username: "alice", role: "admin" })),
        requireAdmin: vi.fn(),
        requireStackAccess: vi.fn(),
        requireStackCreate: vi.fn(),
        canViewStack: vi.fn(() => true),
        getStackTags: vi.fn(() => []),
    };
    const accessControl = {
        setStackTagsInternal: vi.fn(),
        clearStackTags: vi.fn(),
    };
    const runtime = {
        packageVersion: "1.5.0",
        mcpAudit,
        selfUpdate: selfUpdateMocks,
        sendStackList: vi.fn(async () => undefined),
        stackService: {
            getStack: vi.fn(),
            getStackList: vi.fn(),
            validateCanonicalWrite: vi.fn(() => true),
        },
        fileService: {
            read: vi.fn(),
            write: vi.fn(),
            listDir: vi.fn(),
            create: vi.fn(),
            rename: vi.fn(),
            delete: vi.fn(),
        },
        terminalService: { getTerminal: vi.fn() },
        gateway: { getStatus: vi.fn(), getOverview: vi.fn(), saveRoute: vi.fn(), deleteRoute: vi.fn(), saveSettings: vi.fn() },
        authz,
        accessControl,
        ...overrides,
    };
    return { runtime: runtime as unknown as Runtime, mcpAudit, sendStackList: runtime.sendStackList as ReturnType<typeof vi.fn>, authz };
}

function realFileRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-mcp-tools-"));
    tempDirs.push(dir);
    const stackService = new StackService(dir, {} as TerminalService, {} as SettingsService);
    const fileService = new FileService(dir, stackService);
    const sendStackList = vi.fn(async () => undefined);
    const mcpAudit = { record: vi.fn() };
    const authz = {
        requireUser: vi.fn((userId: number) => ({ id: userId, username: "alice", role: "admin" })),
        requireAdmin: vi.fn(),
        requireStackAccess: vi.fn(),
        requireStackCreate: vi.fn(),
        canViewStack: vi.fn(() => true),
        getStackTags: vi.fn(() => []),
    };
    const accessControl = {
        setStackTagsInternal: vi.fn(),
        clearStackTags: vi.fn(),
    };
    const runtime = {
        packageVersion: "1.5.0",
        stacksDir: dir,
        mcpAudit,
        sendStackList,
        stackService,
        fileService,
        terminalService: { getTerminal: vi.fn() },
        authz,
        accessControl,
    } as unknown as Runtime;
    return { dir, runtime, sendStackList, mcpAudit };
}

function settingsRuntime(initial: Record<string, unknown>, extras: Record<string, unknown> = {}) {
    const state: Record<string, unknown> = { ...initial };
    const getSettings = vi.fn(async (type: string) => {
        if (type !== "general") {
            throw new Error("unexpected settings type");
        }
        return structuredClone(state);
    });
    const setSettings = vi.fn(async (type: string, data: Record<string, unknown>) => {
        if (type !== "general") {
            throw new Error("unexpected settings type");
        }
        Object.assign(state, data);
    });
    const terminalService = { getTerminal: vi.fn() };
    const made = makeRuntime({
        settings: { getSettings, setSettings },
        terminalService,
        ...extras,
    });
    return { ...made, state, getSettings, setSettings, terminalService };
}

async function withClient<T>(runtime: Runtime, who: ApiTokenPrincipal, fn: (client: Client) => Promise<T>): Promise<T> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer(runtime, who);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
        return await fn(client);
    } finally {
        await client.close();
        await server.close();
    }
}

function parseText(result: unknown) {
    const content = ((result as { content?: unknown }).content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.find((item) => item.type === "text")?.text ?? "";
    return JSON.parse(text) as Record<string, unknown>;
}

function remoteRuntime(
    options: {
        peers?: Array<{
            nodeId: string;
            name: string;
            status?: "online" | "connecting" | "offline";
            url?: string | null;
            version?: string | null;
        }>;
        instanceAllowed?: (nodeId: string) => boolean;
        stackView?: (endpoint: string, stack: string) => boolean;
    } = {},
) {
    const instanceAllowed = options.instanceAllowed ?? (() => true);
    const stackView = options.stackView ?? (() => true);
    const peers = (
        options.peers ?? [{ nodeId: "peer-a", name: "Peer A", status: "online", url: "http://peer-a:5001", version: "1.5.0" }]
    ).map((peer) => ({
        nodeId: peer.nodeId,
        name: peer.name,
        url: peer.url ?? null,
        addresses: [],
        status: peer.status ?? "online",
        version: peer.version ?? null,
        scopes: ["read", "write", "admin"],
        fingerprint: "FP-" + peer.nodeId,
        pairingSas: null,
        lastSeenAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
    }));
    const call = vi.fn((_nodeId: string, _event: string, _args: unknown[], reply: (replyArgs: unknown[]) => void) => {
        reply([{ ok: true }]);
    });
    const peerManager = {
        localNodeId: "local-node",
        call,
        listPayload: vi.fn(() => ({
            local: { nodeId: "local-node", name: "Local", url: "http://local:5001", fingerprint: "FP-LOCAL" },
            peers,
        })),
    };
    const runtimePeers = {
        get: vi.fn((nodeId: string) => (peers.some((peer) => peer.nodeId === nodeId) ? { node_id: nodeId } : undefined)),
    };
    const authz = {
        requireUser: vi.fn((userId: number) => ({ id: userId, username: "alice", role: "user" })),
        requireAdmin: vi.fn(),
        requireInstanceAccess: vi.fn((_userId: number, endpoint: string) => {
            if (!instanceAllowed(endpoint)) {
                throw new Error("You do not have access to this instance.");
            }
        }),
        requireStackAccess: vi.fn(),
        requireStackCreate: vi.fn(),
        canViewStack: vi.fn((_user: unknown, endpoint: string, stack: string) => stackView(endpoint, stack)),
        canAccessInstance: vi.fn((_user: unknown, endpoint: string) => instanceAllowed(endpoint)),
        getStackTags: vi.fn((endpoint: string, stack: string) => [endpoint + ":" + stack]),
    };
    const accessControl = {
        setStackTagsInternal: vi.fn(),
        clearStackTags: vi.fn(),
    };
    const { runtime } = makeRuntime({ peers: runtimePeers, peerManager, authz, accessControl });
    return { runtime, peerManager, peers: runtimePeers, authz, accessControl };
}

describe("MCP tool registration", () => {
    it("exposes only tools allowed by the token scopes", async () => {
        const { runtime } = makeRuntime();
        const readNames = [
            "nodes_list",
            "stacks_list",
            "stack_get",
            "stack_services_status",
            "stack_logs",
            "stack_operation_status",
            "docker_stats",
            "files_list",
            "file_read",
            "stack_snapshot_list",
            "stack_snapshot_schedule_get",
            "stack_snapshot_runs",
            "gateway_status",
            "settings_get",
        ];
        const writeOnlyNames = MCP_TOOLS.filter((tool) => tool.scope === "write").map((tool) => tool.name);
        const adminOnlyNames = MCP_TOOLS.filter((tool) => tool.scope === "admin").map((tool) => tool.name);
        expect(writeOnlyNames).toEqual([
            "stack_save",
            "stack_deploy",
            "stack_start",
            "stack_stop",
            "stack_restart",
            "stack_update",
            "stack_operation_stop",
            "service_start",
            "service_stop",
            "service_restart",
            "file_write",
            "file_create",
            "file_rename",
            "file_delete",
            "stack_snapshot_create",
            "stack_snapshot_schedule_set",
            "stack_snapshot_schedule_delete",
            "gateway_save_route",
            "gateway_delete_route",
        ]);
        expect(adminOnlyNames).toEqual([
            "stack_move",
            "stack_move_preflight",
            "stack_down",
            "stack_delete",
            "stack_exec",
            "node_drain",
            "stack_snapshot_restore",
            "stack_snapshot_delete",
            "gateway_save_settings",
            "ops_config_get",
            "ops_config_set",
            "ops_log_rotation_status",
            "ops_events_list",
            "ops_runs_list",
            "ops_inventory",
            "ops_ports",
            "ops_run_task",
            "ops_self_update_status",
            "ops_self_update_run",
            "gateway_placement_preview",
            "gateway_placement_execute",
            "settings_update",
        ]);

        const readTools = await withClient(runtime, principal(["read"]), async (client) => (await client.listTools()).tools);
        expect(readTools.map((tool) => tool.name)).toEqual(readNames);
        for (const tool of readTools) {
            expect(tool.annotations?.readOnlyHint).toBe(true);
            expect(tool.annotations?.destructiveHint).toBe(false);
        }

        const writeTools = await withClient(runtime, principal(["read", "write"]), async (client) => (await client.listTools()).tools);
        expect(writeTools.map((tool) => tool.name)).toEqual([...readNames, ...writeOnlyNames]);
        expect(writeTools.some((tool) => adminOnlyNames.includes(tool.name))).toBe(false);

        const allTools = await withClient(
            runtime,
            principal(["read", "write", "admin"]),
            async (client) => (await client.listTools()).tools,
        );
        expect(allTools.map((tool) => tool.name)).toEqual([...readNames, ...writeOnlyNames, ...adminOnlyNames]);
        const annotations = Object.fromEntries(allTools.map((tool) => [tool.name, tool.annotations]));
        expect(annotations.stack_get?.readOnlyHint).toBe(true);
        expect(annotations.stack_delete?.destructiveHint).toBe(true);
        expect(annotations.stack_down?.destructiveHint).toBe(true);
        expect(annotations.stack_exec?.destructiveHint).toBe(true);
        expect(annotations.file_delete?.destructiveHint).toBe(true);
        expect(annotations.file_write?.destructiveHint).toBe(true);
        expect(annotations.file_create?.destructiveHint).toBe(false);
        expect(annotations.stack_deploy?.destructiveHint).toBe(false);
        expect(annotations.stack_snapshot_list?.readOnlyHint).toBe(true);
        expect(annotations.stack_snapshot_create?.destructiveHint).toBe(false);
        expect(annotations.stack_snapshot_restore?.destructiveHint).toBe(true);
        expect(annotations.stack_snapshot_delete?.destructiveHint).toBe(true);
        expect(annotations.stack_snapshot_schedule_get?.readOnlyHint).toBe(true);
        expect(annotations.stack_snapshot_schedule_set?.destructiveHint).toBe(false);
        expect(annotations.stack_snapshot_schedule_delete?.destructiveHint).toBe(true);
        expect(annotations.stack_snapshot_runs?.readOnlyHint).toBe(true);
        expect(annotations.stack_move?.destructiveHint).toBe(true);
        expect(annotations.node_drain?.destructiveHint).toBe(true);
        expect(annotations.ops_config_get?.readOnlyHint).toBe(true);
        expect(annotations.ops_log_rotation_status?.readOnlyHint).toBe(true);
        expect(annotations.ops_events_list?.readOnlyHint).toBe(true);
        expect(annotations.ops_runs_list?.readOnlyHint).toBe(true);
        expect(annotations.ops_inventory?.readOnlyHint).toBe(true);
        expect(annotations.ops_ports?.readOnlyHint).toBe(true);
        expect(annotations.stack_move_preflight?.readOnlyHint).toBe(true);
        expect(annotations.stack_move_preflight?.destructiveHint).toBe(false);
        expect(annotations.gateway_placement_preview?.readOnlyHint).toBe(true);
        expect(annotations.gateway_placement_preview?.destructiveHint).toBe(false);
        expect(annotations.gateway_placement_execute?.destructiveHint).toBe(true);
        expect(annotations.ops_config_set?.readOnlyHint).toBe(false);
        expect(annotations.ops_run_task?.readOnlyHint).toBe(false);
        expect(annotations.ops_run_task?.destructiveHint).toBe(false);
        expect(annotations.ops_self_update_status?.readOnlyHint).toBe(true);
        expect(annotations.ops_self_update_run?.readOnlyHint).toBe(false);
        expect(annotations.ops_self_update_run?.destructiveHint).toBe(false);
        expect(annotations.settings_get?.readOnlyHint).toBe(true);
        expect(annotations.settings_get?.destructiveHint).toBe(false);
        expect(annotations.settings_update?.readOnlyHint).toBe(false);
        expect(annotations.settings_update?.destructiveHint).toBe(false);
    });
});

describe("MCP tool execution and auditing", () => {
    it("returns JSON text content and records a successful audit entry", async () => {
        const { runtime, mcpAudit, sendStackList } = makeRuntime();
        const fileRead = vi.fn(async () => ({ content: "services: {}", size: 14, mtimeMs: 1234 }));
        runtime.fileService.read = fileRead as unknown as Runtime["fileService"]["read"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "file_read", arguments: { stack: "demo", path: "compose.yaml" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, content: "services: {}", size: 14, mtimeMs: 1234 });
        expect(fileRead).toHaveBeenCalledWith("demo", "compose.yaml");
        expect(mcpAudit.record).toHaveBeenCalledWith({
            tokenId: 11,
            userId: 7,
            tool: "file_read",
            requiredScope: "read",
            ok: true,
            errorCode: null,
            durationMs: expect.any(Number),
        });
        expect(sendStackList).not.toHaveBeenCalled();
    });

    it("maps service conflicts to isError results and failed audit entries", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        const conflict = Object.assign(new Error("The file changed on disk since it was opened"), { code: "conflict" });
        runtime.fileService.write = vi.fn(async () => {
            throw conflict;
        }) as unknown as Runtime["fileService"]["write"];

        const result = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: { stack: "demo", path: "compose.yaml", content: "x", expectedMtimeMs: 1 },
            }),
        );
        expect(result.isError).toBe(true);
        expect(parseText(result)).toMatchObject({
            ok: false,
            error: { code: "conflict", message: "The file changed on disk since it was opened" },
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "file_write", requiredScope: "write", ok: false, errorCode: "conflict" }),
        );
    });

    it("never breaks tool responses when audit recording throws", async () => {
        const { runtime } = makeRuntime();
        Object.assign(runtime, {
            mcpAudit: {
                record() {
                    throw new Error("audit database is down");
                },
            },
        });
        runtime.fileService.read = vi.fn(async () => ({ content: "ok", size: 2, mtimeMs: 1 })) as unknown as Runtime["fileService"]["read"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "file_read", arguments: { stack: "demo", path: "a.txt" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toMatchObject({ ok: true, content: "ok" });
    });

    it("enforces scopes defensively even if a tool were somehow callable", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        runtime.stackService.getStack = vi.fn(async () => ({ name: "demo" })) as unknown as Runtime["stackService"]["getStack"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "stack_delete", arguments: { stack: "demo" } }),
        );
        expect(result.isError).toBe(true);
        // The SDK rejects unregistered tools before our wrapper; either way the tool must not run.
        expect(mcpAudit.record).not.toHaveBeenCalled();
        expect(runtime.stackService.getStack).not.toHaveBeenCalled();
    });

    it("runs stack actions through a headless sink and refreshes the stack list", async () => {
        const { runtime, sendStackList, mcpAudit } = makeRuntime();
        const start = vi.fn(async (sink: { onTerminalWrite: (name: string, data: string) => void }) => {
            sink.onTerminalWrite("compose--demo", "started");
            return 0;
        });
        runtime.stackService.getStack = vi.fn(async () => ({ name: "demo", start })) as unknown as Runtime["stackService"]["getStack"];

        const result = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "stack_start", arguments: { stack: "demo" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, output: "started", exitCode: 0, truncated: false });
        expect(start).toHaveBeenCalledTimes(1);
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "stack_start", requiredScope: "write", ok: true, errorCode: null }),
        );
    });

    it("reports not_found for file tools on a missing stack", async () => {
        const { runtime } = realFileRuntime();
        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "files_list", arguments: { stack: "missing" } }),
        );
        expect(result.isError).toBe(true);
        expect(parseText(result)).toMatchObject({ ok: false, error: { code: "not_found" } });
    });
});

describe("stack_save through the real file service", () => {
    it("creates compose and .env, then requires a matching mtime for overwrites", async () => {
        const { dir, runtime, sendStackList } = realFileRuntime();

        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const createdBody = parseText(created);
        expect(createdBody).toMatchObject({ ok: true, stack: "demo", composeFile: "compose.yaml", canonical: true });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("image: nginx");
        expect(fs.readFileSync(path.join(dir, "demo", ".env"), "utf8")).toBe("FOO=bar\n");
        expect(sendStackList).toHaveBeenCalledTimes(1);
        const mtimeMs = fs.statSync(path.join(dir, "demo", "compose.yaml")).mtimeMs;

        const missingMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx:latest\n" },
            }),
        );
        expect(missingMtime.isError).toBe(true);
        expect(parseText(missingMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("nginx\n");

        const staleMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtimeMs - 5000,
                },
            }),
        );
        expect(staleMtime.isError).toBe(true);
        expect(parseText(staleMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtimeMs,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(parseText(saved)).toMatchObject({ ok: true, stack: "demo", canonical: true });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("nginx:latest");
        expect(fs.readFileSync(path.join(dir, "demo", ".env"), "utf8")).toBe("FOO=bar\n");
        expect(sendStackList).toHaveBeenCalledTimes(2);
    });

    it("creates a file with initial content and validates env before saving", async () => {
        const { dir, runtime } = realFileRuntime();
        const invalid = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "broken", compose: "services:\n  web:\n    image: nginx\n", env: "NOT_AN_ASSIGNMENT" },
            }),
        );
        expect(invalid.isError).toBe(true);
        expect(parseText(invalid)).toMatchObject({ ok: false, error: { code: "validation" } });
        expect(fs.existsSync(path.join(dir, "broken", "compose.yaml"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "broken", ".env"))).toBe(false);

        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const file = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "file_create", arguments: { stack: "demo", path: "notes.txt", content: "hello" } }),
        );
        expect(file.isError).not.toBe(true);
        expect(fs.readFileSync(path.join(dir, "demo", "notes.txt"), "utf8")).toBe("hello");
    });

    it("requires separate mtimes for compose and .env when both already exist", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const envPath = path.join(dir, "demo", ".env");
        const composeMtime = fs.statSync(composePath).mtimeMs;
        const envMtime = fs.statSync(envPath).mtimeMs;

        const missingEnvMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                },
            }),
        );
        expect(missingEnvMtime.isError).toBe(true);
        expect(parseText(missingEnvMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx\n");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const staleEnvMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime - 5000,
                },
            }),
        );
        expect(staleEnvMtime.isError).toBe(true);
        expect(parseText(staleEnvMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx\n");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx:latest");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=changed\n");
    });

    it("never leaves a partial stack_save when .env validation or mtime fails", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const envPath = path.join(dir, "demo", ".env");
        const composeBefore = fs.readFileSync(composePath, "utf8");
        const composeMtime = fs.statSync(composePath).mtimeMs;
        const envMtime = fs.statSync(envPath).mtimeMs;
        const bigEnv = "BIG=" + "x".repeat(800 * 1024) + "\n";

        const tooLarge = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: bigEnv,
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime,
                },
            }),
        );
        expect(tooLarge.isError).toBe(true);
        expect(parseText(tooLarge)).toMatchObject({ ok: false, error: { code: "tooLarge" } });
        expect(fs.readFileSync(composePath, "utf8")).toBe(composeBefore);
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const newTooLarge = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "newbig", compose: "services:\n  web:\n    image: nginx\n", env: bigEnv },
            }),
        );
        expect(newTooLarge.isError).toBe(true);
        expect(parseText(newTooLarge)).toMatchObject({ ok: false, error: { code: "tooLarge" } });
        expect(fs.existsSync(path.join(dir, "newbig"))).toBe(false);

        fs.mkdirSync(path.join(dir, "envonly"));
        fs.writeFileSync(path.join(dir, "envonly", ".env"), "A=1\n");
        const envOnlyMtime = fs.statSync(path.join(dir, "envonly", ".env")).mtimeMs;
        const staleEnvOnly = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "envonly",
                    compose: "services:\n  web:\n    image: nginx\n",
                    env: "A=2\n",
                    expectedMtimeMs: envOnlyMtime - 5000,
                },
            }),
        );
        expect(staleEnvOnly.isError).toBe(true);
        expect(parseText(staleEnvOnly)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.existsSync(path.join(dir, "envonly", "compose.yaml"))).toBe(false);
        expect(fs.readFileSync(path.join(dir, "envonly", ".env"), "utf8")).toBe("A=1\n");
    });

    it("requires expectedMtimeMs for file_write overwrites", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const mtime = fs.statSync(composePath).mtimeMs;

        const missingMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: { stack: "demo", path: "compose.yaml", content: "services:\n  web:\n    image: nginx:latest\n" },
            }),
        );
        expect(missingMtime.isError).toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("image: nginx\n");

        const staleMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: {
                    stack: "demo",
                    path: "compose.yaml",
                    content: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtime - 5000,
                },
            }),
        );
        expect(staleMtime.isError).toBe(true);
        expect(parseText(staleMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("image: nginx\n");

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: {
                    stack: "demo",
                    path: "compose.yaml",
                    content: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtime,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx:latest");
    });
});

describe("MCP scoped access", () => {
    it("intersects token scopes with the user's stack grants", async () => {
        const allowedStack = { name: "allowed", toSimpleJSON: () => ({ name: "allowed", tags: [] }) };
        const deniedStack = { name: "denied", toSimpleJSON: () => ({ name: "denied", tags: [] }) };
        const user = { id: 7, username: "alice", role: "user" };
        const authz = {
            requireUser: vi.fn(() => user),
            requireAdmin: vi.fn(() => {
                throw new Error("Administrator access required");
            }),
            requireStackAccess: vi.fn((_userId: number, _endpoint: string, stack: string) => {
                if (stack === "allowed") {
                    return user;
                }
                throw new Error("You do not have access to this stack.");
            }),
            requireStackCreate: vi.fn(() => {
                throw new Error("Choose at least one tag you are allowed to use.");
            }),
            canViewStack: vi.fn((_user: unknown, _endpoint: string, stack: string) => stack === "allowed"),
            getStackTags: vi.fn(() => ["media"]),
        };
        const { runtime } = makeRuntime({
            authz,
            stackService: {
                getStack: vi.fn(),
                getStackList: vi.fn(
                    async () =>
                        new Map([
                            ["allowed", allowedStack],
                            ["denied", deniedStack],
                        ]),
                ),
                validateCanonicalWrite: vi.fn(() => true),
            },
        });
        const who = { ...principal(["read", "write", "admin"]), role: "user" as const };

        await withClient(runtime, who, async (client) => {
            const list = parseText(await client.callTool({ name: "stacks_list", arguments: {} }));
            expect((list.stacks as Array<{ name: string; tags: string[] }>).map((stack) => stack.name)).toEqual(["allowed"]);
            expect((list.stacks as Array<{ name: string; tags: string[] }>)[0].tags).toEqual(["media"]);

            const denied = await client.callTool({ name: "stack_get", arguments: { stack: "denied" } });
            expect(denied.isError).toBe(true);
            expect(parseText(denied)).toMatchObject({
                ok: false,
                error: { code: "forbidden", message: "You do not have access to this stack." },
            });

            const stats = await client.callTool({ name: "docker_stats", arguments: {} });
            expect(stats.isError).toBe(true);
            expect(parseText(stats)).toMatchObject({ ok: false, error: { code: "forbidden" } });

            const save = await client.callTool({
                name: "stack_save",
                arguments: { stack: "new-stack", compose: "services: {}" },
            });
            expect(save.isError).toBe(true);
            expect(parseText(save)).toMatchObject({ ok: false, error: { code: "forbidden" } });
        });
        expect(authz.requireStackAccess).toHaveBeenCalledTimes(1);
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "", "denied", "view");
        expect(authz.requireStackCreate).toHaveBeenCalledWith(7, "", undefined);
    });
});
describe("MCP node routing", () => {
    it("lists the local node and only the peers the user may access", async () => {
        const { runtime, authz } = remoteRuntime({
            peers: [
                { nodeId: "peer-a", name: "Peer A", status: "online", url: "http://a:5001", version: "1.5.0" },
                { nodeId: "peer-b", name: "Peer B", status: "offline", url: null, version: null },
            ],
            instanceAllowed: (endpoint) => endpoint === "peer-a",
        });
        const result = await withClient(runtime, principal(["read"]), (client) => client.callTool({ name: "nodes_list", arguments: {} }));
        expect(result.isError).not.toBe(true);
        expect(parseText(result).nodes).toEqual([
            { nodeId: "local-node", name: "Local", url: "http://local:5001", status: "online", version: "1.5.0", isLocal: true },
            { nodeId: "peer-a", name: "Peer A", url: "http://a:5001", status: "online", version: "1.5.0", isLocal: false },
        ]);
        expect(authz.canAccessInstance).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), "peer-b");
    });

    it("routes a node-aware tool to the peer and rewrites endpoint and tags", async () => {
        const { runtime, peerManager, authz } = remoteRuntime();
        peerManager.call.mockImplementation((_nodeId: string, _event: string, args: unknown[], reply: (replyArgs: unknown[]) => void) => {
            const toolName = (args as unknown[])[0];
            if (toolName === "stack_get") {
                reply([{ ok: true, stack: { name: "demo", endpoint: "", tags: ["remote"], composeYAML: "services: {}" } }]);
                return;
            }
            reply([{ ok: true }]);
        });
        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "stack_get", arguments: { stack: "demo", node: "peer-a" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toMatchObject({
            ok: true,
            stack: { name: "demo", endpoint: "peer-a", tags: ["peer-a:demo"], composeYAML: "services: {}" },
        });
        expect(peerManager.call).toHaveBeenCalledWith("peer-a", "mcpCall", ["stack_get", { stack: "demo" }], expect.any(Function));
        expect(authz.requireInstanceAccess).toHaveBeenCalledWith(7, "peer-a");
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "peer-a", "demo", "view");
    });

    it("filters remote stack lists with local instance and tag grants", async () => {
        const { runtime, peerManager, authz } = remoteRuntime({
            stackView: (endpoint, stack) => endpoint === "peer-a" && stack === "allowed",
        });
        peerManager.call.mockImplementation((_nodeId: string, _event: string, _args: unknown[], reply: (replyArgs: unknown[]) => void) => {
            reply([
                {
                    ok: true,
                    stacks: [
                        { name: "allowed", endpoint: "", tags: [] },
                        { name: "denied", endpoint: "", tags: [] },
                    ],
                },
            ]);
        });
        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "stacks_list", arguments: { node: "peer-a" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result).stacks).toEqual([{ name: "allowed", endpoint: "peer-a", tags: ["peer-a:allowed"] }]);
        expect(authz.canViewStack).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), "peer-a", "denied");
    });

    it("checks remote stack existence and stores tags locally for a new peer stack", async () => {
        const { runtime, peerManager, authz, accessControl } = remoteRuntime();
        peerManager.call.mockImplementation((_nodeId: string, _event: string, args: unknown[], reply: (replyArgs: unknown[]) => void) => {
            const toolName = (args as unknown[])[0];
            if (toolName === "stacks_list") {
                reply([{ ok: true, stacks: [] }]);
                return;
            }
            if (toolName === "stack_save") {
                reply([{ ok: true, stack: "new", canonical: true }]);
                return;
            }
            reply([{ ok: false, msg: "Unexpected tool" }]);
        });
        const result = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "new", compose: "services: {}", tags: ["media"], node: "peer-a" },
            }),
        );
        expect(result.isError).not.toBe(true);
        expect(peerManager.call.mock.calls[0]?.[2]).toEqual(["stacks_list", {}]);
        expect(peerManager.call.mock.calls[1]?.[2]).toEqual(["stack_save", { stack: "new", compose: "services: {}" }]);
        expect(authz.requireStackCreate).toHaveBeenCalledWith(7, "peer-a", ["media"]);
        expect(accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "peer-a", "new", ["media"]);
    });

    it("maps remote tool errors, scope denials and offline peers", async () => {
        const { runtime, peerManager } = remoteRuntime();
        const write = (args: { node: string }) =>
            withClient(runtime, principal(["read", "write"]), (client) =>
                client.callTool({
                    name: "file_write",
                    arguments: { stack: "demo", path: "compose.yaml", content: "x", expectedMtimeMs: 1, ...args },
                }),
            );
        peerManager.call.mockImplementationOnce(
            (_nodeId: string, _event: string, _args: unknown[], reply: (replyArgs: unknown[]) => void) => {
                reply([{ ok: false, error: { code: "conflict", message: "stale mtime" }, output: "partial" }]);
            },
        );
        expect(parseText(await write({ node: "peer-a" }))).toMatchObject({
            ok: false,
            error: { code: "conflict", message: "stale mtime" },
            output: "partial",
        });
        peerManager.call.mockImplementationOnce(
            (_nodeId: string, _event: string, _args: unknown[], reply: (replyArgs: unknown[]) => void) => {
                reply([{ ok: false, msg: "Peer lacks required scope: write" }]);
            },
        );
        expect(parseText(await write({ node: "peer-a" }))).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Peer lacks required scope: write" },
        });
        peerManager.call.mockImplementationOnce(
            (_nodeId: string, _event: string, _args: unknown[], reply: (replyArgs: unknown[]) => void) => {
                reply([{ ok: false, msg: "Node is offline" }]);
            },
        );
        expect(parseText(await write({ node: "peer-a" }))).toMatchObject({
            ok: false,
            error: { code: "unavailable", message: "Node is offline" },
        });
    });

    it("resolves the local node id locally and rejects unknown or ungranted nodes", async () => {
        const { runtime, peerManager } = remoteRuntime({
            peers: [{ nodeId: "peer-denied", name: "Denied" }],
            instanceAllowed: () => false,
        });
        const listDir = vi.fn(async () => ({ entries: [], truncated: false }));
        runtime.fileService.listDir = listDir as unknown as typeof runtime.fileService.listDir;
        const local = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "files_list", arguments: { stack: "demo", node: "local-node" } }),
        );
        expect(local.isError).not.toBe(true);
        expect(listDir).toHaveBeenCalledWith("demo", undefined);
        expect(peerManager.call).not.toHaveBeenCalled();
        const unknown = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "files_list", arguments: { stack: "demo", node: "missing" } }),
        );
        expect(parseText(unknown)).toMatchObject({
            ok: false,
            error: { code: "not_found", message: "Unknown node: missing" },
        });
        const denied = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "files_list", arguments: { stack: "demo", node: "peer-denied" } }),
        );
        expect(parseText(denied)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "You do not have access to this instance." },
        });
        expect(peerManager.call).not.toHaveBeenCalled();
    });
});

describe("MCP peer relay execution", () => {
    it("exposes node-aware tools with their MCP scope and excludes nodes_list", () => {
        expect(mcpToolScopeForPeer("stack_get")).toBe("read");
        expect(mcpToolScopeForPeer("stack_save")).toBe("write");
        expect(mcpToolScopeForPeer("stack_delete")).toBe("admin");
        expect(mcpToolScopeForPeer("stack_snapshot_schedule_get")).toBe("read");
        expect(mcpToolScopeForPeer("stack_snapshot_runs")).toBe("read");
        expect(mcpToolScopeForPeer("stack_snapshot_schedule_set")).toBe("write");
        expect(mcpToolScopeForPeer("stack_snapshot_schedule_delete")).toBe("write");
        expect(mcpToolScopeForPeer("stack_move")).toBeUndefined();
        expect(mcpToolScopeForPeer("node_drain")).toBeUndefined();
        expect(mcpToolScopeForPeer("nodes_list")).toBeUndefined();
        expect(mcpToolScopeForPeer("missing")).toBeUndefined();
    });

    it("runs tool calls for peers without local user grants and validates arguments", async () => {
        const authz = {
            requireUser: vi.fn(() => {
                throw new Error("local user checks must not run for peer calls");
            }),
            requireAdmin: vi.fn(),
            requireStackAccess: vi.fn(),
            requireStackCreate: vi.fn(),
            canViewStack: vi.fn(),
            getStackTags: vi.fn(),
        };
        const stackService = {
            getStack: vi.fn(),
            getStackList: vi.fn(
                async () =>
                    new Map([
                        ["a", { name: "a", toSimpleJSON: (endpoint: string) => ({ name: "a", endpoint, tags: [] }) }],
                        ["b", { name: "b", toSimpleJSON: (endpoint: string) => ({ name: "b", endpoint, tags: [] }) }],
                    ]),
            ),
            validateCanonicalWrite: vi.fn(() => true),
        };
        const { runtime } = makeRuntime({ authz, stackService });
        const listed = await executeMcpToolForPeer(runtime, "stacks_list", {});
        expect(listed).toMatchObject({
            ok: true,
            stacks: [
                { name: "a", endpoint: "", tags: [] },
                { name: "b", endpoint: "", tags: [] },
            ],
        });
        expect(authz.requireUser).not.toHaveBeenCalled();
        expect(await executeMcpToolForPeer(runtime, "stack_get", { stack: 123 })).toMatchObject({
            ok: false,
            error: { code: "validation" },
        });
        expect(await executeMcpToolForPeer(runtime, "nodes_list", {})).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Tool not allowed over peer tunnel: nodes_list" },
        });
        runtime.fileService.read = vi.fn(async () => {
            throw Object.assign(new Error("stale file"), { code: "conflict" });
        }) as unknown as Runtime["fileService"]["read"];
        expect(await executeMcpToolForPeer(runtime, "file_read", { stack: "demo", path: "x" })).toMatchObject({
            ok: false,
            error: { code: "conflict", message: "stale file" },
        });
        snapshotJobMocks.getSnapshotSchedule.mockResolvedValue({ stackName: "demo" });
        expect(await executeMcpToolForPeer(runtime, "stack_snapshot_schedule_get", { stack: "demo" })).toEqual({
            ok: true,
            schedule: { stackName: "demo" },
        });
    });
});

describe("MCP snapshot tools", () => {
    it("lists, creates, restores, and deletes snapshots through the snapshot service", async () => {
        const { runtime } = makeRuntime();
        snapshotMocks.listStackSnapshots.mockResolvedValue([{ snapshotId: "20260101-000000-abcd", stackName: "demo" }]);
        snapshotJobMocks.runStackSnapshot.mockResolvedValue({
            snapshot: { snapshotId: "20260101-000000-abcd", stackName: "demo" },
            run: { id: 1 },
        });
        snapshotMocks.restoreStackSnapshot.mockResolvedValue({ stackName: "restored" });
        snapshotMocks.deleteStackSnapshot.mockResolvedValue(undefined);
        await withClient(runtime, principal(["read", "write", "admin"]), async (client) => {
            const listed = await client.callTool({ name: "stack_snapshot_list", arguments: { stack: "demo", target: "local" } });
            expect(listed.isError).not.toBe(true);
            expect(parseText(listed)).toEqual({ ok: true, snapshots: [{ snapshotId: "20260101-000000-abcd", stackName: "demo" }] });

            const created = await client.callTool({ name: "stack_snapshot_create", arguments: { stack: "demo", target: "local" } });
            expect(created.isError).not.toBe(true);
            expect(parseText(created)).toEqual({ ok: true, snapshot: { snapshotId: "20260101-000000-abcd", stackName: "demo" } });

            const restored = await client.callTool({
                name: "stack_snapshot_restore",
                arguments: { stack: "demo", snapshotId: "20260101-000000-abcd", targetStack: "restored" },
            });
            expect(restored.isError).not.toBe(true);
            expect(parseText(restored)).toEqual({ ok: true, stackName: "restored", restored: true });

            const deleted = await client.callTool({
                name: "stack_snapshot_delete",
                arguments: { stack: "demo", snapshotId: "20260101-000000-abcd" },
            });
            expect(deleted.isError).not.toBe(true);
            expect(parseText(deleted)).toEqual({ ok: true, deleted: true });
        });
        expect(runtime.stackService.getStack).toHaveBeenCalledWith("demo");
        expect(runtime.stackService.getStack).toHaveBeenCalledTimes(1);
        expect(snapshotMocks.listStackSnapshots).toHaveBeenCalledWith(runtime, { stackName: "demo", target: "local" });
        expect(snapshotJobMocks.runStackSnapshot).toHaveBeenCalledWith(
            runtime,
            expect.any(Object),
            { userId: 7, endpoint: "" },
            { stackName: "demo", target: "local", trigger: "manual" },
        );
        expect(snapshotMocks.restoreStackSnapshot).toHaveBeenCalledWith(
            runtime,
            expect.any(Object),
            { userId: 7, endpoint: "" },
            {
                stackName: "demo",
                snapshotId: "20260101-000000-abcd",
                targetStackName: "restored",
                target: undefined,
                start: undefined,
            },
        );
        expect(snapshotMocks.deleteStackSnapshot).toHaveBeenCalledWith(runtime, {
            stackName: "demo",
            snapshotId: "20260101-000000-abcd",
            target: undefined,
        });
        expect(runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "view");
        expect(runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "manage");
        expect(runtime.authz.requireStackCreate).toHaveBeenCalledWith(7, "", []);
    });

    it("gets, sets, deletes snapshot schedules and lists runs", async () => {
        const { runtime } = makeRuntime();
        const schedule = {
            stackName: "demo",
            target: "local",
            frequency: "daily",
            atTime: "03:30",
            weekday: null,
            timezone: "Europe/Rome",
            enabled: true,
            keepLast: 3,
            keepDaily: 7,
            keepWeekly: 4,
            keepMonthly: 6,
            nextRunAt: "2026-12-28T02:30:00.000Z",
            createdAt: "2026-12-27T00:00:00.000Z",
            updatedAt: "2026-12-27T00:00:00.000Z",
        };
        const runs = [{ id: 2, scheduleId: 1, stackName: "demo", trigger: "schedule", status: "success" }];
        snapshotJobMocks.getSnapshotSchedule.mockResolvedValue(schedule);
        snapshotJobMocks.upsertSnapshotSchedule.mockResolvedValue(schedule);
        snapshotJobMocks.deleteSnapshotSchedule.mockResolvedValue(undefined);
        snapshotJobMocks.listSnapshotRuns.mockResolvedValue(runs);
        await withClient(runtime, principal(["read", "write", "admin"]), async (client) => {
            const got = await client.callTool({ name: "stack_snapshot_schedule_get", arguments: { stack: "demo" } });
            expect(got.isError).not.toBe(true);
            expect(parseText(got)).toEqual({ ok: true, schedule });

            const set = await client.callTool({
                name: "stack_snapshot_schedule_set",
                arguments: {
                    stack: "demo",
                    target: "local",
                    frequency: "daily",
                    atTime: "03:30",
                    timezone: "Europe/Rome",
                    enabled: true,
                    keepLast: 3,
                    keepDaily: 7,
                },
            });
            expect(set.isError).not.toBe(true);
            expect(parseText(set)).toEqual({ ok: true, schedule });

            const deleted = await client.callTool({ name: "stack_snapshot_schedule_delete", arguments: { stack: "demo" } });
            expect(deleted.isError).not.toBe(true);
            expect(parseText(deleted)).toEqual({ ok: true });

            const listed = await client.callTool({ name: "stack_snapshot_runs", arguments: { stack: "demo", limit: 5 } });
            expect(listed.isError).not.toBe(true);
            expect(parseText(listed)).toEqual({ ok: true, runs });
        });
        expect(snapshotJobMocks.getSnapshotSchedule).toHaveBeenCalledWith(runtime, { stackName: "demo" });
        expect(snapshotJobMocks.upsertSnapshotSchedule).toHaveBeenCalledWith(runtime, {
            stackName: "demo",
            schedule: {
                target: "local",
                frequency: "daily",
                atTime: "03:30",
                timezone: "Europe/Rome",
                enabled: true,
                keepLast: 3,
                keepDaily: 7,
            },
        });
        expect(snapshotJobMocks.deleteSnapshotSchedule).toHaveBeenCalledWith(runtime, { stackName: "demo" });
        expect(snapshotJobMocks.listSnapshotRuns).toHaveBeenCalledWith(runtime, { stackName: "demo", limit: 5 });
        expect(runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "view");
        expect(runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "manage");
    });

    it("rejects an unknown schedule weekday and clears backup state after deleting a stack", async () => {
        const { runtime } = makeRuntime();
        const del = vi.fn(async () => 0);
        runtime.stackService.getStack = vi.fn(async () => ({
            name: "demo",
            delete: del,
        })) as unknown as Runtime["stackService"]["getStack"];
        await withClient(runtime, principal(["read", "write", "admin"]), async (client) => {
            const invalid = await client.callTool({
                name: "stack_snapshot_schedule_set",
                arguments: { stack: "demo", frequency: "weekly", atTime: "03:30", weekday: 9, timezone: "UTC" },
            });
            expect(invalid.isError).toBe(true);
            expect(snapshotJobMocks.upsertSnapshotSchedule).not.toHaveBeenCalled();

            const deleted = await client.callTool({ name: "stack_delete", arguments: { stack: "demo" } });
            expect(deleted.isError).not.toBe(true);
        });
        expect(del).toHaveBeenCalledTimes(1);
        expect(snapshotJobMocks.clearStackBackupState).toHaveBeenCalledWith(runtime, "demo");
        expect(runtime.accessControl.clearStackTags).toHaveBeenCalledWith("", "demo");
    });

    it("checks target create access and copies source tags after a remote restore", async () => {
        const { runtime, peerManager, authz, accessControl } = remoteRuntime();
        peerManager.call.mockImplementation((_nodeId: string, _event: string, args: unknown[], reply: (replyArgs: unknown[]) => void) => {
            const toolName = (args as unknown[])[0];
            if (toolName === "stack_snapshot_restore") {
                reply([{ ok: true, stackName: "restored", restored: true }]);
                return;
            }
            reply([{ ok: true }]);
        });
        const result = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({
                name: "stack_snapshot_restore",
                arguments: {
                    stack: "demo",
                    snapshotId: "20260101-000000-abcd",
                    targetStack: "restored",
                    node: "peer-a",
                },
            }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, stackName: "restored", restored: true });
        expect(peerManager.call).toHaveBeenCalledWith(
            "peer-a",
            "mcpCall",
            ["stack_snapshot_restore", { stack: "demo", snapshotId: "20260101-000000-abcd", targetStack: "restored" }],
            expect.any(Function),
        );
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "peer-a", "demo", "manage");
        expect(authz.requireStackCreate).toHaveBeenCalledWith(7, "peer-a", ["peer-a:demo"]);
        expect(accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "peer-a", "restored", ["peer-a:demo"]);
    });

    it("denies a restore when the user cannot create a stack with the source tags", async () => {
        const { runtime, peerManager, authz } = remoteRuntime();
        authz.requireStackCreate.mockImplementation(() => {
            throw new Error("Choose at least one tag you are allowed to use.");
        });
        const result = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({
                name: "stack_snapshot_restore",
                arguments: { stack: "demo", snapshotId: "20260101-000000-abcd", targetStack: "restored", node: "peer-a" },
            }),
        );
        expect(parseText(result)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Choose at least one tag you are allowed to use." },
        });
        expect(peerManager.call).not.toHaveBeenCalled();
    });

    it("requires instance access for a paired backup-store target", async () => {
        const { runtime, peerManager } = remoteRuntime({
            peers: [
                { nodeId: "peer-a", name: "Peer A", status: "online" },
                { nodeId: "peer-store", name: "Store peer", status: "online" },
            ],
            instanceAllowed: (endpoint) => endpoint !== "peer-store",
        });
        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "stack_snapshot_list", arguments: { stack: "demo", target: "peer-store" } }),
        );
        expect(result.isError).toBe(true);
        expect(parseText(result)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "You do not have access to this instance." },
        });
        expect(peerManager.call).not.toHaveBeenCalled();
    });

    it("relays schedule and run tools to a paired node and guards schedule targets", async () => {
        const { runtime, peerManager, authz } = remoteRuntime({
            peers: [
                { nodeId: "peer-a", name: "Peer A", status: "online" },
                { nodeId: "peer-store", name: "Store peer", status: "online" },
            ],
            instanceAllowed: (endpoint) => endpoint !== "peer-store",
        });
        peerManager.call.mockImplementation((_nodeId: string, _event: string, args: unknown[], reply: (replyArgs: unknown[]) => void) => {
            const toolName = (args as unknown[])[0];
            if (toolName === "stack_snapshot_schedule_set") {
                reply([{ ok: true, schedule: { stackName: "demo" } }]);
                return;
            }
            if (toolName === "stack_snapshot_runs") {
                reply([{ ok: true, runs: [] }]);
                return;
            }
            reply([{ ok: true }]);
        });
        await withClient(runtime, principal(["read", "write"]), async (client) => {
            const set = await client.callTool({
                name: "stack_snapshot_schedule_set",
                arguments: { stack: "demo", frequency: "daily", atTime: "03:00", timezone: "UTC", node: "peer-a" },
            });
            expect(set.isError).not.toBe(true);
            expect(parseText(set)).toEqual({ ok: true, schedule: { stackName: "demo" } });

            const runs = await client.callTool({
                name: "stack_snapshot_runs",
                arguments: { stack: "demo", limit: 10, node: "peer-a" },
            });
            expect(runs.isError).not.toBe(true);
            expect(parseText(runs)).toEqual({ ok: true, runs: [] });

            const denied = await client.callTool({
                name: "stack_snapshot_schedule_set",
                arguments: { stack: "demo", target: "peer-store", frequency: "daily", atTime: "03:00", timezone: "UTC" },
            });
            expect(denied.isError).toBe(true);
            expect(parseText(denied)).toMatchObject({
                ok: false,
                error: { code: "forbidden", message: "You do not have access to this instance." },
            });
        });
        expect(peerManager.call).toHaveBeenCalledWith(
            "peer-a",
            "mcpCall",
            ["stack_snapshot_schedule_set", { stack: "demo", frequency: "daily", atTime: "03:00", timezone: "UTC" }],
            expect.any(Function),
        );
        expect(peerManager.call).toHaveBeenCalledWith(
            "peer-a",
            "mcpCall",
            ["stack_snapshot_runs", { stack: "demo", limit: 10 }],
            expect.any(Function),
        );
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "peer-a", "demo", "manage");
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "peer-a", "demo", "view");
        expect(authz.requireInstanceAccess).toHaveBeenCalledWith(7, "peer-store");
        expect(snapshotJobMocks.upsertSnapshotSchedule).not.toHaveBeenCalled();
    });

    it("uses an extended remote timeout for long snapshot operations", () => {
        expect(MCP_SNAPSHOT_REMOTE_TIMEOUT_MS).toBe(30 * 60 * 1000);
    });
});

describe("MCP move and drain tools", () => {
    it("moves stacks with a headless sink and forwards keepSource and copyData", async () => {
        const { runtime, sendStackList } = makeRuntime();
        moveMocks.moveStack.mockClear();
        moveMocks.moveStack.mockResolvedValue({ stackName: "web", source: "", target: "peer-a", mode: "v2" });
        await withClient(runtime, principal(["read", "write", "admin"]), async (client) => {
            const moved = await client.callTool({
                name: "stack_move",
                arguments: { stack: "web", target: "peer-a", keepSource: true },
            });
            expect(moved.isError).not.toBe(true);
            expect(parseText(moved)).toEqual({ ok: true, stackName: "web", source: "", target: "peer-a", mode: "v2" });

            const legacy = await client.callTool({
                name: "stack_move",
                arguments: { stack: "api", source: "peer-b", target: "", copyData: true },
            });
            expect(legacy.isError).not.toBe(true);
            expect(parseText(legacy)).toEqual({ ok: true, stackName: "web", source: "", target: "peer-a", mode: "v2" });
        });
        expect(moveMocks.moveStack).toHaveBeenNthCalledWith(1, runtime, expect.any(OutputBuffer), 7, {
            stackName: "web",
            source: "",
            target: "peer-a",
            keepSource: true,
            copyData: undefined,
            portRemap: undefined,
        });
        expect(moveMocks.moveStack).toHaveBeenNthCalledWith(2, runtime, expect.any(OutputBuffer), 7, {
            stackName: "api",
            source: "peer-b",
            target: "",
            keepSource: undefined,
            copyData: true,
            portRemap: undefined,
        });

        const portRemap = [{ service: "app", hostPort: "8080", newHostPort: "9090" }];
        await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move", arguments: { stack: "api", target: "peer-a", portRemap } }),
        );
        expect(moveMocks.moveStack).toHaveBeenNthCalledWith(3, runtime, expect.any(OutputBuffer), 7, {
            stackName: "api",
            source: "",
            target: "peer-a",
            keepSource: undefined,
            copyData: undefined,
            portRemap,
        });
        expect(sendStackList).not.toHaveBeenCalled();
    });

    it("previews move port conflicts with the same authz and rejects invalid remaps", async () => {
        const { runtime } = makeRuntime();
        portInventoryMocks.previewMoveStackPorts.mockReset();
        const preview = {
            supported: true,
            conflicts: [
                {
                    service: "app",
                    protocol: "tcp",
                    hostPort: "8080",
                    hostIp: null,
                    conflicts: [{ stackName: "busy", service: "api", hostPort: "8080", hostIp: null, running: true }],
                    suggestedPort: "8081",
                },
            ],
            sourceWarnings: [{ stackName: "web", message: "unresolved" }],
            targetWarnings: [],
        };
        portInventoryMocks.previewMoveStackPorts.mockResolvedValue(preview);
        const responses = await withClient(runtime, principal(["read", "write", "admin"]), async (client) => [
            await client.callTool({ name: "stack_move_preflight", arguments: { stack: "web", target: "peer-a" } }),
            await client.callTool({
                name: "stack_move_preflight",
                arguments: { stack: "web", source: "peer-b", target: "peer-a" },
            }),
        ]);
        expect(responses[0].isError).not.toBe(true);
        expect(parseText(responses[0])).toEqual({ ok: true, ...preview });
        expect(responses[1].isError).not.toBe(true);
        expect(portInventoryMocks.previewMoveStackPorts).toHaveBeenNthCalledWith(1, runtime, 7, {
            stackName: "web",
            source: "",
            target: "peer-a",
        });
        expect(portInventoryMocks.previewMoveStackPorts).toHaveBeenNthCalledWith(2, runtime, 7, {
            stackName: "web",
            source: "peer-b",
            target: "peer-a",
        });

        portInventoryMocks.previewMoveStackPorts.mockClear();
        const invalid = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move_preflight", arguments: { stack: "../evil", target: "peer-a" } }),
        );
        expect(invalid.isError).toBe(true);
        expect(parseText(invalid)).toMatchObject({
            ok: false,
            error: { code: "validation", message: "Invalid stack name" },
        });
        expect(portInventoryMocks.previewMoveStackPorts).not.toHaveBeenCalled();

        moveMocks.moveStack.mockClear();
        const badRemap = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({
                name: "stack_move",
                arguments: {
                    stack: "web",
                    target: "peer-a",
                    portRemap: [{ service: "web", protocol: "icmp", hostPort: "8080", newHostPort: "9090" }],
                },
            }),
        );
        expect(badRemap.isError).toBe(true);
        const extraRemap = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({
                name: "stack_move",
                arguments: {
                    stack: "web",
                    target: "peer-a",
                    portRemap: [{ service: "web", hostPort: "8080", newHostPort: "9090", extra: true }],
                },
            }),
        );
        expect(extraRemap.isError).toBe(true);
        const tooMany = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({
                name: "stack_move",
                arguments: {
                    stack: "web",
                    target: "peer-a",
                    portRemap: Array.from({ length: 51 }, (_value, index) => ({
                        service: "svc" + index,
                        hostPort: "8080",
                        newHostPort: "9090",
                    })),
                },
            }),
        );
        expect(tooMany.isError).toBe(true);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();

        const { runtime: nonAdminRuntime } = makeRuntime();
        nonAdminRuntime.authz.requireAdmin = vi.fn(() => {
            throw new Error("Administrator access required");
        }) as unknown as Runtime["authz"]["requireAdmin"];
        portInventoryMocks.previewMoveStackPorts.mockClear();
        const forbiddenPreview = await withClient(nonAdminRuntime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move_preflight", arguments: { stack: "web", target: "peer-a" } }),
        );
        expect(forbiddenPreview.isError).toBe(true);
        expect(parseText(forbiddenPreview)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Administrator access required" },
        });
        expect(portInventoryMocks.previewMoveStackPorts).not.toHaveBeenCalled();
    });

    it("drains a node for admins and maps stacks to stackNames", async () => {
        const { runtime } = makeRuntime();
        drainMocks.drainNode.mockClear();
        const conflict = {
            service: "app",
            protocol: "tcp",
            hostPort: "8080",
            hostIp: null,
            conflicts: [{ stackName: "old", service: "api", hostPort: "8080", hostIp: null, running: false }],
        };
        const result = {
            target: "peer-a",
            dryRun: true,
            stacks: [{ stackName: "web", status: "planned", mode: "v2", conflicts: [conflict] }],
            moved: 0,
            failed: 0,
            stopped: false,
        };
        drainMocks.drainNode.mockResolvedValue(result);
        await withClient(runtime, principal(["read", "write", "admin"]), async (client) => {
            const res = await client.callTool({
                name: "node_drain",
                arguments: { target: "peer-a", dryRun: true, keepSource: true, stacks: ["web"] },
            });
            expect(res.isError).not.toBe(true);
            expect(parseText(res)).toEqual({ ok: true, ...result });

            const defaulted = await client.callTool({
                name: "node_drain",
                arguments: { target: "peer-b" },
            });
            expect(defaulted.isError).not.toBe(true);
        });
        expect(drainMocks.drainNode).toHaveBeenNthCalledWith(1, runtime, expect.any(OutputBuffer), 7, {
            target: "peer-a",
            dryRun: true,
            keepSource: true,
            stackNames: ["web"],
            portRemaps: undefined,
        });
        expect(drainMocks.drainNode).toHaveBeenNthCalledWith(2, runtime, expect.any(OutputBuffer), 7, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: undefined,
            portRemaps: undefined,
        });
    });

    it("forwards per-stack portRemaps and validates the node_drain schema", async () => {
        const { runtime } = makeRuntime();
        drainMocks.drainNode.mockClear();
        const result = {
            target: "peer-a",
            dryRun: true,
            stacks: [{ stackName: "web", status: "planned", mode: "v2", conflicts: [] }],
            moved: 0,
            failed: 0,
            stopped: false,
        };
        drainMocks.drainNode.mockResolvedValue(result);
        const portRemaps = { web: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] };
        const res = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "node_drain", arguments: { target: "peer-a", dryRun: true, portRemaps } }),
        );
        expect(res.isError).not.toBe(true);
        expect(parseText(res)).toEqual({ ok: true, ...result });
        expect(drainMocks.drainNode).toHaveBeenCalledWith(runtime, expect.any(OutputBuffer), 7, {
            target: "peer-a",
            dryRun: true,
            keepSource: undefined,
            stackNames: undefined,
            portRemaps,
        });

        drainMocks.drainNode.mockClear();
        const invalidCases = [
            { target: "peer-a", portRemaps: [] },
            {
                target: "peer-a",
                portRemaps: { web: [{ service: "app", protocol: "icmp", hostPort: "8080", newHostPort: "9090" }] },
            },
            {
                target: "peer-a",
                portRemaps: { web: [{ service: "app", hostPort: "8080", newHostPort: "9090", extra: true }] },
            },
            {
                target: "peer-a",
                portRemaps: {
                    web: Array.from({ length: 51 }, (_value, index) => ({
                        service: "svc" + index,
                        hostPort: "8080",
                        newHostPort: "9090",
                    })),
                },
            },
            {
                target: "peer-a",
                portRemaps: Object.fromEntries(Array.from({ length: 201 }, (_value, index) => ["s" + index, []])),
            },
        ];
        for (const args of invalidCases) {
            const invalid = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
                client.callTool({ name: "node_drain", arguments: args }),
            );
            expect(invalid.isError).toBe(true);
        }
        expect(drainMocks.drainNode).not.toHaveBeenCalled();
    });

    it("enforces tool scopes, validates arguments, and reports service errors", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        moveMocks.moveStack.mockClear();
        moveMocks.moveStack.mockReset();
        drainMocks.drainNode.mockReset();

        const writeTools = await withClient(runtime, principal(["read", "write"]), async (client) =>
            (await client.listTools()).tools.map((tool) => tool.name),
        );
        expect(writeTools).not.toContain("stack_move");
        expect(writeTools).not.toContain("node_drain");
        const adminTools = await withClient(runtime, principal(["read", "write", "admin"]), async (client) =>
            (await client.listTools()).tools.map((tool) => tool.name),
        );
        expect(adminTools).toContain("stack_move");
        expect(adminTools).toContain("node_drain");

        const writeOnlyMove = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "stack_move", arguments: { stack: "web", target: "peer-a" } }),
        );
        expect(writeOnlyMove.isError).toBe(true);
        expect((writeOnlyMove.content as Array<{ type: string; text?: string }>)[0]?.text).toContain("Tool stack_move not found");
        expect(moveMocks.moveStack).not.toHaveBeenCalled();

        const invalid = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move", arguments: { stack: "../evil", target: "peer-a" } }),
        );
        expect(invalid.isError).toBe(true);
        expect(parseText(invalid)).toMatchObject({
            ok: false,
            error: { code: "validation", message: "Invalid stack name" },
        });
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "stack_move", requiredScope: "admin", ok: false, errorCode: "validation" }),
        );

        const badType = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move", arguments: { stack: "web", target: "peer-a", keepSource: "yes" } }),
        );
        expect(badType.isError).toBe(true);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();

        moveMocks.moveStack.mockRejectedValue(new Error("Stack not found"));
        const notFound = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "stack_move", arguments: { stack: "missing", target: "peer-a" } }),
        );
        expect(notFound.isError).toBe(true);
        expect(parseText(notFound)).toMatchObject({
            ok: false,
            error: { code: "not_found", message: "Stack not found" },
        });

        drainMocks.drainNode.mockRejectedValue(new Error("Target node is offline"));
        const drainError = await withClient(runtime, principal(["read", "write", "admin"]), (client) =>
            client.callTool({ name: "node_drain", arguments: { target: "peer-a" } }),
        );
        expect(drainError.isError).toBe(true);
        expect(parseText(drainError)).toMatchObject({
            ok: false,
            error: { message: "Target node is offline" },
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(expect.objectContaining({ tool: "node_drain", requiredScope: "admin", ok: false }));
    });
});

const opsPublicConfig = {
    alerts: {
        webhook: { enabled: true, url: "https://hooks.example/impila", secretSet: true },
        telegram: { enabled: true, chatId: "-1001234567890", messageThreadId: 7, botTokenSet: true },
        email: {
            enabled: true,
            host: "smtp.example.com",
            port: 587,
            security: "starttls",
            username: "alerts@example.com",
            from: "impila@example.com",
            recipients: ["ops@example.com"],
            timeoutSeconds: 15,
            tlsVerify: true,
            passwordSet: true,
        },
        thresholds: {
            staleBackupHours: 48,
            storeMinFreeMb: 1024,
            diskUsedPercent: 85,
            nodeOffline: true,
            containers: true,
        },
        cooldownMinutes: 30,
    },
    policies: { demo: { mode: "update", preBackup: true, rollback: true, heal: true, autoSleep: true } },
    hygiene: {
        enabled: true,
        pruneDanglingImages: true,
        pruneBuildCache: true,
        pruneOrphanVolumes: false,
        minFreePercent: 15,
        intervalHours: 24,
    },
    logRotation: { enabled: true, maxSize: "10m", maxFiles: 3 },
    updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 10, healCooldownMinutes: 60 },
    selfUpdate: { enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 },
    autoSleep: { enabled: false, idleMinutes: 60 },
};

describe("ops MCP tools", () => {
    beforeEach(() => {
        for (const mock of [
            opsConfigMocks,
            opsAlertMocks,
            opsRunMocks,
            opsInventoryMocks,
            portInventoryMocks,
            opsPolicyMocks,
            opsHygieneMocks,
            opsLogRotationMocks,
            selfUpdateMocks,
        ]) {
            for (const fn of Object.values(mock)) {
                fn.mockReset();
            }
        }
    });

    it("registers the ops tools only for admin-scoped tokens", async () => {
        const { runtime } = makeRuntime();
        const opsTools = [
            "ops_config_get",
            "ops_config_set",
            "ops_log_rotation_status",
            "ops_events_list",
            "ops_runs_list",
            "ops_inventory",
            "ops_ports",
            "ops_run_task",
            "ops_self_update_status",
            "ops_self_update_run",
            "gateway_placement_preview",
            "gateway_placement_execute",
        ];
        for (const scopes of [["read"], ["read", "write"]] as ApiScope[][]) {
            const names = await withClient(runtime, principal(scopes), async (client) =>
                (await client.listTools()).tools.map((tool) => tool.name),
            );
            for (const name of opsTools) {
                expect(names).not.toContain(name);
            }
        }
        const denied = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "ops_config_get", arguments: {} }),
        );
        expect(denied.isError).toBe(true);
        expect((denied.content as Array<{ type: string; text?: string }>)[0]?.text).toContain("Tool ops_config_get not found");
        expect(opsConfigMocks.getOpsConfigPublic).not.toHaveBeenCalled();

        const { runtime: nonAdminRuntime } = makeRuntime();
        nonAdminRuntime.authz.requireAdmin = vi.fn(() => {
            throw new Error("Administrator access required");
        }) as unknown as Runtime["authz"]["requireAdmin"];
        const forbidden = await withClient(nonAdminRuntime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_config_get", arguments: {} }),
        );
        expect(forbidden.isError).toBe(true);
        expect(parseText(forbidden)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Administrator access required" },
        });
        expect(opsConfigMocks.getOpsConfigPublic).not.toHaveBeenCalled();

        const adminNames = await withClient(runtime, principal(["read", "write", "admin"]), async (client) =>
            (await client.listTools()).tools.map((tool) => tool.name),
        );
        expect(adminNames).toEqual(expect.arrayContaining(opsTools));
    });

    it("gets and sets the masked ops configuration", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        const tool = MCP_TOOLS.find((entry) => entry.name === "ops_config_set");
        expect(tool?.description).toContain("accepted and ignored");
        expect(tool?.description).toContain("secretSet");
        expect(tool?.description).not.toContain("must not be sent");
        opsConfigMocks.getOpsConfigPublic.mockResolvedValue(opsPublicConfig);
        const got = await withClient(runtime, principal(["admin"]), (client) => client.callTool({ name: "ops_config_get", arguments: {} }));
        expect(got.isError).not.toBe(true);
        expect(opsConfigMocks.getOpsConfigPublic).toHaveBeenCalledWith(runtime);
        const gotBody = parseText(got);
        expect(gotBody).toEqual({ ok: true, config: opsPublicConfig });
        const webhook = (gotBody.config as { alerts: { webhook: Record<string, unknown> } }).alerts.webhook;
        expect(webhook.secretSet).toBe(true);
        expect("secret" in webhook).toBe(false);
        const alerts = (gotBody.config as { alerts: Record<string, Record<string, unknown>> }).alerts;
        expect(alerts.telegram.botTokenSet).toBe(true);
        expect("botToken" in alerts.telegram).toBe(false);
        expect(alerts.email.passwordSet).toBe(true);
        expect("password" in alerts.email).toBe(false);

        opsConfigMocks.setOpsConfig.mockResolvedValue(opsPublicConfig);
        const input = {
            ...opsPublicConfig,
            alerts: {
                ...opsPublicConfig.alerts,
                webhook: { ...opsPublicConfig.alerts.webhook, secret: "super-secret" },
                telegram: { ...opsPublicConfig.alerts.telegram, botToken: "123456789:AAHsecret-bot-token-1234567890" },
                email: { ...opsPublicConfig.alerts.email, password: "smtp-secret" },
            },
        };
        const saved = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_config_set", arguments: { config: input } }),
        );
        expect(saved.isError).not.toBe(true);
        expect(opsConfigMocks.setOpsConfig).toHaveBeenCalledWith(runtime, input);
        expect(parseText(saved)).toEqual({ ok: true, config: opsPublicConfig });
        expect(JSON.stringify(parseText(saved))).not.toContain("super-secret");
        expect(JSON.stringify(parseText(saved))).not.toContain("AAHsecret-bot-token");
        expect(JSON.stringify(parseText(saved))).not.toContain("smtp-secret");
        expect(mcpAudit.record).toHaveBeenCalledWith(expect.objectContaining({ tool: "ops_config_set", requiredScope: "admin", ok: true }));
    });

    it("reports log rotation compliance for local managed stacks", async () => {
        const { runtime } = makeRuntime();
        const status = {
            enabled: true,
            maxSize: "10m",
            maxFiles: 3,
            checkedAt: "2026-01-01T00:00:00.000Z",
            stacks: [{ stackName: "demo", status: "pending" }],
        };
        opsLogRotationMocks.getOpsLogRotationStatus.mockResolvedValue(status);
        const result = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_log_rotation_status", arguments: {} }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, status });
        expect(opsLogRotationMocks.getOpsLogRotationStatus).toHaveBeenCalledWith(runtime);
    });

    it("validates the config argument and maps service validation errors", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        const badShape = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_config_set", arguments: { config: "not-an-object" } }),
        );
        expect(badShape.isError).toBe(true);
        expect(opsConfigMocks.setOpsConfig).not.toHaveBeenCalled();

        opsConfigMocks.setOpsConfig.mockRejectedValue(
            Object.assign(new Error("Webhook URL must use http or https"), { code: "validation" }),
        );
        const invalid = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_config_set", arguments: { config: { alerts: {} } } }),
        );
        expect(invalid.isError).toBe(true);
        expect(parseText(invalid)).toMatchObject({
            ok: false,
            error: { code: "validation", message: "Webhook URL must use http or https" },
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "ops_config_set", requiredScope: "admin", ok: false, errorCode: "validation" }),
        );
    });

    it("lists alert events and ops runs with filter validation", async () => {
        const { runtime } = makeRuntime();
        const events = [{ id: 1, kind: "backup-failed", dedupeKey: "backup-failed:1", status: "sent" }];
        const runs = [{ id: 2, kind: "prune", stackName: null, status: "success" }];
        opsAlertMocks.listAlertEvents.mockReturnValue(events);
        opsRunMocks.listOpsRuns.mockReturnValue(runs);

        const filteredEvents = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_events_list", arguments: { limit: 5, kind: "backup-failed" } }),
        );
        expect(filteredEvents.isError).not.toBe(true);
        expect(parseText(filteredEvents)).toEqual({ ok: true, events });
        expect(opsAlertMocks.listAlertEvents).toHaveBeenCalledWith(runtime, { limit: 5, kind: "backup-failed" });

        const allEvents = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_events_list", arguments: {} }),
        );
        expect(allEvents.isError).not.toBe(true);
        expect(opsAlertMocks.listAlertEvents).toHaveBeenLastCalledWith(runtime, { limit: undefined, kind: undefined });

        const filteredRuns = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_runs_list", arguments: { limit: 10, kind: "prune" } }),
        );
        expect(filteredRuns.isError).not.toBe(true);
        expect(parseText(filteredRuns)).toEqual({ ok: true, runs });
        expect(opsRunMocks.listOpsRuns).toHaveBeenCalledWith(runtime, { limit: 10, kind: "prune" });

        opsAlertMocks.listAlertEvents.mockClear();
        opsRunMocks.listOpsRuns.mockClear();
        for (const [name, args] of [
            ["ops_events_list", { limit: 0 }],
            ["ops_events_list", { limit: 201 }],
            ["ops_events_list", { limit: 1.5 }],
            ["ops_events_list", { limit: "5" }],
            ["ops_events_list", { kind: "" }],
            ["ops_events_list", { kind: "   " }],
            ["ops_runs_list", { limit: 500 }],
            ["ops_runs_list", { kind: 7 }],
        ] as Array<[string, Record<string, unknown>]>) {
            const result = await withClient(runtime, principal(["admin"]), (client) => client.callTool({ name, arguments: args }));
            expect(result.isError).toBe(true);
        }
        expect(opsAlertMocks.listAlertEvents).not.toHaveBeenCalled();
        expect(opsRunMocks.listOpsRuns).not.toHaveBeenCalled();
    });

    it("returns node and peer inventory", async () => {
        const { runtime } = makeRuntime();
        const inventory = [{ nodeId: "local", name: "Local", status: "local", stacks: 2, runningStacks: 1 }];
        opsInventoryMocks.getOpsInventory.mockResolvedValue(inventory);
        const result = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_inventory", arguments: {} }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, inventory });
        expect(opsInventoryMocks.getOpsInventory).toHaveBeenCalledWith(runtime);

        const ports = [
            { nodeId: "local", name: "Local", status: "local", entries: [], warnings: [] },
            { nodeId: "peer-a", name: "Peer A", status: "unsupported", entries: [], warnings: [] },
            {
                nodeId: "peer-stale",
                name: "Peer Stale",
                status: "offline",
                entries: [{ stackName: "web", service: "app", protocol: "tcp", hostPort: "8080" }],
                warnings: [],
                ingress: [],
                stale: true,
                capturedAt: "2026-01-01T00:00:00.000Z",
                ageMs: 60000,
            },
        ];
        portInventoryMocks.getOpsPorts.mockResolvedValue(ports);
        const portsResult = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_ports", arguments: {} }),
        );
        expect(portsResult.isError).not.toBe(true);
        expect(parseText(portsResult)).toEqual({ ok: true, ports });
        expect(portInventoryMocks.getOpsPorts).toHaveBeenCalledWith(runtime);
    });

    it("exposes gateway placement preview and execute tools with admin scope and structured refusals", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        placementMocks.previewGatewayPlacement.mockReset();
        placementMocks.executeGatewayPlacement.mockReset();
        const plan = { stackName: "web", executable: true };
        placementMocks.previewGatewayPlacement.mockResolvedValue(plan);
        const preview = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "gateway_placement_preview", arguments: { stack: "web" } }),
        );
        expect(preview.isError).not.toBe(true);
        expect(parseText(preview)).toEqual({ ok: true, placement: plan });
        expect(placementMocks.previewGatewayPlacement).toHaveBeenCalledWith(runtime, 7, { stackName: "web" });

        const result = { stackName: "web", placement: plan, target: { nodeId: "node-a" }, auditRunId: 5 };
        placementMocks.executeGatewayPlacement.mockResolvedValue(result);
        const execute = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "gateway_placement_execute", arguments: { stack: "web" } }),
        );
        expect(execute.isError).not.toBe(true);
        expect(parseText(execute)).toEqual({ ok: true, ...result });
        expect(placementMocks.executeGatewayPlacement).toHaveBeenCalledWith(runtime, expect.anything(), 7, {
            stackName: "web",
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "gateway_placement_execute", requiredScope: "admin", ok: true }),
        );

        placementMocks.executeGatewayPlacement.mockRejectedValue(
            new placementMocks.GatewayPlacementError("placement-refused", "Placement refused", {
                reasons: [{ code: "placement-disabled", message: "disabled" }],
            }),
        );
        const refused = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "gateway_placement_execute", arguments: { stack: "web" } }),
        );
        expect(refused.isError).toBe(true);
        expect(parseText(refused)).toMatchObject({
            ok: false,
            error: { code: "placement-refused", message: "Placement refused" },
            reasons: [{ code: "placement-disabled", message: "disabled" }],
        });

        placementMocks.previewGatewayPlacement.mockClear();
        const invalid = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "gateway_placement_preview", arguments: { stack: "../evil" } }),
        );
        expect(invalid.isError).toBe(true);
        expect(placementMocks.previewGatewayPlacement).not.toHaveBeenCalled();
    });

    it("routes manual ops tasks and reports task errors", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        opsPolicyMocks.runOpsPolicyTick.mockResolvedValue(undefined);
        const run = { id: 3, kind: "prune", stackName: null, status: "success" };
        opsHygieneMocks.runOpsHygiene.mockResolvedValue(run);

        const update = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_run_task", arguments: { task: "update-check" } }),
        );
        expect(update.isError).not.toBe(true);
        expect(parseText(update)).toEqual({ ok: true, task: "update-check", run: null });
        expect(opsPolicyMocks.runOpsPolicyTick).toHaveBeenCalledWith(runtime, expect.any(Date), { manual: true });
        expect(opsHygieneMocks.runOpsHygiene).not.toHaveBeenCalled();

        const prune = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_run_task", arguments: { task: "prune" } }),
        );
        expect(prune.isError).not.toBe(true);
        expect(parseText(prune)).toEqual({ ok: true, task: "prune", run });
        expect(opsHygieneMocks.runOpsHygiene).toHaveBeenCalledWith(runtime, expect.any(Date), { manual: true });

        const rotationRun = { id: 4, kind: "log-rotation", stackName: null, status: "success" };
        opsLogRotationMocks.runOpsLogRotation.mockResolvedValue(rotationRun);
        const rotation = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_run_task", arguments: { task: "log-rotation" } }),
        );
        expect(rotation.isError).not.toBe(true);
        expect(parseText(rotation)).toEqual({ ok: true, task: "log-rotation", run: rotationRun });
        expect(opsLogRotationMocks.runOpsLogRotation).toHaveBeenCalledWith(runtime, expect.any(Date), { manual: true });

        opsPolicyMocks.runOpsPolicyTick.mockClear();
        opsHygieneMocks.runOpsHygiene.mockClear();
        for (const args of [{ task: "restart-all" }, {}, { task: 1 }] as Array<Record<string, unknown>>) {
            const invalid = await withClient(runtime, principal(["admin"]), (client) =>
                client.callTool({ name: "ops_run_task", arguments: args }),
            );
            expect(invalid.isError).toBe(true);
        }
        expect(opsPolicyMocks.runOpsPolicyTick).not.toHaveBeenCalled();
        expect(opsHygieneMocks.runOpsHygiene).not.toHaveBeenCalled();

        opsHygieneMocks.runOpsHygiene.mockRejectedValue(new Error("Docker socket unavailable"));
        const failed = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_run_task", arguments: { task: "prune" } }),
        );
        expect(failed.isError).toBe(true);
        expect(parseText(failed)).toMatchObject({
            ok: false,
            error: { code: "internal", message: "Docker socket unavailable" },
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "ops_run_task", requiredScope: "admin", ok: false, errorCode: "internal" }),
        );
    });

    it("reads self-update status and runs check/apply actions", async () => {
        const { runtime } = makeRuntime();
        const status = { supported: true, updateAvailable: true };
        selfUpdateMocks.getStatus.mockResolvedValue(status);
        const statusResult = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_self_update_status", arguments: {} }),
        );
        expect(statusResult.isError).not.toBe(true);
        expect(parseText(statusResult)).toEqual({ ok: true, status });
        expect(selfUpdateMocks.getStatus).toHaveBeenCalledWith();

        selfUpdateMocks.check.mockResolvedValue(status);
        selfUpdateMocks.apply.mockResolvedValue({ ...status, applying: true });
        const checkResult = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_self_update_run", arguments: { action: "check" } }),
        );
        expect(parseText(checkResult)).toEqual({ ok: true, action: "check", status });
        expect(selfUpdateMocks.apply).not.toHaveBeenCalled();

        const applyResult = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_self_update_run", arguments: { action: "apply" } }),
        );
        expect(parseText(applyResult)).toEqual({ ok: true, action: "apply", status: { ...status, applying: true } });
        expect(selfUpdateMocks.apply).toHaveBeenCalledTimes(1);

        selfUpdateMocks.check.mockResolvedValue({ supported: true, updateAvailable: false });
        const noUpdate = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_self_update_run", arguments: { action: "apply" } }),
        );
        expect(parseText(noUpdate)).toEqual({ ok: true, action: "apply", status: { supported: true, updateAvailable: false } });
        expect(selfUpdateMocks.apply).toHaveBeenCalledTimes(1);

        const invalid = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "ops_self_update_run", arguments: { action: "destroy" } }),
        );
        expect(invalid.isError).toBe(true);
    });
});

describe("gateway MCP tools", () => {
    it("exposes gateway tools with stack access checks and executes stack routes", async () => {
        const gateway = {
            getStatus: vi.fn(async () => ({ stack: "demo", routes: [] })),
            getOverview: vi.fn(async () => ({ settings: {}, gateway: {}, routes: [] })),
            saveRoute: vi.fn(async (args: Record<string, unknown>) => ({ id: "route-1", ...args })),
            deleteRoute: vi.fn(async () => ({ id: "route-1", kind: "stack", stack: "demo" })),
            saveSettings: vi.fn(async () => ({ enabled: true })),
        };
        const { runtime, sendStackList, authz } = makeRuntime({ gateway });

        const status = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "gateway_status", arguments: { stack: "demo" } }),
        );
        expect(parseText(status)).toEqual({ ok: true, status: { stack: "demo", routes: [] } });
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "view");
        expect(gateway.getStatus).toHaveBeenCalledWith("demo");

        const input = {
            stack: "demo",
            service: "web",
            targetPort: 3000,
            joinRouteId: "announced-route",
            ingressMode: "hostname",
            hostnames: ["app.example.com"],
            healthPath: "/health",
            algorithm: "least_conn",
            tlsMode: "none",
            enabled: true,
        };
        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "gateway_save_route", arguments: input }),
        );
        expect(gateway.saveRoute).toHaveBeenCalledWith(expect.objectContaining(input));
        expect(gateway.saveRoute).toHaveBeenCalledWith(
            expect.objectContaining({ stack: "demo", joinRouteId: "announced-route", targetPort: 3000 }),
        );
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "", "demo", "manage");
        expect(parseText(saved)).toMatchObject({ ok: true, route: { id: "route-1", stack: "demo" } });

        const deleted = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "gateway_delete_route", arguments: { stack: "demo", id: "route-1" } }),
        );
        expect(gateway.deleteRoute).toHaveBeenCalledWith("route-1", "demo");
        expect(parseText(deleted)).toMatchObject({ ok: true, route: { id: "route-1", stack: "demo" } });

        const invalid = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "gateway_save_route", arguments: { targetPort: 0 } }),
        );
        expect(invalid.isError).toBe(true);
        expect(mcpToolScopeForPeer("gateway_status")).toBe("read");
        expect(mcpToolScopeForPeer("gateway_save_route")).toBe("write");
        expect(await executeMcpToolForPeer(runtime, "gateway_status", { stack: "demo" })).toMatchObject({
            ok: true,
            status: { stack: "demo" },
        });
    });

    it("supports endpoint routes, node-wide status and admin settings", async () => {
        const gateway = {
            getStatus: vi.fn(async () => ({ stack: "demo", routes: [] })),
            getOverview: vi.fn(async () => ({ settings: { enabled: true }, gateway: {}, routes: [] })),
            saveRoute: vi.fn(async (args: Record<string, unknown>) => ({
                id: "endpoint-1",
                kind: "endpoint",
                name: "dsh",
                stack: "",
                service: "dsh",
                ...args,
            })),
            deleteRoute: vi.fn(async () => ({ id: "endpoint-1", kind: "endpoint", stack: "", service: "dsh" })),
            saveSettings: vi.fn(async (args: Record<string, unknown>) => ({ enabled: true, ...args })),
        };
        const { runtime, authz } = makeRuntime({ gateway });

        const overview = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "gateway_status", arguments: {} }),
        );
        expect(parseText(overview)).toMatchObject({ ok: true, overview: { routes: [] } });
        expect(gateway.getOverview).toHaveBeenCalledTimes(1);
        expect(authz.requireAdmin).toHaveBeenCalledWith(7);
        expect(authz.requireStackAccess).not.toHaveBeenCalled();

        const input = {
            name: "dsh",
            ingressMode: "hostname",
            hostnames: ["dsh.home", "dsh.home.arpa"],
            upstreams: ["192.168.68.121:6324"],
            tlsMode: "acme",
            healthChecks: false,
        };
        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "gateway_save_route", arguments: input }),
        );
        expect(gateway.saveRoute).toHaveBeenCalledWith(expect.objectContaining(input));
        expect(parseText(saved)).toMatchObject({ ok: true, route: { kind: "endpoint" }, overview: { routes: [] } });
        expect(gateway.getStatus).not.toHaveBeenCalled();

        const deleted = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "gateway_delete_route", arguments: { id: "endpoint-1" } }),
        );
        expect(gateway.deleteRoute).toHaveBeenCalledWith("endpoint-1", undefined, "endpoint");
        expect(parseText(deleted)).toMatchObject({ ok: true, route: { kind: "endpoint" }, overview: { routes: [] } });

        const settings = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({
                name: "gateway_save_settings",
                arguments: {
                    dnsServers: ["192.168.68.127"],
                    acmeDisableTlsAlpn: true,
                    hstsEnabled: false,
                    trustedProxies: ["10.0.0.0/8", "192.168.68.10"],
                },
            }),
        );
        expect(gateway.saveSettings).toHaveBeenCalledWith(
            expect.objectContaining({
                dnsServers: ["192.168.68.127"],
                hstsEnabled: false,
                trustedProxies: ["10.0.0.0/8", "192.168.68.10"],
            }),
        );
        expect(parseText(settings)).toMatchObject({ ok: true, settings: { enabled: true } });
        expect(await executeMcpToolForPeer(runtime, "gateway_save_settings", { trustedProxies: ["192.168.68.10"] })).toMatchObject({
            ok: true,
        });
        expect(mcpToolScopeForPeer("gateway_save_settings")).toBe("admin");
        expect(await executeMcpToolForPeer(runtime, "gateway_save_settings", { enabled: true })).toMatchObject({ ok: true });
    });
});

describe("MCP settings tools", () => {
    it("returns only the readable settings allowlist and never exposes secrets, unknown keys or global.env", async () => {
        const { runtime, mcpAudit } = settingsRuntime({
            trustProxy: true,
            primaryHostname: "impila.example.com",
            consoleAllow: true,
            consoleAudit: false,
            checkUpdate: true,
            checkBeta: false,
            disableAuth: false,
            globalENV: "API_KEY=topsecret\nFOO=bar",
            apiToken: "imp_secret_token_value",
            jwtSecret: "jwt-secret-value",
            passwordHash: "0123456789abcdef0123456789abcdef",
            nested: { password: "hunter2", public: "visible", privateKeyPem: "-----BEGIN PRIVATE KEY-----\\nabc" },
            certificates: [{ certificatePem: "cert", privateKey: "key" }],
            entries: [{ certificatePem: "cert", privateKey: "key" }],
            passkey: { credentialId: "cred", publicKey: "pk" },
            token: "opaque-token",
            bearer: "some-bearer-value",
            futureSetting: "future-secret",
        });

        const result = await withClient(runtime, principal(["read"]), (client) => client.callTool({ name: "settings_get", arguments: {} }));
        expect(result.isError).not.toBe(true);
        const body = parseText(result) as { ok: boolean; settings: Record<string, unknown> };
        expect(body.ok).toBe(true);
        const settings = body.settings as Record<string, unknown>;
        expect(settings).toEqual({
            trustProxy: true,
            primaryHostname: "impila.example.com",
            consoleAllow: true,
            consoleAudit: false,
            checkUpdate: true,
            checkBeta: false,
        });
        for (const key of [
            "disableAuth",
            "globalENV",
            "apiToken",
            "jwtSecret",
            "passwordHash",
            "nested",
            "certificates",
            "entries",
            "passkey",
            "token",
            "bearer",
            "futureSetting",
        ]) {
            expect(settings[key]).toBeUndefined();
        }

        const serialized = JSON.stringify(body);
        for (const secret of [
            "topsecret",
            "FOO=bar",
            "imp_secret_token_value",
            "jwt-secret-value",
            "hunter2",
            "PRIVATE KEY",
            "opaque-token",
            "some-bearer-value",
            "credentialId",
            "future-secret",
        ]) {
            expect(serialized).not.toContain(secret);
        }
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({
                tool: "settings_get",
                requiredScope: "read",
                ok: true,
                details: { node: "local", count: 6 },
            }),
        );
        expect(JSON.stringify(mcpAudit.record.mock.calls)).not.toContain("jwt-secret-value");
    });

    it("still redacts secret-looking fields inside a readable setting value", async () => {
        const { runtime } = settingsRuntime({
            consoleAudit: { enabled: false, password: "hunter2", nested: { token: "opaque-token" } },
        });
        const result = await withClient(runtime, principal(["read"]), (client) => client.callTool({ name: "settings_get", arguments: {} }));
        expect(result.isError).not.toBe(true);
        const body = parseText(result) as { settings: Record<string, unknown> };
        expect(body.settings.consoleAudit).toEqual({
            enabled: false,
            password: "[redacted]",
            nested: { token: "[redacted]" },
        });
        expect(JSON.stringify(body)).not.toContain("hunter2");
        expect(JSON.stringify(body)).not.toContain("opaque-token");
    });

    it("updates allowlisted settings with admin scope and audits key names only", async () => {
        const { runtime, setSettings, terminalService, mcpAudit } = settingsRuntime({
            trustProxy: false,
            primaryHostname: "old.example",
            consoleAllow: true,
        });

        const result = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({
                name: "settings_update",
                arguments: {
                    settings: { trustProxy: true, primaryHostname: "new.example.com", consoleAllow: false },
                },
            }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toMatchObject({
            ok: true,
            changed: ["trustProxy", "primaryHostname", "consoleAllow"],
            settings: { trustProxy: true, primaryHostname: "new.example.com", consoleAllow: false },
        });
        expect(setSettings).toHaveBeenCalledWith("general", {
            trustProxy: true,
            primaryHostname: "new.example.com",
            consoleAllow: false,
        });
        expect(terminalService.getTerminal).toHaveBeenCalledWith("console");
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({
                tool: "settings_update",
                requiredScope: "admin",
                ok: true,
                details: {
                    node: "local",
                    changed: ["trustProxy", "primaryHostname", "consoleAllow"],
                    attempted: ["trustProxy", "primaryHostname", "consoleAllow"],
                },
            }),
        );
    });

    it("filters settings tools by scope and rejects non-admin updates", async () => {
        const { runtime, setSettings, authz, mcpAudit } = settingsRuntime({ trustProxy: false });
        const readTools = await withClient(runtime, principal(["read"]), async (client) =>
            (await client.listTools()).tools.map((tool) => tool.name),
        );
        expect(readTools).toContain("settings_get");
        expect(readTools).not.toContain("settings_update");

        const writeUpdate = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "settings_update", arguments: { settings: { trustProxy: true } } }),
        );
        expect(writeUpdate.isError).toBe(true);
        expect(JSON.stringify(writeUpdate)).toContain("settings_update");
        expect(setSettings).not.toHaveBeenCalled();

        authz.requireAdmin.mockImplementation(() => {
            throw new Error("Administrator access required");
        });
        const denied = await withClient(runtime, principal(["admin"]), (client) =>
            client.callTool({ name: "settings_update", arguments: { settings: { trustProxy: true } } }),
        );
        expect(denied.isError).toBe(true);
        expect(parseText(denied)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: "Administrator access required" },
        });
        expect(setSettings).not.toHaveBeenCalled();
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "settings_update", requiredScope: "admin", ok: false, errorCode: "forbidden" }),
        );
    });

    it("rejects unknown, protected and malformed settings updates without logging secret values", async () => {
        const { runtime, setSettings, mcpAudit } = settingsRuntime({ trustProxy: false });
        const cases: Array<[Record<string, unknown>, string, string]> = [
            [{ bogus: true }, "validation", "Unknown setting: bogus"],
            [{ disableAuth: true }, "forbidden", "Setting cannot be changed through MCP: disableAuth"],
            [{ apiToken: "top-secret-token" }, "forbidden", "Setting cannot be changed through MCP: apiToken"],
            [{ globalENV: "SECRET=value" }, "forbidden", "Setting cannot be changed through MCP: globalENV"],
            [{ requireAuth: true }, "forbidden", "Setting cannot be changed through MCP: requireAuth"],
            [{ trustProxy: "yes" }, "validation", "Invalid value for trustProxy: expected a boolean"],
            [{ primaryHostname: "bad host" }, "validation", "Invalid value for primaryHostname: must be a valid hostname"],
            [{ primaryHostname: "javascript:foo" }, "validation", "Invalid value for primaryHostname: must be a valid hostname"],
            [{ primaryHostname: "a..b" }, "validation", "Invalid value for primaryHostname: must be a valid hostname"],
            [{ primaryHostname: "a".repeat(64) + ".example" }, "validation", "Invalid value for primaryHostname: must be a valid hostname"],
            [{ primaryHostname: "https://example.com" }, "validation", "Invalid value for primaryHostname: must be a valid hostname"],
            [{}, "validation", "No settings provided"],
        ];
        for (const [settings, code, message] of cases) {
            const result = await withClient(runtime, principal(["admin"]), (client) =>
                client.callTool({ name: "settings_update", arguments: { settings } }),
            );
            expect(result.isError).toBe(true);
            expect(parseText(result)).toMatchObject({ ok: false, error: { code, message: expect.stringContaining(message) } });
        }
        expect(setSettings).not.toHaveBeenCalled();
        const auditText = JSON.stringify(mcpAudit.record.mock.calls);
        expect(auditText).not.toContain("top-secret-token");
        expect(auditText).not.toContain("SECRET=value");
    });

    it("rejects remote node routing and peer relay for settings tools", async () => {
        const { runtime } = settingsRuntime({ trustProxy: true }, { peerManager: { localNodeId: "local-node" } });
        expect(mcpToolScopeForPeer("settings_get")).toBeUndefined();
        expect(mcpToolScopeForPeer("settings_update")).toBeUndefined();

        const local = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "settings_get", arguments: { node: "local-node" } }),
        );
        expect(local.isError).not.toBe(true);
        expect(parseText(local)).toMatchObject({ ok: true, settings: { trustProxy: true } });

        const remote = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "settings_get", arguments: { node: "peer-a" } }),
        );
        expect(remote.isError).toBe(true);
        expect(parseText(remote)).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: expect.stringContaining("local") },
        });

        expect(await executeMcpToolForPeer(runtime, "settings_get", {})).toMatchObject({
            ok: false,
            error: { code: "forbidden", message: expect.stringContaining("peer tunnel") },
        });
    });

    it("does not let audit failures break settings responses", async () => {
        const { runtime } = settingsRuntime({ trustProxy: true });
        Object.assign(runtime, {
            mcpAudit: {
                record() {
                    throw new Error("audit database is down");
                },
            },
        });
        const result = await withClient(runtime, principal(["read"]), (client) => client.callTool({ name: "settings_get", arguments: {} }));
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toMatchObject({ ok: true, settings: { trustProxy: true } });
    });
});
