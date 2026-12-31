import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import { log } from "../log";
import type { Runtime } from "../runtime";
import type { NodePortInventory } from "./port-inventory";
import type { OpsInventoryNode, OpsPlacementConfig } from "./ops-types";
import { executeGatewayPlacement, GatewayPlacementError, previewGatewayPlacement } from "./gateway-placement-run";

const inventoryMocks = vi.hoisted(() => ({ getOpsInventory: vi.fn() }));
const portMocks = vi.hoisted(() => ({
    getNodePortInventory: vi.fn(),
    portBindingFromEntry: (entry: Record<string, unknown>) => ({
        service: entry.service,
        protocol: entry.protocol,
        hostIp: entry.hostIp ?? null,
        hostStart: entry.hostStart,
        hostEnd: entry.hostEnd,
        hostPort: entry.hostPort,
        ...(entry.containerStart !== undefined ? { containerStart: entry.containerStart } : {}),
        ...(entry.containerEnd !== undefined ? { containerEnd: entry.containerEnd } : {}),
    }),
    redactHostPaths: (message: string) => message.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "[path]"),
}));
const runMocks = vi.hoisted(() => ({ recordOpsRun: vi.fn() }));
const alertMocks = vi.hoisted(() => ({ notifyPlacementIssue: vi.fn(), notifyGatewayMoveIssue: vi.fn() }));
const moveMocks = vi.hoisted(() => {
    class StackMoveError extends Error {
        constructor(message: string) {
            super(message);
            this.name = "StackMoveError";
        }
    }
    return { moveStack: vi.fn(), StackMoveError };
});

vi.mock("./ops-inventory", () => inventoryMocks);
vi.mock("./port-inventory", () => portMocks);
vi.mock("./ops-runs", () => runMocks);
vi.mock("./ops-alerts", () => alertMocks);
vi.mock("./stack-move", () => moveMocks);

const SETTINGS: OpsPlacementConfig = {
    enabled: true,
    maxCpuLoadPerCore: 0.85,
    maxMemoryUsedPercent: 85,
    minDiskFreePercent: 15,
    maxStacks: 50,
    maxRunningStacks: 25,
    auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
};
const ALL_CAPABILITIES = ["move-v2", "port-inventory-v1", "gateway-v1", "gateway-data-v1", "gateway-data-ws-v1", "gateway-move-v1"];

function inventory(nodeId: string, overrides: Partial<OpsInventoryNode> = {}): OpsInventoryNode {
    return {
        nodeId,
        name: nodeId === "local-node" ? "Local Node" : "Node " + nodeId,
        status: nodeId === "local-node" ? "local" : "online",
        hostname: nodeId,
        platform: "linux",
        cpus: 4,
        cpuModel: "cpu",
        load1: 0.4,
        totalMemBytes: 8_000_000_000,
        freeMemBytes: 6_000_000_000,
        uptimeSeconds: 1000,
        disk: [{ path: "/data", totalBytes: 100, freeBytes: 50, usedPercent: 50 }],
        stacks: 5,
        runningStacks: 3,
        version: "1.0.0",
        ...overrides,
    };
}

function peerRow(nodeId: string, capabilities = ALL_CAPABILITIES, scopes = ["read", "write", "admin"]): PeerRow {
    return {
        id: 1,
        node_id: nodeId,
        name: "Node " + nodeId,
        url: null,
        addresses: "[]",
        ed_public_key: "ed",
        x_public_key: "x",
        scopes: JSON.stringify(scopes),
        remote_version: "1.0.0",
        remote_name: "Node " + nodeId,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(capabilities),
        gateway_data: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
    };
}

function emptyPortInventory(status: NodePortInventory["status"] = "online"): NodePortInventory {
    return { status, entries: [], warnings: [], ingress: [] };
}

function makeStack(compose?: string) {
    return {
        name: "web",
        composeYAML: compose ?? ["x-impila:", "  movable: true", "services:", "  web:", "    image: nginx"].join("\n"),
        isManagedByDockge: true,
        managedKind: undefined,
        getOperation: vi.fn(() => undefined),
    };
}

