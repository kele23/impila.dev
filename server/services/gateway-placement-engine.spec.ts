import { describe, expect, it } from "vitest";
import type { GatewayPlacementEligibility, GatewayPlacementReason } from "../../common/gateway-placement";
import type { PortBinding, PortIngressEntry, PortInventoryEntry } from "../../common/ports";
import type { OpsInventoryNode, OpsPlacementConfig } from "./ops-types";
import {
    planGatewayPlacement,
    PLACEMENT_PRESSURE_WEIGHTS,
    validatePlacementSettings,
    type GatewayPlacementCandidateInput,
    type GatewayPlacementPlanInput,
    type GatewayPlacementRefusalReason,
} from "./gateway-placement-engine";

const SETTINGS: OpsPlacementConfig = {
    enabled: true,
    maxCpuLoadPerCore: 0.85,
    maxMemoryUsedPercent: 85,
    minDiskFreePercent: 15,
    maxStacks: 50,
    maxRunningStacks: 25,
    auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
};

function guard(overrides: Partial<GatewayPlacementEligibility> = {}): GatewayPlacementEligibility {
    return {
        eligible: true,
        reasons: [],
        services: [],
        marker: {
            stack: { value: "movable", raw: "true" },
            services: [],
            issues: [],
        },
        ...overrides,
    };
}

function sourceHealth() {
    return { web: { replicas: 2, alternativeHealthyTargets: 1 } };
}

function inventory(overrides: Partial<OpsInventoryNode> = {}): OpsInventoryNode {
    return {
        nodeId: "node-a",
        name: "Node A",
        status: "online",
        hostname: "node-a",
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

function candidate(
    nodeId: string,
    overrides: Partial<GatewayPlacementCandidateInput> = {},
    inventoryOverrides: Partial<OpsInventoryNode> = {},
): GatewayPlacementCandidateInput {
    const inv = inventory({ nodeId, name: "Node " + nodeId, ...inventoryOverrides });
    return {
        nodeId,
        name: "Node " + nodeId,
        online: true,
        inventory: inv,
        scopes: ["read", "write", "admin"],
        capabilities: ["move-v2", "gateway-v1", "gateway-move-v1", "port-inventory-v1"],
        supportsMoveV2: true,
        supportsGateway: true,
        supportsGatewayMove: true,
        supportsPortInventory: true,
        portInventory: { status: "online", entries: [], warnings: [], ingress: [], error: null },
        targetHasStack: false,
        targetCheckError: null,
        gateway: { checked: true, enabled: true, routeConflict: false, error: null },
        canCreateStack: true,
        permissionError: null,
        warnings: [],
        ...overrides,
    };
}

function input(overrides: Partial<GatewayPlacementPlanInput> = {}): GatewayPlacementPlanInput {
    return {
        stackName: "web",
        settings: SETTINGS,
        source: {
            nodeId: "local-node",
            name: "Local",
            guard: guard(),
            health: sourceHealth(),
            routes: [],
            gatewayAware: false,
            warnings: [],
        },
        sourcePorts: { bindings: [], ingress: [], warnings: [], error: null },
        preflightReasons: [],
        candidates: [candidate("node-a")],
        warnings: [],
        ...overrides,
    };
}

function codes(plan: ReturnType<typeof planGatewayPlacement>, nodeId: string): string[] {
    const row = plan.candidates.find((entry) => entry.nodeId === nodeId);
    return row ? row.reasons.map((reason) => reason.code) : [];
}

describe("gateway placement settings validation", () => {
    it("accepts the documented defaults and rejects invalid or non-integer thresholds", () => {
        expect(validatePlacementSettings(SETTINGS)).toEqual([]);
        expect(validatePlacementSettings({ ...SETTINGS, maxCpuLoadPerCore: 0 })).toEqual([
            "placement.maxCpuLoadPerCore must be a number greater than 0 and at most 100",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, maxMemoryUsedPercent: 101 })).toEqual([
            "placement.maxMemoryUsedPercent must be between 0 and 100",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, minDiskFreePercent: -1 })).toEqual([
            "placement.minDiskFreePercent must be between 0 and 100",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, maxStacks: 0 })).toEqual([
            "placement.maxStacks must be an integer between 1 and 1000000",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, maxStacks: 2.5 })).toEqual([
            "placement.maxStacks must be an integer between 1 and 1000000",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, maxRunningStacks: -1 })).toEqual([
            "placement.maxRunningStacks must be an integer between 0 and 1000000",
        ]);
        expect(validatePlacementSettings({ ...SETTINGS, enabled: "yes" as unknown as boolean })).toEqual([
            "placement.enabled must be a boolean",
        ]);
    });
});

