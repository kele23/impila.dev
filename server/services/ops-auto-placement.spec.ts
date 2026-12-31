import { beforeEach, describe, expect, it, vi } from "vitest";
import { acquireStackLocks } from "./stack-locks";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import type { NodePortInventory } from "./port-inventory";
import type { OpsInventoryNode, OpsPlacementConfig } from "./ops-types";
import { autoPlacementStateFor, resetAutoPlacementState } from "./ops-auto-placement-state";
import { OPS_AUTO_PLACEMENT_MAX_EVALUATIONS, runOpsAutoPlacement } from "./ops-auto-placement";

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

const ALL_CAPABILITIES = ["move-v2", "port-inventory-v1", "gateway-v1", "gateway-data-v1", "gateway-data-ws-v1", "gateway-move-v1"];

const BASE_SETTINGS: OpsPlacementConfig = {
    enabled: true,
    maxCpuLoadPerCore: 0.85,
    maxMemoryUsedPercent: 85,
    minDiskFreePercent: 15,
    maxStacks: 50,
    maxRunningStacks: 25,
    auto: { enabled: true, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
};

const T0 = new Date("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function at(offsetMs: number): Date {
    return new Date(T0.getTime() + offsetMs);
}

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
        stacks: 2,
        runningStacks: 1,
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

interface StackFixture {
    name: string;
    path: string;
    composeYAML: string;
    isManagedByDockge: boolean;
    managedKind?: string | null;
    getOperation: ReturnType<typeof vi.fn>;
}

function makeStack(name: string, overrides: Partial<StackFixture> = {}): StackFixture {
    return {
        name,
        path: "/tmp/stacks/" + name,
        composeYAML: ["x-impila:", "  movable: true", "services:", "  " + name + ":", "    image: nginx"].join("\n"),
        isManagedByDockge: true,
        managedKind: undefined,
        getOperation: vi.fn(() => undefined),
        ...overrides,
    };
}

function makeHarness(options: { storedConfig?: unknown; stacks?: StackFixture[]; peers?: PeerRow[] } = {}) {
    const localInventory = inventory("local-node", { load1: 4, stacks: 2, runningStacks: 1 });
    const inventories = new Map<string, OpsInventoryNode>([["local-node", localInventory]]);
    const rows = options.peers ?? [peerRow("node-a")];
    for (const row of rows) {
        if (!inventories.has(row.node_id)) {
            inventories.set(row.node_id, inventory(row.node_id, { load1: 0.4, stacks: 2, runningStacks: 1 }));
        }
    }
    const ports = new Map<string, NodePortInventory>([
        ["", { status: "local", entries: [], warnings: [], ingress: [] }],
        ["node-a", emptyPortInventory()],
        ["node-b", emptyPortInventory()],
    ]);
    const statuses = new Map<string, string>();
    const targetStacks = new Map<string, Set<string>>();
    const stackMap = new Map<string, StackFixture>();
    for (const stack of options.stacks ?? [makeStack("web")]) {
        stackMap.set(stack.name, stack);
    }
    const stored = options.storedConfig ?? { placement: BASE_SETTINGS };
    const terminalPaths = new Set<string>();
    let healthError: string | null = null;
    const gateway = {
        getEnabledStackRoutes: vi.fn(() => []),
        collectMovePlacementFacts: vi.fn(async (_stackName: string, services: string[]) => {
            if (healthError) {
                throw new Error(healthError);
            }
            return Object.fromEntries(services.map((service) => [service, { replicas: 2, alternativeHealthyTargets: 1 }]));
        }),
    };
    const runtime = {
        authz: {
            getStackTags: vi.fn(() => []),
            requireUser: vi.fn(() => ({ id: 7, role: "admin" })),
            requireAdmin: vi.fn(),
            requireStackAccess: vi.fn(),
            requireStackCreate: vi.fn(),
        },
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = stackMap.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
            getStackList: vi.fn(async () => stackMap),
        },
        peers: {
            list: vi.fn(() => rows),
            get: vi.fn((nodeId: string) => rows.find((row) => row.node_id === nodeId)),
        },
        peerManager: {
            getStatus: vi.fn((nodeId: string) => statuses.get(nodeId) ?? "online"),
            hasPeer: vi.fn(() => true),
            call: vi.fn((endpoint: string, event: string, args: unknown[], onReply: (reply: unknown[]) => void) => {
                let reply: Record<string, unknown>;
                if (event === "getStack") {
                    const stacks = targetStacks.get(endpoint);
                    const stackName = typeof args[0] === "string" ? args[0] : "";
                    reply = stacks?.has(stackName) ? { ok: true, stack: { name: stackName } } : { ok: false, msg: "Stack not found" };
                } else if (event === "getGatewayStatus") {
                    reply = { ok: true, status: { enabled: true, routes: [] } };
                } else {
                    reply = { ok: false, msg: "Unknown event" };
                }
                queueMicrotask(() => onReply([reply]));
            }),
        },
        nodeIdentity: { getLocalInfo: vi.fn(() => ({ nodeId: "local-node", name: "Local Node" })) },
        gateway,
        terminalService: { hasActiveTerminalForPath: vi.fn((path: string) => terminalPaths.has(path)) },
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
        return ports.get(nodeId) ?? emptyPortInventory("unsupported");
    });
    let runId = 0;
    runMocks.recordOpsRun.mockImplementation((_runtime: Runtime, entry: Record<string, unknown>) => ({
        id: (runId += 1),
        kind: entry.kind,
        stackName: entry.stackName ?? null,
        status: entry.status,
        detail: entry.detail ?? null,
        startedAt: entry.startedAt,
        finishedAt: entry.finishedAt ?? null,
        durationMs: 0,
    }));
    alertMocks.notifyPlacementIssue.mockResolvedValue(undefined);
    alertMocks.notifyGatewayMoveIssue.mockResolvedValue(undefined);
    moveMocks.moveStack.mockImplementation(async (_runtime: Runtime, _sink: unknown, _userId: unknown, input: { target: string }) => ({
        mode: "v2",
        source: "",
        target: input.target,
    }));
    const harness = {
        runtime: runtime as unknown as Runtime,
        raw: runtime,
        localInventory,
        inventories,
        rows,
        ports,
        statuses,
        targetStacks,
        stackMap,
        terminalPaths,
        gateway,
        stored,
        setHealthError(message: string | null) {
            healthError = message;
        },
        setStoredPlacement(placement: OpsPlacementConfig) {
            (stored as { placement: OpsPlacementConfig }).placement = placement;
        },
    };
    return harness;
}