function makeHarness(options: { storedConfig?: unknown; compose?: string } = {}) {
    const localInventory = inventory("local-node", { load1: 0.2, stacks: 2, runningStacks: 1 });
    const inventories = new Map<string, OpsInventoryNode>([["local-node", localInventory]]);
    const localPorts: NodePortInventory = { status: "local", entries: [], warnings: [], ingress: [] };
    const ports = new Map<string, NodePortInventory>([["", localPorts]]);
    const rows: PeerRow[] = [];
    const statuses = new Map<string, string>();
    const targetStacks = new Map<string, Set<string>>();
    const replies = new Map<string, Record<string, unknown>>();
    const gatewayReplies = new Map<string, Record<string, unknown>>();
    const localStack = makeStack(options.compose);
    const events: Array<{ endpoint: string; event: string; args: unknown[] }> = [];
    const stored = options.storedConfig ?? {
        alerts: { webhook: { enabled: false, url: "", secret: "super-secret" } },
        placement: { ...SETTINGS },
    };
    let health: Record<string, { replicas: number; alternativeHealthyTargets: number }> = {
        web: { replicas: 2, alternativeHealthyTargets: 1 },
    };
    let healthError: string | null = null;
    let localRoutes: unknown[] = [];
    const gateway = {
        getEnabledStackRoutes: vi.fn((stackName: string) =>
            localRoutes.filter((route) => (route as { stack?: string }).stack === stackName),
        ),
        collectMovePlacementFacts: vi.fn(async () => {
            if (healthError) {
                throw new Error(healthError);
            }
            return health;
        }),
        suspendStackRoutesForMove: vi.fn(),
        restoreSuspendedRoutes: vi.fn(),
        removeStackRoutesAfterMove: vi.fn(),
        waitForRouteDrain: vi.fn(),
        saveRoute: vi.fn(),
        deleteRoute: vi.fn(),
    };
    const runtime = {
        authz: {
            requireUser: vi.fn(() => ({ id: 7, role: "admin" })),
            requireAdmin: vi.fn(),
            requireStackAccess: vi.fn(),
            getStackTags: vi.fn(() => ["media"]),
            requireStackCreate: vi.fn(),
        },
        stackService: {
            getStack: vi.fn(async (name: string) => {
                if (name !== "web") {
                    throw new Error("Stack not found");
                }
                return localStack;
            }),
            getStackList: vi.fn(async () => new Map([["web", localStack]])),
        },
        peers: {
            list: vi.fn(() => rows),
            get: vi.fn((nodeId: string) => rows.find((row) => row.node_id === nodeId)),
        },
        peerManager: {
            getStatus: vi.fn((nodeId: string) => statuses.get(nodeId) ?? "offline"),
            hasPeer: vi.fn((nodeId: string) => statuses.has(nodeId)),
            call: vi.fn((endpoint: string, event: string, args: unknown[], onReply: (reply: unknown[]) => void) => {
                events.push({ endpoint, event, args });
                const key = endpoint + ":" + event;
                let reply: Record<string, unknown>;
                if (replies.has(key)) {
                    reply = replies.get(key) as Record<string, unknown>;
                } else if (event === "getStack") {
                    const stacks = targetStacks.get(endpoint);
                    const stackName = typeof args[0] === "string" ? args[0] : "";
                    reply = stacks?.has(stackName) ? { ok: true, stack: { name: stackName } } : { ok: false, msg: "Stack not found" };
                } else if (event === "getGatewayStatus") {
                    reply = gatewayReplies.get(endpoint) ?? { ok: true, status: { enabled: true, routes: [] } };
                } else {
                    reply = { ok: false, msg: "Unknown event" };
                }
                queueMicrotask(() => onReply([reply]));
            }),
        },
        nodeIdentity: { getLocalInfo: vi.fn(() => ({ nodeId: "local-node", name: "Local Node" })) },
        gateway,
        settings: {
            get: vi.fn(async () => stored),
            set: vi.fn(async () => {}),
        },
    };
    inventoryMocks.getOpsInventory.mockImplementation(async () => [
        localInventory,
        ...rows.map((row) => inventories.get(row.node_id)).filter((node): node is OpsInventoryNode => node !== undefined),
    ]);
    portMocks.getNodePortInventory.mockImplementation(async (_runtime: Runtime, nodeId: string) => {
        const found = ports.get(nodeId);
        return found ?? emptyPortInventory("unsupported");
    });
    runMocks.recordOpsRun.mockImplementation((_runtime: Runtime, entry: Record<string, unknown>) => ({
        id: runMocks.recordOpsRun.mock.calls.length,
        kind: entry.kind,
        stackName: entry.stackName ?? null,
        status: entry.status,
        detail: entry.detail ?? null,
        startedAt: entry.startedAt,
        finishedAt: entry.finishedAt ?? null,
        durationMs: 0,
    }));
    const harness = {
        runtime: runtime as unknown as Runtime,
        raw: runtime,
        rows,
        statuses,
        targetStacks,
        replies,
        gatewayReplies,
        inventories,
        ports,
        events,
        gateway,
        localStack,
        localPorts,
        addPeer(
            nodeId: string,
            overrides: {
                capabilities?: string[];
                scopes?: string[];
                inventory?: Partial<OpsInventoryNode>;
                portInventory?: NodePortInventory;
                online?: boolean;
            } = {},
        ) {
            rows.push(peerRow(nodeId, overrides.capabilities, overrides.scopes));
            statuses.set(nodeId, overrides.online === false ? "offline" : "online");
            inventories.set(nodeId, inventory(nodeId, overrides.inventory));
            ports.set(nodeId, overrides.portInventory ?? emptyPortInventory());
            targetStacks.set(nodeId, new Set());
        },
        setLocalStackCompose(compose: string) {
            localStack.composeYAML = compose;
        },
        setRoutes(routes: unknown[]) {
            localRoutes = routes;
        },
        setHealth(next: Record<string, { replicas: number; alternativeHealthyTargets: number }>) {
            health = next;
            healthError = null;
        },
        setHealthError(message: string) {
            healthError = message;
        },
    };
    return harness;
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const sink = { output: vi.fn(), error: vi.fn() } as never;

beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    inventoryMocks.getOpsInventory.mockReset();
    portMocks.getNodePortInventory.mockReset();
    runMocks.recordOpsRun.mockReset();
    alertMocks.notifyPlacementIssue.mockReset();
    alertMocks.notifyGatewayMoveIssue.mockReset();
    moveMocks.moveStack.mockReset();
});