describe("gateway placement planner", () => {
    it("ranks eligible candidates by weighted pressure and breaks ties by node id", () => {
        const plan = planGatewayPlacement(
            input({
                candidates: [
                    candidate("node-b", {}, { load1: 0.4, freeMemBytes: 6_000_000_000, stacks: 5 }),
                    candidate("node-a", {}, { load1: 0.4, freeMemBytes: 6_000_000_000, stacks: 5 }),
                    candidate("node-c", {}, { load1: 2.4, freeMemBytes: 2_000_000_000, stacks: 20, runningStacks: 12 }),
                ],
            }),
        );
        expect(plan.executable).toBe(true);
        expect(plan.selected).toEqual({ nodeId: "node-a", name: "Node node-a", score: expect.any(Number), rank: 1 });
        expect(plan.candidates.map((row) => [row.nodeId, row.rank, row.eligible])).toEqual([
            ["node-a", 1, true],
            ["node-b", 2, true],
            ["node-c", 3, true],
        ]);
        const scores = plan.candidates.map((row) => row.score ?? 0);
        expect(scores[0]).toBeCloseTo(scores[1], 6);
        expect(scores[0]).toBeLessThan(scores[2]);
        expect(Object.values(PLACEMENT_PRESSURE_WEIGHTS).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 6);
    });

    it("computes the documented threshold facts and admits boundary values", () => {
        const boundary = planGatewayPlacement(
            input({
                candidates: [
                    candidate(
                        "node-a",
                        {},
                        {
                            cpus: 4,
                            load1: 3.4,
                            totalMemBytes: 1000,
                            freeMemBytes: 150,
                            disk: [{ path: "/data", totalBytes: 100, freeBytes: 15, usedPercent: 85 }],
                            stacks: 49,
                            runningStacks: 24,
                        },
                    ),
                ],
            }),
        );
        expect(boundary.executable).toBe(true);
        const facts = boundary.candidates[0]?.facts.thresholds ?? [];
        expect(facts.map((fact) => fact.metric)).toEqual([
            "cpu-load-per-core",
            "memory-used-percent",
            "disk-free-percent",
            "stacks",
            "running-stacks",
        ]);
        expect(facts.every((fact) => fact.passed)).toBe(true);
        expect(facts.find((fact) => fact.metric === "memory-used-percent")?.value).toBe(85);
        expect(facts.find((fact) => fact.metric === "stacks")?.value).toBe(50);
        expect(facts.find((fact) => fact.metric === "running-stacks")?.value).toBe(25);
    });

    it("excludes candidates over each Ops threshold with structured reasons", () => {
        const plan = planGatewayPlacement(
            input({
                candidates: [
                    candidate("cpu", {}, { cpus: 2, load1: 2 }),
                    candidate("mem", {}, { totalMemBytes: 1000, freeMemBytes: 100 }),
                    candidate("disk", {}, { disk: [{ path: "/data", totalBytes: 100, freeBytes: 10, usedPercent: 90 }] }),
                    candidate("stacks", {}, { stacks: 50 }),
                    candidate("running", {}, { runningStacks: 25 }),
                ],
            }),
        );
        expect(plan.executable).toBe(false);
        expect(codes(plan, "cpu")).toEqual(["threshold-cpu"]);
        expect(codes(plan, "mem")).toEqual(["threshold-memory"]);
        expect(codes(plan, "disk")).toEqual(["threshold-disk"]);
        expect(codes(plan, "stacks")).toEqual(["threshold-stacks"]);
        expect(codes(plan, "running")).toEqual(["threshold-running-stacks"]);
        expect(plan.refusalReasons.map((reason) => reason.code)).toContain("no-eligible-candidate");
        expect(plan.selected).toBeNull();
        const cpu = plan.candidates.find((row) => row.nodeId === "cpu");
        expect(cpu?.facts.cpuLoadPerCore).toBe(1);
        expect(cpu?.facts.thresholds[0]).toMatchObject({ metric: "cpu-load-per-core", value: 1, limit: 0.85, passed: false });
    });

    it("excludes the source style node and offline, unreachable or missing inventory nodes", () => {
        const plan = planGatewayPlacement(
            input({
                candidates: [
                    candidate("local-node"),
                    candidate("offline", { online: false, inventory: inventory({ status: "offline" }) }),
                    candidate("unreachable", { inventory: inventory({ status: "unreachable" }) }),
                    candidate("missing", { inventory: null }),
                    candidate("old", {
                        inventory: inventory({ cpus: 0, totalMemBytes: 0, freeMemBytes: 0, disk: [], stacks: 0, runningStacks: 0 }),
                    }),
                ],
            }),
        );
        expect(plan.executable).toBe(false);
        expect(codes(plan, "local-node")).toEqual(["source-node"]);
        expect(codes(plan, "offline")).toEqual(["peer-offline"]);
        expect(codes(plan, "unreachable")).toEqual(["peer-unreachable"]);
        expect(codes(plan, "missing")).toEqual(["inventory-missing"]);
        expect(codes(plan, "old")).toContain("inventory-incomplete");
        expect(plan.selected).toBeNull();
    });

    it("excludes nodes that are missing scopes, capabilities, permissions or target facts", () => {
        const plan = planGatewayPlacement(
            input({
                source: { ...input().source, gatewayAware: true },
                candidates: [
                    candidate("scope", { scopes: ["read", "write"] }),
                    candidate("movev2", { supportsMoveV2: false, capabilities: [] }),
                    candidate("gateway", { supportsGateway: false, supportsGatewayMove: false }),
                    candidate("gmove", { supportsGatewayMove: false }),
                    candidate("gdis", { gateway: { checked: true, enabled: false, routeConflict: false, error: null } }),
                    candidate("groute", { gateway: { checked: true, enabled: true, routeConflict: true, error: null } }),
                    candidate("gerr", { gateway: { checked: true, enabled: null, routeConflict: null, error: "down" } }),
                    candidate("exists", { targetHasStack: true }),
                    candidate("tcheck", { targetHasStack: null, targetCheckError: "timeout" }),
                    candidate("perm", { canCreateStack: false, permissionError: "denied" }),
                ],
            }),
        );
        expect(plan.selected).toBeNull();
        expect(codes(plan, "scope")).toContain("scope-missing");
        expect(codes(plan, "movev2")).toEqual(expect.arrayContaining(["capability-move-v2"]));
        expect(codes(plan, "gateway")).toEqual(expect.arrayContaining(["capability-gateway", "capability-gateway-move"]));
        expect(codes(plan, "gmove")).toContain("capability-gateway-move");
        expect(codes(plan, "gdis")).toEqual(["gateway-disabled"]);
        expect(codes(plan, "groute")).toEqual(["gateway-route-conflict"]);
        expect(codes(plan, "gerr")).toEqual(["gateway-status-failed"]);
        expect(codes(plan, "exists")).toEqual(["target-stack-exists"]);
        expect(codes(plan, "tcheck")).toEqual(["target-check-failed"]);
        expect(codes(plan, "perm")).toEqual(["permission-denied"]);
    });

    it("excludes candidates with host-port or ingress conflicts (running and stopped)", () => {
        const binding: PortBinding = {
            service: "web",
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        };
        const ingress: PortIngressEntry = {
            stackName: "web",
            service: "web",
            host: "web.example",
            source: "traefik",
            running: true,
        };
        const runningEntry: PortInventoryEntry = {
            ...binding,
            stackName: "other",
            running: true,
            declared: true,
        };
        const stoppedEntry: PortInventoryEntry = { ...runningEntry, running: false };
        const plan = planGatewayPlacement(
            input({
                sourcePorts: { bindings: [binding], ingress: [ingress], warnings: [], error: null },
                candidates: [
                    candidate("active-port", {
                        portInventory: { status: "online", entries: [runningEntry], warnings: [], ingress: [], error: null },
                    }),
                    candidate("stopped-port", {
                        portInventory: { status: "online", entries: [stoppedEntry], warnings: [], ingress: [], error: null },
                    }),
                    candidate("ingress", {
                        portInventory: {
                            status: "online",
                            entries: [],
                            warnings: [],
                            ingress: [{ ...ingress, stackName: "other", source: "traefik", nodeId: "ingress" }],
                            error: null,
                        },
                    }),
                    candidate("clean"),
                ],
            }),
        );
        expect(codes(plan, "active-port")).toEqual(["port-conflict"]);
        expect(codes(plan, "stopped-port")).toEqual(["port-conflict"]);
        expect(codes(plan, "ingress")).toEqual(["ingress-conflict"]);
        expect(plan.candidates.find((row) => row.nodeId === "active-port")?.facts.portConflicts).toHaveLength(1);
        expect(plan.candidates.find((row) => row.nodeId === "ingress")?.facts.ingressConflicts).toHaveLength(1);
        expect(plan.selected?.nodeId).toBe("clean");
    });

    it("excludes nodes with unsupported or unreachable port inventory", () => {
        const plan = planGatewayPlacement(
            input({
                candidates: [
                    candidate("unsupported", {
                        supportsPortInventory: false,
                        portInventory: { status: "unsupported", entries: [], warnings: [], ingress: [], error: null },
                    }),
                    candidate("unreachable", {
                        portInventory: { status: "unreachable", entries: [], warnings: [], ingress: [], error: "timeout" },
                    }),
                ],
            }),
        );
        expect(codes(plan, "unsupported")).toEqual(["port-inventory-unsupported"]);
        expect(codes(plan, "unreachable")).toEqual(["port-inventory-unreachable"]);
        expect(plan.selected).toBeNull();
    });

    it("fails closed when placement is disabled or settings are invalid", () => {
        const disabled = planGatewayPlacement(input({ settings: { ...SETTINGS, enabled: false } }));
        expect(disabled.executable).toBe(false);
        expect(disabled.enabled).toBe(false);
        expect(disabled.refusalReasons.map((reason) => reason.code)).toContain("placement-disabled");
        const invalid = planGatewayPlacement(input({ settings: { ...SETTINGS, maxStacks: 0 } }));
        expect(invalid.executable).toBe(false);
        expect(invalid.settingsValid).toBe(false);
        expect(invalid.refusalReasons.map((reason) => reason.code)).toContain("invalid-settings");
    });

    it("refuses unmarked or guard-ineligible stacks and preflight failures", () => {
        const reasons: GatewayPlacementReason[] = [{ code: "not-marked", service: "web", message: "Service web is not marked movable." }];
        const preflight: GatewayPlacementRefusalReason[] = [{ code: "stack-not-managed", message: "Stack files are not managed." }];
        const plan = planGatewayPlacement(
            input({
                source: { ...input().source, guard: guard({ eligible: false, reasons }) },
                preflightReasons: preflight,
            }),
        );
        expect(plan.executable).toBe(false);
        expect(plan.refusalReasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(["guard-ineligible", "stack-not-managed"]));
        expect(plan.refusalReasons.find((reason) => reason.code === "guard-ineligible")?.details?.reasons).toEqual(reasons);
    });

    it("reports route impact and merges warnings and source port errors", () => {
        const plan = planGatewayPlacement(
            input({
                warnings: ["top warning"],
                sourcePorts: {
                    bindings: [],
                    ingress: [],
                    warnings: [{ stackName: "web", message: "unresolved variable" }],
                    error: null,
                },
                source: {
                    ...input().source,
                    gatewayAware: true,
                    warnings: ["source warning"],
                    routes: [
                        {
                            id: "r-local",
                            role: "local",
                            kind: "stack",
                            ingressMode: "hostname",
                            hostnames: ["web.example"],
                            listenPort: null,
                            tlsMode: "acme",
                            enabled: true,
                            moved: true,
                        },
                        {
                            id: "r-entry",
                            role: "entry",
                            kind: "stack",
                            ingressMode: "hostname",
                            hostnames: ["web.example"],
                            listenPort: null,
                            tlsMode: "acme",
                            enabled: true,
                            moved: false,
                        },
                    ],
                },
            }),
        );
        expect(plan.routeImpact.gatewayAware).toBe(true);
        expect(plan.routeImpact.movedRouteIds).toEqual(["r-local"]);
        expect(plan.routeImpact.retractedOnSource).toBe(true);
        expect(plan.routeImpact.announcedFromTarget).toBe(true);
        expect(plan.routeImpact.routes.map((route) => route.role)).toEqual(["local", "entry"]);
        expect(plan.warnings).toEqual(expect.arrayContaining(["top warning", "source warning"]));
        expect(plan.warnings.some((warning) => warning.includes("unresolved variable"))).toBe(true);

        const failed = planGatewayPlacement(
            input({ sourcePorts: { bindings: [], ingress: [], warnings: [], error: "local inventory failed" } }),
        );
        expect(failed.executable).toBe(false);
        expect(failed.refusalReasons.map((reason) => reason.code)).toContain("source-port-inventory-unavailable");
    });

    it("includes concise guard details in candidate route and refusal data when no candidates exist", () => {
        const plan = planGatewayPlacement(input({ candidates: [] }));
        expect(plan.executable).toBe(false);
        expect(plan.selected).toBeNull();
        expect(plan.refusalReasons.map((reason) => reason.code)).toEqual(["no-eligible-candidate"]);
        expect(plan.candidates).toEqual([]);
    });
});