function detailOf(callIndex = 0): Record<string, unknown> {
    const call = runMocks.recordOpsRun.mock.calls[callIndex];
    return JSON.parse(String(call?.[1]?.detail)) as Record<string, unknown>;
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("ops automatic placement", () => {
    it("stays idle and clears tracked cooldowns when disabled", async () => {
        const harness = makeHarness({ storedConfig: { placement: { ...BASE_SETTINGS, enabled: false } } });
        resetAutoPlacementState(harness.runtime);
        autoPlacementStateFor(harness.runtime).lastMoves.set("web", 1);
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.enabled).toBe(false);
        expect(result.triggered).toBe(false);
        expect(inventoryMocks.getOpsInventory).not.toHaveBeenCalled();
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(autoPlacementStateFor(harness.runtime).lastMoves.size).toBe(0);

        const autoDisabled = makeHarness({
            storedConfig: { placement: { ...BASE_SETTINGS, auto: { ...BASE_SETTINGS.auto, enabled: false } } },
        });
        const res2 = await runOpsAutoPlacement(autoDisabled.runtime, T0);
        expect(res2.enabled).toBe(false);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
    });

    it("does nothing when the local node is under every threshold", async () => {
        const harness = makeHarness();
        harness.localInventory.load1 = 0.4;
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.enabled).toBe(true);
        expect(result.triggered).toBe(false);
        expect(result.evaluated).toBe(0);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
    });

    it.each([
        ["cpu", { load1: 4 }],
        ["memory", { totalMemBytes: 8_000_000_000, freeMemBytes: 1_000_000_000 }],
        ["disk", { disk: [{ path: "/data", totalBytes: 100, freeBytes: 10, usedPercent: 90 }] }],
        ["stacks", { stacks: 50 }],
        ["running stacks", { runningStacks: 25 }],
    ] as const)("triggers and moves when local %s exceeds the threshold", async (_label, overrides) => {
        const harness = makeHarness();
        Object.assign(harness.localInventory, overrides);
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.triggered).toBe(true);
        expect(result.moved).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);
        expect(moveMocks.moveStack.mock.calls[0]?.[3]).toMatchObject({ stackName: "web", source: "", target: "node-a" });
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun.mock.calls[0]?.[1]).toMatchObject({ kind: "placement", stackName: "web", status: "success" });
        expect(detailOf()).toMatchObject({ outcome: "success", trigger: "automatic" });
    });

    it("skips unmarked, immovable, managed and unmanaged local stacks", async () => {
        const cases: Array<{ stack: StackFixture; expectEvaluated: boolean }> = [
            {
                stack: makeStack("web", {
                    composeYAML: ["services:", "  web:", "    image: nginx"].join("\n"),
                }),
                expectEvaluated: false,
            },
            {
                stack: makeStack("web", {
                    composeYAML: ["x-impila:", "  movable: false", "services:", "  web:", "    image: nginx"].join("\n"),
                }),
                expectEvaluated: false,
            },
            { stack: makeStack("web", { managedKind: "impila" }), expectEvaluated: false },
            { stack: makeStack("web", { isManagedByDockge: false }), expectEvaluated: false },
        ];
        for (const testCase of cases) {
            const harness = makeHarness({ stacks: [testCase.stack] });
            const result = await runOpsAutoPlacement(harness.runtime, T0);
            expect(result.moved).toBe(0);
            expect(result.evaluated).toBe(testCase.expectEvaluated ? 1 : 0);
            expect(moveMocks.moveStack).not.toHaveBeenCalled();
            expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        }
    });

    it("skips stacks whose guard fails because of stateful volumes or missing live facts", async () => {
        const stateful = makeStack("web", {
            composeYAML: [
                "x-impila:",
                "  movable: true",
                "services:",
                "  web:",
                "    image: nginx",
                "    volumes:",
                "      - /data:/data",
            ].join("\n"),
        });
        const harness = makeHarness({ stacks: [stateful] });
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.evaluated).toBe(1);
        expect(result.moved).toBe(0);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();

        const live = makeHarness();
        live.setHealthError("gateway facts unavailable");
        const liveResult = await runOpsAutoPlacement(live.runtime, T0);
        expect(liveResult.moved).toBe(0);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
    });

    it("chooses the best-ranked eligible peer and records an automatic audit run", async () => {
        const harness = makeHarness({
            peers: [peerRow("node-a"), peerRow("node-b")],
        });
        harness.inventories.set("node-a", inventory("node-a", { load1: 2.4 }));
        harness.inventories.set("node-b", inventory("node-b", { load1: 0.2 }));
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.moved).toBe(1);
        expect(moveMocks.moveStack.mock.calls[0]?.[3]).toMatchObject({ target: "node-b" });
        expect(detailOf()).toMatchObject({ outcome: "success", trigger: "automatic", target: { nodeId: "node-b" } });
        expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
    });

    it("does not move when the destination would not improve headroom", async () => {
        const harness = makeHarness({
            storedConfig: {
                placement: {
                    ...BASE_SETTINGS,
                    maxStacks: 50,
                },
            },
        });
        harness.localInventory.load1 = 0.01;
        harness.localInventory.totalMemBytes = 8_000_000_000;
        harness.localInventory.freeMemBytes = 7_920_000_000;
        harness.localInventory.disk = [{ path: "/data", totalBytes: 100, freeBytes: 99, usedPercent: 1 }];
        harness.localInventory.stacks = 50;
        harness.localInventory.runningStacks = 0;
        harness.inventories.set(
            "node-a",
            inventory("node-a", {
                load1: 3.2,
                totalMemBytes: 8_000_000_000,
                freeMemBytes: 1_600_000_000,
                disk: [{ path: "/data", totalBytes: 100, freeBytes: 20, usedPercent: 80 }],
                stacks: 0,
                runningStacks: 0,
            }),
        );
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.triggered).toBe(true);
        expect(result.evaluated).toBe(1);
        expect(result.skipped).toBe(1);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
        expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
    });

    it("rejects a destination whose projected pressure is not below the source (no ping-pong)", async () => {
        const settings: OpsPlacementConfig = {
            ...BASE_SETTINGS,
            maxStacks: 2,
            maxRunningStacks: 2,
        };
        const harness = makeHarness({ storedConfig: { placement: settings } });
        harness.localInventory.load1 = 2.0;
        harness.localInventory.freeMemBytes = 4_000_000_000;
        harness.localInventory.stacks = 2;
        harness.localInventory.runningStacks = 1;
        harness.inventories.set(
            "node-a",
            inventory("node-a", {
                load1: 2.4,
                freeMemBytes: 3_200_000_000,
                stacks: 0,
                runningStacks: 0,
            }),
        );
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.triggered).toBe(true);
        expect(result.evaluated).toBe(1);
        expect(result.moved).toBe(0);
        expect(result.skipped).toBe(1);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
    });

    it("enforces per-stack cooldown and allows a move again later", async () => {
        const harness = makeHarness();
        const first = await runOpsAutoPlacement(harness.runtime, T0);
        expect(first.moved).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);

        const cooldown = await runOpsAutoPlacement(harness.runtime, at(5 * MINUTE));
        expect(cooldown.moved).toBe(0);
        expect(cooldown.skipped).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);

        const later = await runOpsAutoPlacement(harness.runtime, at(61 * MINUTE));
        expect(later.moved).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(2);
    });

    it("limits moves per run and stops at the evaluation cap", async () => {
        const stacks = [makeStack("app1"), makeStack("app2"), makeStack("app3")];
        const harness = makeHarness({
            stacks,
            storedConfig: {
                placement: { ...BASE_SETTINGS, auto: { ...BASE_SETTINGS.auto, maxMovesPerRun: 2 } },
            },
        });
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.moved).toBe(2);
        expect(result.attempts).toBe(2);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(2);

        const many = Array.from({ length: OPS_AUTO_PLACEMENT_MAX_EVALUATIONS + 1 }, (_, index) => makeStack("app" + index));
        const capped = makeHarness({
            stacks: many,
            storedConfig: {
                placement: { ...BASE_SETTINGS, auto: { ...BASE_SETTINGS.auto, maxMovesPerRun: 10 } },
            },
        });
        const cappedResult = await runOpsAutoPlacement(capped.runtime, T0);
        expect(cappedResult.evaluated).toBe(OPS_AUTO_PLACEMENT_MAX_EVALUATIONS);
        expect(cappedResult.moved).toBe(OPS_AUTO_PLACEMENT_MAX_EVALUATIONS);
    });

    it("skips stacks with a stack lock, placement lock, compose operation or active terminal", async () => {
        const cases: Array<{ setup: (harness: ReturnType<typeof makeHarness>) => () => void }> = [
            {
                setup: () => acquireStackLocks(["web"]),
            },
            {
                setup: () => acquireStackLocks(["placement:web"]),
            },
            {
                setup: (harness) => {
                    harness.stackMap.get("web")?.getOperation.mockReturnValue({ endpoint: "" });
                    return () => {};
                },
            },
            {
                setup: (harness) => {
                    harness.terminalPaths.add("/tmp/stacks/web");
                    return () => {};
                },
            },
        ];
        for (const testCase of cases) {
            const harness = makeHarness();
            const release = testCase.setup(harness);
            try {
                const result = await runOpsAutoPlacement(harness.runtime, T0);
                expect(result.moved).toBe(0);
                expect(moveMocks.moveStack).not.toHaveBeenCalled();
                expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
            } finally {
                release();
            }
        }
    });

    it("fails closed on missing or incomplete local inventory and unavailable inventory reads", async () => {
        const harness = makeHarness();
        harness.localInventory.cpus = 0;
        const incomplete = await runOpsAutoPlacement(harness.runtime, T0);
        expect(incomplete.triggered).toBe(false);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();

        const throwing = makeHarness();
        inventoryMocks.getOpsInventory.mockRejectedValueOnce(new Error("inventory failed"));
        const thrown = await runOpsAutoPlacement(throwing.runtime, T0);
        expect(thrown.triggered).toBe(false);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();

        const noLocal = makeHarness();
        inventoryMocks.getOpsInventory.mockResolvedValueOnce([inventory("node-a")]);
        const missing = await runOpsAutoPlacement(noLocal.runtime, T0);
        expect(missing.triggered).toBe(false);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
    });

    it("fails closed when candidates lack capabilities, scopes, inventory or compatible ports", async () => {
        const cases = [
            { peer: peerRow("node-a", ["move-v2"]) },
            { peer: peerRow("node-a", ALL_CAPABILITIES, ["read", "write"]) },
            { peer: peerRow("node-a", ALL_CAPABILITIES) },
        ];
        for (const testCase of cases) {
            const harness = makeHarness({ peers: [testCase.peer] });
            if (testCase.peer.scopes === JSON.stringify(["read", "write", "admin"])) {
                harness.inventories.delete("node-a");
            }
            const result = await runOpsAutoPlacement(harness.runtime, T0);
            expect(result.moved).toBe(0);
            expect(moveMocks.moveStack).not.toHaveBeenCalled();
            expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
            expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
        }
    });

    it("does not run for a busy peer or a remote node's threshold pressure", async () => {
        const harness = makeHarness({ peers: [peerRow("node-a"), peerRow("node-b")] });
        harness.localInventory.load1 = 0.4;
        harness.inventories.set("node-a", inventory("node-a", { load1: 4 }));
        harness.inventories.set("node-b", inventory("node-b", { load1: 4 }));
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.triggered).toBe(false);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
    });

    it("records a failed move with rollback audit/alert and applies the cooldown", async () => {
        const harness = makeHarness();
        moveMocks.moveStack.mockRejectedValueOnce(
            new Error("Move failed: source routes were restored and the source stack was restarted."),
        );
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.failed).toBe(1);
        expect(result.moved).toBe(0);
        expect(result.attempts).toBe(1);
        expect(runMocks.recordOpsRun.mock.calls[0]?.[1]).toMatchObject({ kind: "placement", stackName: "web", status: "failed" });
        expect(detailOf()).toMatchObject({
            outcome: "failed",
            trigger: "automatic",
            rollback: "restored",
            target: { nodeId: "node-a" },
        });
        expect(alertMocks.notifyPlacementIssue).toHaveBeenCalledWith(
            harness.runtime,
            expect.objectContaining({
                stackName: "web",
                status: "failed",
                rollback: "restored",
                trigger: "automatic",
                target: expect.objectContaining({ nodeId: "node-a" }),
            }),
        );
        const again = await runOpsAutoPlacement(harness.runtime, at(5 * MINUTE));
        expect(again.attempts).toBe(0);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);
    });

    it("records a recomputed refusal with automatic trigger and alert", async () => {
        const harness = makeHarness();
        const stack = harness.stackMap.get("web") as StackFixture;
        stack.getOperation
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce({ endpoint: "" });
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.refused).toBe(1);
        expect(result.moved).toBe(0);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun.mock.calls[0]?.[1]).toMatchObject({ kind: "placement", stackName: "web", status: "refused" });
        expect(detailOf()).toMatchObject({ outcome: "refused", trigger: "automatic" });
        expect(alertMocks.notifyPlacementIssue).toHaveBeenCalledWith(
            harness.runtime,
            expect.objectContaining({ stackName: "web", status: "refused", trigger: "automatic" }),
        );
    });

    it("fails closed when automatic placement is disabled or reconfigured during the pass", async () => {
        for (const mutate of [
            () => ({
                ...BASE_SETTINGS,
                auto: { ...BASE_SETTINGS.auto, enabled: false },
            }),
            () => ({
                ...BASE_SETTINGS,
                auto: { ...BASE_SETTINGS.auto, cooldownMinutes: 120 },
            }),
            () => ({
                ...BASE_SETTINGS,
                auto: { ...BASE_SETTINGS.auto, intervalMinutes: 30 },
            }),
            () => ({
                ...BASE_SETTINGS,
                auto: { ...BASE_SETTINGS.auto, maxMovesPerRun: 2 },
            }),
        ]) {
            const harness = makeHarness();
            let healthCalls = 0;
            harness.gateway.collectMovePlacementFacts.mockImplementation(async (_stackName: string, services: string[]) => {
                healthCalls += 1;
                if (healthCalls === 1) {
                    harness.setStoredPlacement(mutate());
                }
                return Object.fromEntries(services.map((service) => [service, { replicas: 2, alternativeHealthyTargets: 1 }]));
            });
            const result = await runOpsAutoPlacement(harness.runtime, T0);
            expect(result.moved).toBe(0);
            expect(result.skipped).toBe(1);
            expect(moveMocks.moveStack).not.toHaveBeenCalled();
            expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
            expect(alertMocks.notifyPlacementIssue).not.toHaveBeenCalled();
        }
    });

    it("does not let non-executable stacks consume the evaluation budget and starve later candidates", async () => {
        const statefulCompose = [
            "x-impila:",
            "  movable: true",
            "services:",
            "  web:",
            "    image: nginx",
            "    volumes:",
            "      - /data:/data",
        ].join("\n");
        const stacks = [
            ...Array.from({ length: OPS_AUTO_PLACEMENT_MAX_EVALUATIONS }, (_, index) =>
                makeStack("a" + String(index).padStart(2, "0"), { composeYAML: statefulCompose }),
            ),
            makeStack("z"),
        ];
        const harness = makeHarness({ stacks });
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.evaluated).toBe(OPS_AUTO_PLACEMENT_MAX_EVALUATIONS + 1);
        expect(result.moved).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(1);
        expect(moveMocks.moveStack.mock.calls[0]?.[3]).toMatchObject({ stackName: "z", target: "node-a" });
        expect(autoPlacementStateFor(harness.runtime).cursor).toBe("z");
    });

    it("fails closed when the terminal service cannot verify active terminals", async () => {
        const harness = makeHarness();
        (harness.raw as { terminalService?: unknown }).terminalService = undefined;
        const result = await runOpsAutoPlacement(harness.runtime, T0);
        expect(result.moved).toBe(0);
        expect(result.skipped).toBe(1);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(runMocks.recordOpsRun).not.toHaveBeenCalled();
    });

    it("resets cooldowns when placement or automatic placement is disabled between passes", async () => {
        const harness = makeHarness();
        const first = await runOpsAutoPlacement(harness.runtime, T0);
        expect(first.moved).toBe(1);
        harness.setStoredPlacement({ ...BASE_SETTINGS, auto: { ...BASE_SETTINGS.auto, enabled: false } });
        const disabled = await runOpsAutoPlacement(harness.runtime, at(MINUTE));
        expect(disabled.enabled).toBe(false);
        expect(autoPlacementStateFor(harness.runtime).lastMoves.size).toBe(0);
        harness.setStoredPlacement(BASE_SETTINGS);
        const reenabled = await runOpsAutoPlacement(harness.runtime, at(2 * MINUTE));
        expect(reenabled.moved).toBe(1);
        expect(moveMocks.moveStack).toHaveBeenCalledTimes(2);
    });
});