describe("gateway placement integration", () => {
    it("previews the best candidate without mutating stacks, settings, gateway routes or Ops runs", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        harness.addPeer("node-b", { inventory: { load1: 2 } });
        harness.setRoutes([
            {
                id: "r1",
                stack: "web",
                service: "web",
                kind: "stack",
                role: "local",
                ingressMode: "hostname",
                hostnames: ["web.example"],
                listenPort: null,
                tlsMode: "acme",
                enabled: true,
            },
        ]);
        const info = vi.spyOn(log, "info").mockImplementation(() => {});
        const plan = await previewGatewayPlacement(harness.runtime, 7, { stackName: "web" });
        expect(plan.executable).toBe(true);
        expect(plan.selected?.nodeId).toBe("node-a");
        expect(plan.routeImpact.gatewayAware).toBe(true);
        expect(plan.routeImpact.movedRouteIds).toEqual(["r1"]);
        expect(plan.candidates.find((row) => row.nodeId === "node-a")?.facts.thresholds).toHaveLength(5);
        expect(plan.warnings).toEqual([]);
        expect(portMocks.getNodePortInventory).toHaveBeenCalledWith(harness.runtime, "", { fresh: true });
        expect(portMocks.getNodePortInventory).toHaveBeenCalledWith(harness.runtime, "node-a", { fresh: true });
        expect(harness.events.filter((event) => event.event === "getGatewayStatus").map((event) => event.endpoint)).toEqual([
            "node-a",
            "node-b",
        ]);
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(harness.gateway.suspendStackRoutesForMove).not.toHaveBeenCalled();
        expect(harness.gateway.restoreSuspendedRoutes).not.toHaveBeenCalled();
        expect(harness.gateway.removeStackRoutesAfterMove).not.toHaveBeenCalled();
        expect(harness.gateway.waitForRouteDrain).not.toHaveBeenCalled();
        expect(harness.gateway.saveRoute).not.toHaveBeenCalled();
        expect(harness.gateway.deleteRoute).not.toHaveBeenCalled();
        expect(harness.raw.settings.set).not.toHaveBeenCalled();
        expect(harness.rows).toHaveLength(2);
        expect(info).not.toHaveBeenCalled();
    });

    it("executes the selected target through moveStack and records a secret-free success audit", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        harness.setRoutes([
            {
                id: "r1",
                stack: "web",
                service: "web",
                kind: "stack",
                role: "local",
                ingressMode: "hostname",
                hostnames: ["web.example"],
                listenPort: null,
                tlsMode: "acme",
                enabled: true,
            },
        ]);
        moveMocks.moveStack.mockResolvedValue({ stackName: "web", source: "", target: "node-a", mode: "v2" });
        const info = vi.spyOn(log, "info").mockImplementation(() => {});
        const result = await executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" });
        expect(result.target).toMatchObject({ nodeId: "node-a", name: "Node node-a", rank: 1 });
        expect(result.move).toMatchObject({ target: "node-a", mode: "v2" });
        expect(result.placement.routeImpact.movedRouteIds).toEqual(["r1"]);
        expect(moveMocks.moveStack).toHaveBeenCalledWith(
            harness.runtime,
            sink,
            7,
            {
                stackName: "web",
                source: "",
                target: "node-a",
            },
            { suppressGatewayAlerts: true },
        );
        expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        const entry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(entry).toMatchObject({ kind: "placement", stackName: "web", status: "success" });
        const detail = JSON.parse(String(entry.detail)) as Record<string, unknown>;
        expect(detail).toMatchObject({
            outcome: "success",
            selected: expect.objectContaining({ nodeId: "node-a" }),
            target: expect.objectContaining({ nodeId: "node-a" }),
            executable: true,
            settings: expect.objectContaining({ maxStacks: 50 }),
        });
        expect(JSON.stringify(detail)).not.toContain("super-secret");
        expect(result.auditRunId).toBe(1);
        expect(info).toHaveBeenCalledWith("gateway-placement", expect.stringContaining("Placed stack web on node node-a"));
    });

    it("records a failed audit and surfaces rollback status when the move fails", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        moveMocks.moveStack.mockRejectedValue(
            new moveMocks.StackMoveError(
                "Failed to start the stack on the target node: start failed. The source stack and source routes were restored.",
            ),
        );
        const errorSpy = vi.spyOn(log, "error").mockImplementation(() => {});
        let caught: unknown;
        try {
            await executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(GatewayPlacementError);
        const placementError = caught as GatewayPlacementError;
        expect(placementError.code).toBe("placement-failed");
        expect(placementError.details).toMatchObject({ rollback: "restored", target: expect.objectContaining({ nodeId: "node-a" }) });
        expect(alertMocks.notifyPlacementIssue).toHaveBeenCalledWith(
            harness.runtime,
            expect.objectContaining({
                stackName: "web",
                status: "failed",
                target: expect.objectContaining({ nodeId: "node-a" }),
                rollback: "restored",
                auditRunId: 1,
            }),
        );
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        const entry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(entry).toMatchObject({ kind: "placement", stackName: "web", status: "failed" });
        const detail = JSON.parse(String(entry.detail)) as Record<string, unknown>;
        expect(detail).toMatchObject({ outcome: "failed", rollback: "restored" });
        expect(String(detail.error)).toContain("source routes were restored");
        expect(errorSpy).toHaveBeenCalledWith("gateway-placement", expect.stringContaining("failed"));

        runMocks.recordOpsRun.mockClear();
        moveMocks.moveStack.mockRejectedValue(
            new moveMocks.StackMoveError("Failed to activate route. Rollback also failed: target cleanup failed"),
        );
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).rejects.toMatchObject({
            code: "placement-failed",
            details: expect.objectContaining({ rollback: "rollback-failed" }),
        });
        const failedEntry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
        if (!failedEntry) {
            throw new Error("Missing failed placement audit run");
        }
        const failedDetail = JSON.parse(String(failedEntry.detail));
        expect(failedDetail.rollback).toBe("rollback-failed");
    });

    it("refuses disabled placement, records the refusal and never moves", async () => {
        const harness = makeHarness({ storedConfig: { placement: { ...SETTINGS, enabled: false } } });
        harness.addPeer("node-a");
        const plan = await previewGatewayPlacement(harness.runtime, 7, { stackName: "web" });
        expect(plan.enabled).toBe(false);
        expect(plan.executable).toBe(false);
        expect(plan.refusalReasons.map((reason) => reason.code)).toContain("placement-disabled");
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).rejects.toMatchObject({
            code: "placement-refused",
        });
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        expect(alertMocks.notifyPlacementIssue).toHaveBeenCalledWith(
            harness.runtime,
            expect.objectContaining({
                stackName: "web",
                status: "refused",
                reasons: expect.arrayContaining(["placement-disabled"]),
                auditRunId: 1,
            }),
        );
        const entry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(entry.status).toBe("refused");
        const detail = JSON.parse(String(entry.detail));
        expect(detail.refusalReasons.map((reason: { code: string }) => reason.code)).toContain("placement-disabled");
    });

    it("refuses unmarked stacks and stacks with missing live facts", async () => {
        const harness = makeHarness({ compose: "services:\n  web:\n    image: nginx" });
        harness.addPeer("node-a");
        const plan = await previewGatewayPlacement(harness.runtime, 7, { stackName: "web" });
        expect(plan.executable).toBe(false);
        expect(plan.source.guard.reasons.map((reason) => reason.code)).toContain("not-marked");
        expect(plan.refusalReasons.map((reason) => reason.code)).toContain("guard-ineligible");
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).rejects.toMatchObject({
            code: "placement-refused",
        });
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(alertMocks.notifyPlacementIssue).toHaveBeenCalledWith(
            harness.runtime,
            expect.objectContaining({ status: "refused", reasons: expect.arrayContaining(["guard-ineligible"]) }),
        );

        const marked = makeHarness();
        marked.addPeer("node-a");
        marked.setHealthError("docker inspect failed");
        const missing = await previewGatewayPlacement(marked.runtime, 7, { stackName: "web" });
        expect(missing.executable).toBe(false);
        expect(missing.source.guard.reasons.map((reason) => reason.code)).toContain("missing-health");
        expect(missing.warnings.some((warning) => warning.includes("Live health facts unavailable"))).toBe(true);
    });

    it("refuses when every candidate is over threshold and records the no-candidate audit", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a", { inventory: { load1: 4 } });
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).rejects.toMatchObject({
            code: "placement-refused",
        });
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        const entry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(entry.status).toBe("refused");
        const detail = JSON.parse(String(entry.detail));
        expect(detail.refusalReasons.map((reason: { code: string }) => reason.code)).toEqual(
            expect.arrayContaining(["no-eligible-candidate"]),
        );
        expect(detail.candidates[0].reasons.map((reason: { code: string }) => reason.code)).toContain("threshold-cpu");
    });

    it("rejects a concurrent execution for the same stack before it can move twice", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        const pending = deferred<{ stackName: string; source: string; target: string; mode: "v2" }>();
        moveMocks.moveStack.mockReturnValue(pending.promise);
        const first = executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" });
        await vi.waitFor(() => expect(moveMocks.moveStack).toHaveBeenCalledTimes(1));
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).rejects.toMatchObject({
            code: "busy",
        });
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        pending.resolve({ stackName: "web", source: "", target: "node-a", mode: "v2" });
        await expect(first).resolves.toMatchObject({ stackName: "web", target: expect.objectContaining({ nodeId: "node-a" }) });
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        await expect(executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" })).resolves.toBeDefined();
    });

    it("tolerates old peers without inventory, move or port capabilities and fails closed", async () => {
        const harness = makeHarness();
        harness.addPeer("old", {
            capabilities: [],
            inventory: { cpus: 0, totalMemBytes: 0, freeMemBytes: 0, disk: [], stacks: 0, runningStacks: 0, version: null },
            portInventory: emptyPortInventory("unsupported"),
        });
        const plan = await previewGatewayPlacement(harness.runtime, 7, { stackName: "web" });
        expect(plan.executable).toBe(false);
        expect(plan.selected).toBeNull();
        const reasons = plan.candidates[0]?.reasons.map((reason) => reason.code) ?? [];
        expect(reasons).toEqual(expect.arrayContaining(["capability-move-v2", "port-inventory-unsupported", "inventory-incomplete"]));
        expect(harness.events.filter((event) => event.endpoint === "old")).toEqual([]);
    });

    it("maps task failures and conflicts into structured candidate exclusions", async () => {
        const harness = makeHarness();
        harness.addPeer("exists");
        harness.targetStacks.get("exists")?.add("web");
        harness.addPeer("checkfail");
        harness.replies.set("checkfail:getStack", { ok: false, msg: "peer exploded" });
        harness.addPeer("gdfail");
        harness.gatewayReplies.set("gdfail", { ok: false, msg: "gateway down" });
        harness.addPeer("gwdisabled");
        harness.gatewayReplies.set("gwdisabled", { ok: true, status: { enabled: false, routes: [] } });
        harness.addPeer("port");
        harness.gatewayReplies.set("port", { ok: true, status: { enabled: true, routes: [] } });
        harness.ports.set("port", {
            status: "online",
            entries: [
                {
                    service: "web",
                    protocol: "tcp",
                    hostIp: null,
                    hostStart: 8080,
                    hostEnd: 8080,
                    hostPort: "8080",
                    stackName: "other",
                    running: true,
                    declared: true,
                },
            ],
            warnings: [],
            ingress: [],
        });
        harness.localPorts.entries = [
            {
                service: "web",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
                stackName: "web",
                running: true,
                declared: true,
            },
        ];
        harness.setRoutes([
            {
                id: "r1",
                stack: "web",
                service: "web",
                kind: "stack",
                role: "local",
                ingressMode: "hostname",
                hostnames: ["web.example"],
                listenPort: null,
                tlsMode: "acme",
                enabled: true,
            },
        ]);
        const plan = await previewGatewayPlacement(harness.runtime, 7, { stackName: "web" });
        const reasonCodes = (nodeId: string) =>
            plan.candidates.find((row) => row.nodeId === nodeId)?.reasons.map((reason) => reason.code) ?? [];
        expect(reasonCodes("exists")).toEqual(["target-stack-exists"]);
        expect(reasonCodes("checkfail")).toEqual(["target-check-failed"]);
        expect(reasonCodes("gdfail")).toEqual(["gateway-status-failed"]);
        expect(reasonCodes("gwdisabled")).toEqual(["gateway-disabled"]);
        expect(reasonCodes("port")).toEqual(["port-conflict"]);
        expect(plan.selected).toBeNull();
    });

    it("enforces admin and stack-manage authorization without touching facts on denial", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        await expect(previewGatewayPlacement(harness.runtime, 7, { stackName: "../bad" })).rejects.toMatchObject({
            code: "validation",
        });
        vi.mocked(harness.raw.authz.requireAdmin).mockImplementation(() => {
            throw new Error("Administrator access required");
        });
        await expect(previewGatewayPlacement(harness.runtime, 7, { stackName: "web" })).rejects.toThrow("Administrator access required");
        expect(inventoryMocks.getOpsInventory).not.toHaveBeenCalled();
        expect(portMocks.getNodePortInventory).not.toHaveBeenCalled();
    });

    it("still succeeds with a null audit id when the Ops run cannot be recorded", async () => {
        const harness = makeHarness();
        harness.addPeer("node-a");
        moveMocks.moveStack.mockResolvedValue({ stackName: "web", source: "", target: "node-a", mode: "v2" });
        runMocks.recordOpsRun.mockImplementation(() => {
            throw new Error("database busy");
        });
        const errorSpy = vi.spyOn(log, "error").mockImplementation(() => {});
        const result = await executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" });
        expect(result.auditRunId).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith("gateway-placement", expect.stringContaining("Failed to record placement audit run"));
    });

    it("keeps large audit details valid JSON under the structural bounds", async () => {
        const harness = makeHarness();
        for (let index = 0; index < 80; index += 1) {
            harness.addPeer("node-" + String(index).padStart(2, "0"));
        }
        const longHost = "service-" + "a".repeat(80) + ".example";
        harness.setRoutes(
            Array.from({ length: 40 }, (_, index) => ({
                id: "route-" + index + "-" + "r".repeat(40),
                stack: "web",
                service: "web",
                kind: "stack",
                role: "local",
                ingressMode: "hostname",
                hostnames: [index + "." + longHost, index + "-b." + longHost],
                listenPort: null,
                tlsMode: "acme",
                enabled: true,
            })),
        );
        harness.localPorts.warnings = Array.from({ length: 20 }, (_, index) => ({
            stackName: "web",
            message: "warning-" + index + "-" + "w".repeat(180),
        }));
        moveMocks.moveStack.mockResolvedValue({ stackName: "web", source: "", target: "node-00", mode: "v2" });
        await executeGatewayPlacement(harness.runtime, sink, 7, { stackName: "web" });
        const entry = runMocks.recordOpsRun.mock.calls[0]?.[1] as Record<string, unknown>;
        const detailText = String(entry.detail);
        expect(detailText.length).toBeLessThanOrEqual(4000);
        const detail = JSON.parse(detailText) as Record<string, unknown>;
        expect(detail).toMatchObject({
            outcome: "success",
            stackName: "web",
            truncated: true,
            candidatesTotal: 80,
            candidatesTruncated: true,
            warningCount: 20,
            warningsTruncated: true,
        });
        const routeImpact = detail.routeImpact as Record<string, unknown>;
        expect(routeImpact.routeCount).toBe(40);
        expect(routeImpact.routesTruncated).toBe(true);
        expect(Array.isArray(detail.candidates)).toBe(true);
        expect((detail.candidates as unknown[]).length).toBeLessThanOrEqual(16);
    });
});
