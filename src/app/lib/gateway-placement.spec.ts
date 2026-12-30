import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    PLACEMENT_ALERT_KINDS,
    PLACEMENT_EXECUTE_TIMEOUT_MS,
    PLACEMENT_PREVIEW_TIMEOUT_MS,
    PLACEMENT_RUN_KIND,
    executeGatewayPlacement,
    formatPlacementMetricValue,
    formatPlacementScore,
    normalizePlacementPlan,
    placementConfigToForm,
    placementErrorView,
    placementFormBusy,
    placementHealthRows,
    placementMetricLabelKey,
    placementPreviewSummary,
    placementRollbackFromMessage,
    placementRollbackKey,
    placementRunDetailSummary,
    previewGatewayPlacement,
    sortPlacementCandidates,
    validatePlacementForm,
} from "./gateway-placement";
import type { GatewayPlacementPlan, PlacementCandidate, PlacementFormValues } from "./gateway-placement";

function candidate(overrides: Partial<PlacementCandidate> = {}): PlacementCandidate {
    return {
        nodeId: "node-a",
        name: "Node A",
        eligible: true,
        rank: 1,
        score: 0.123456,
        reasons: [],
        warnings: [],
        facts: {
            inventoryComplete: true,
            cpus: 4,
            load1: 0.4,
            cpuLoadPerCore: 0.1,
            totalMemBytes: 8_000_000_000,
            freeMemBytes: 6_000_000_000,
            memoryUsedPercent: 25,
            diskFreePercent: 50,
            stacks: 2,
            runningStacks: 1,
            version: "1.5.0",
            scopes: ["read", "write", "admin"],
            capabilities: ["move-v2"],
            thresholds: [
                { metric: "cpu-load-per-core", value: 0.1, limit: 0.85, passed: true },
                { metric: "memory-used-percent", value: 25, limit: 85, passed: true },
            ],
            targetHasStack: false,
            gateway: { checked: true, enabled: true, routeConflict: false, error: null },
            portConflicts: [],
            ingressConflicts: [],
        },
        ...overrides,
    };
}

function plan(overrides: Partial<GatewayPlacementPlan> = {}): GatewayPlacementPlan {
    return {
        stackName: "web",
        settings: {
            enabled: true,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
        },
        settingsValid: true,
        enabled: true,
        source: {
            nodeId: "local-node",
            name: "Local Node",
            health: { web: { replicas: 2, alternativeHealthyTargets: 1 } },
            guard: {
                eligible: true,
                reasons: [],
                services: [
                    {
                        service: "web",
                        eligible: true,
                        marker: { service: "web", value: "movable", raw: "true", source: "stack", movable: true },
                        volumes: [],
                        reasons: [],
                    },
                ],
                marker: {
                    stack: { value: "movable", raw: "true" },
                    services: [],
                    issues: [],
                },
            },
        },
        routeImpact: {
            gatewayAware: true,
            routes: [
                {
                    id: "route-1",
                    role: "local",
                    kind: "stack",
                    ingressMode: "hostname",
                    hostnames: ["web.example"],
                    listenPort: null,
                    tlsMode: "acme",
                    enabled: true,
                    moved: true,
                },
            ],
            movedRouteIds: ["route-1"],
            retractedOnSource: true,
            announcedFromTarget: true,
        },
        candidates: [candidate()],
        selected: { nodeId: "node-a", name: "Node A", score: 0.123456, rank: 1 },
        executable: true,
        refusalReasons: [],
        warnings: [],
        ...overrides,
    };
}

function form(overrides: Partial<PlacementFormValues> = {}): PlacementFormValues {
    return {
        enabled: true,
        maxCpuLoadPerCore: "0.85",
        maxMemoryUsedPercent: "85",
        minDiskFreePercent: "15",
        maxStacks: "50",
        maxRunningStacks: "25",
        autoEnabled: false,
        autoIntervalMinutes: "15",
        autoCooldownMinutes: "60",
        autoMaxMovesPerRun: "1",
        ...overrides,
    };
}

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("placement RPC wrappers", () => {
    it("previews with the stack name and normalizes the returned plan", async () => {
        const raw = plan();
        emitTopAck.mockResolvedValueOnce({ ok: true, placement: raw });
        const res = await previewGatewayPlacement("web");
        expect(emitTopAck).toHaveBeenLastCalledWith("previewGatewayPlacement", { stackName: "web" });
        expect(res.ok).toBe(true);
        expect(res.placement?.selected).toEqual(raw.selected);
        expect(res.placement?.candidates[0].facts.thresholds).toHaveLength(2);
        expect(res.placement?.routeImpact.movedRouteIds).toEqual(["route-1"]);
    });

    it("fails when a successful preview reply has no plan object", async () => {
        emitTopAck.mockResolvedValueOnce({ ok: true, placement: "nope" });
        await expect(previewGatewayPlacement("web")).resolves.toEqual({
            ok: false,
            msg: "ops.placement.errors.previewFailed",
            msgi18n: true,
        });
    });

    it("preserves server refusal code and reasons on preview and execute", async () => {
        const reasons = [{ code: "placement-disabled", message: "Placement is disabled" }];
        emitTopAck.mockResolvedValueOnce({ ok: false, msg: "Placement is disabled", code: "placement-disabled", reasons });
        const preview = await previewGatewayPlacement("web");
        expect(preview).toMatchObject({ ok: false, msg: "Placement is disabled", code: "placement-disabled", reasons });

        emitTopAck.mockResolvedValueOnce({
            ok: false,
            msg: "Move failed. The source stack was restored.",
            code: "placement-failed",
            rollback: "restored",
            auditRunId: 5,
            reasons: reasons,
        });
        const failed = await executeGatewayPlacement("web");
        expect(failed).toMatchObject({
            ok: false,
            code: "placement-failed",
            rollback: "restored",
            auditRunId: 5,
            reasons,
        });

        emitTopAck.mockResolvedValueOnce({ ok: false, msg: "Another placement is in progress", code: "busy" });
        const execute = await executeGatewayPlacement("web");
        expect(execute).toMatchObject({ ok: false, code: "busy", msg: "Another placement is in progress" });
        expect(emitTopAck).toHaveBeenLastCalledWith("executeGatewayPlacement", { stackName: "web" });
    });

    it("returns a normalized execution result with audit run id", async () => {
        const raw = {
            ok: true,
            stackName: "web",
            source: { nodeId: "local-node", name: "Local Node" },
            target: { nodeId: "node-a", name: "Node A", rank: 1, score: 0.123456 },
            placement: plan(),
            move: { stackName: "web", source: "", target: "node-a", mode: "v2" },
            auditRunId: 9,
        };
        emitTopAck.mockResolvedValueOnce(raw);
        const res = await executeGatewayPlacement("web");
        expect(res.ok).toBe(true);
        expect(res.stackName).toBe("web");
        expect(res.target).toEqual(raw.target);
        expect(res.auditRunId).toBe(9);
        expect(res.move?.mode).toBe("v2");
    });

    it("uses distinct preview and execute deadlines", () => {
        expect(PLACEMENT_PREVIEW_TIMEOUT_MS).toBe(120_000);
        expect(PLACEMENT_EXECUTE_TIMEOUT_MS).toBe(30 * 60 * 1000);
        expect(PLACEMENT_RUN_KIND).toBe("placement");
        expect(PLACEMENT_ALERT_KINDS).toEqual(["placement-refused", "placement-failed", "gateway-move-refused", "gateway-move-failed"]);
    });
});

describe("placement settings form validation", () => {
    it("maps defaults from config", () => {
        expect(placementConfigToForm(null)).toEqual({
            enabled: false,
            maxCpuLoadPerCore: "0.85",
            maxMemoryUsedPercent: "85",
            minDiskFreePercent: "15",
            maxStacks: "50",
            maxRunningStacks: "25",
            autoEnabled: false,
            autoIntervalMinutes: "15",
            autoCooldownMinutes: "60",
            autoMaxMovesPerRun: "1",
        });
        expect(
            placementConfigToForm({
                enabled: true,
                maxCpuLoadPerCore: 0.5,
                maxMemoryUsedPercent: 70,
                minDiskFreePercent: 20,
                maxStacks: 10,
                maxRunningStacks: 0,
                auto: { enabled: true, intervalMinutes: 30, cooldownMinutes: 120, maxMovesPerRun: 3 },
            }),
        ).toEqual({
            enabled: true,
            maxCpuLoadPerCore: "0.5",
            maxMemoryUsedPercent: "70",
            minDiskFreePercent: "20",
            maxStacks: "10",
            maxRunningStacks: "0",
            autoEnabled: true,
            autoIntervalMinutes: "30",
            autoCooldownMinutes: "120",
            autoMaxMovesPerRun: "3",
        });
    });

    it("accepts valid threshold values and keeps the enabled flag", () => {
        const result = validatePlacementForm(form());
        expect(result.errors).toEqual({});
        expect(result.values).toEqual({
            enabled: true,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
        });
        expect(validatePlacementForm(form({ enabled: false, maxRunningStacks: "0" })).values?.enabled).toBe(false);
        expect(
            validatePlacementForm(form({ maxCpuLoadPerCore: "100", minDiskFreePercent: "0", maxMemoryUsedPercent: "0" })).values,
        ).not.toBeNull();
    });

    it("rejects out-of-range and non-numeric fields with field keys", () => {
        expect(validatePlacementForm(form({ maxCpuLoadPerCore: "0" })).errors).toEqual({ maxCpuLoadPerCore: "maxCpuLoadPerCore" });
        expect(validatePlacementForm(form({ maxCpuLoadPerCore: "100.1" })).errors.maxCpuLoadPerCore).toBeTruthy();
        expect(validatePlacementForm(form({ maxCpuLoadPerCore: "-1" })).errors.maxCpuLoadPerCore).toBeTruthy();
        expect(validatePlacementForm(form({ maxCpuLoadPerCore: "abc" })).errors.maxCpuLoadPerCore).toBeTruthy();
        expect(validatePlacementForm(form({ maxMemoryUsedPercent: "101" })).errors.maxMemoryUsedPercent).toBeTruthy();
        expect(validatePlacementForm(form({ maxMemoryUsedPercent: "1.5.2" })).errors.maxMemoryUsedPercent).toBeTruthy();
        expect(validatePlacementForm(form({ minDiskFreePercent: "-1" })).errors.minDiskFreePercent).toBeTruthy();
        expect(validatePlacementForm(form({ maxStacks: "0" })).errors.maxStacks).toBeTruthy();
        expect(validatePlacementForm(form({ maxStacks: "2.5" })).errors.maxStacks).toBeTruthy();
        expect(validatePlacementForm(form({ maxStacks: "1000001" })).errors.maxStacks).toBeTruthy();
        expect(validatePlacementForm(form({ maxRunningStacks: "-1" })).errors.maxRunningStacks).toBeTruthy();
        expect(validatePlacementForm(form({ maxRunningStacks: "" })).errors.maxRunningStacks).toBeTruthy();
        expect(validatePlacementForm(form({ autoIntervalMinutes: "4" })).errors.autoIntervalMinutes).toBeTruthy();
        expect(validatePlacementForm(form({ autoIntervalMinutes: "1441" })).errors.autoIntervalMinutes).toBeTruthy();
        expect(validatePlacementForm(form({ autoCooldownMinutes: "4" })).errors.autoCooldownMinutes).toBeTruthy();
        expect(validatePlacementForm(form({ autoCooldownMinutes: "10081" })).errors.autoCooldownMinutes).toBeTruthy();
        expect(validatePlacementForm(form({ autoMaxMovesPerRun: "0" })).errors.autoMaxMovesPerRun).toBeTruthy();
        expect(validatePlacementForm(form({ autoMaxMovesPerRun: "11" })).errors.autoMaxMovesPerRun).toBeTruthy();
    });

    it("returns no parsed values when any field is invalid", () => {
        const result = validatePlacementForm(form({ maxStacks: "0", maxRunningStacks: "x" }));
        expect(result.values).toBeNull();
        expect(Object.keys(result.errors).sort()).toEqual(["maxRunningStacks", "maxStacks"]);
    });
});

describe("placement plan normalization and rendering helpers", () => {
    it("rejects a non-object plan and fills defaults for missing fields", () => {
        expect(normalizePlacementPlan(null)).toBeNull();
        expect(normalizePlacementPlan("nope")).toBeNull();
        const minimal = normalizePlacementPlan({ stackName: "web" });
        expect(minimal?.stackName).toBe("web");
        expect(minimal?.enabled).toBe(false);
        expect(minimal?.settings.enabled).toBe(false);
        expect(minimal?.candidates).toEqual([]);
        expect(minimal?.source.guard.services).toEqual([]);
        expect(minimal?.routeImpact.routes).toEqual([]);
    });

    it("normalizes guard reasons, health facts, routes and candidates", () => {
        const normalized = normalizePlacementPlan({
            stackName: "web",
            settings: { enabled: true, maxCpuLoadPerCore: 0.5 },
            settingsValid: false,
            enabled: true,
            source: {
                nodeId: "local-node",
                name: "Local Node",
                health: { web: { replicas: 2, alternativeHealthyTargets: 1 } },
                guard: {
                    eligible: false,
                    reasons: [{ code: "sole-replica", service: "web", message: "Only one replica" }],
                    services: [
                        {
                            service: "web",
                            eligible: false,
                            marker: { value: "movable", raw: "true", source: "stack", movable: true },
                            volumes: [{ service: "web", kind: "bind-mount", source: "/data", target: "/data", stateful: true }],
                            reasons: [{ code: "stateful-volume", service: "web", message: "Stateful mount" }],
                        },
                    ],
                    marker: {
                        stack: { value: "movable", raw: "true" },
                        services: [{ service: "web", value: "movable", raw: "true", source: "stack", movable: true }],
                        issues: [
                            {
                                code: "invalid-marker-value",
                                scope: "service",
                                service: "web",
                                field: "impila.movable",
                                value: "maybe",
                                message: "Invalid",
                            },
                        ],
                    },
                },
            },
            routeImpact: {
                gatewayAware: true,
                routes: [
                    {
                        id: "r1",
                        role: "backend",
                        kind: "stack",
                        ingressMode: "port",
                        hostnames: [],
                        listenPort: 8080,
                        tlsMode: "none",
                        enabled: true,
                        moved: true,
                    },
                ],
                movedRouteIds: ["r1"],
                retractedOnSource: true,
                announcedFromTarget: true,
            },
            candidates: [
                {
                    nodeId: "node-b",
                    name: "Node B",
                    eligible: false,
                    rank: null,
                    score: null,
                    reasons: [{ code: "threshold-cpu", message: "CPU too high" }],
                    warnings: ["slow link"],
                    facts: {
                        inventoryComplete: true,
                        cpus: 2,
                        load1: 3,
                        cpuLoadPerCore: 1.5,
                        memoryUsedPercent: 50,
                        diskFreePercent: 10,
                        stacks: 4,
                        runningStacks: 2,
                        thresholds: [{ metric: "cpu-load-per-core", value: 1.5, limit: 0.85, passed: false, details: { cpus: 2 } }],
                        targetHasStack: false,
                        gateway: null,
                        portConflicts: [{ service: "web" }],
                        ingressConflicts: [],
                    },
                },
            ],
            selected: null,
            executable: false,
            refusalReasons: [{ code: "guard-ineligible", message: "Guard failed" }],
            warnings: ["stale inventory"],
        });
        expect(normalized).not.toBeNull();
        expect(normalized?.settingsValid).toBe(false);
        expect(normalized?.settings.maxCpuLoadPerCore).toBe(0.5);
        expect(normalized?.settings.maxMemoryUsedPercent).toBe(85);
        expect(normalized?.source.guard.eligible).toBe(false);
        expect(normalized?.source.guard.reasons[0]).toMatchObject({ code: "sole-replica", service: "web" });
        expect(normalized?.source.guard.services[0].volumes[0]).toMatchObject({ kind: "bind-mount", stateful: true });
        expect(normalized?.source.guard.marker.issues).toHaveLength(1);
        expect(normalized?.routeImpact.routes[0]).toMatchObject({ id: "r1", ingressMode: "port", listenPort: 8080 });
        expect(normalized?.routeImpact.retractedOnSource).toBe(true);
        expect(normalized?.candidates[0].reasons[0].code).toBe("threshold-cpu");
        expect(normalized?.candidates[0].facts.thresholds[0]).toMatchObject({ metric: "cpu-load-per-core", passed: false });
        expect(normalized?.candidates[0].facts.portConflicts).toHaveLength(1);
        expect(normalized?.candidates[0].warnings).toEqual(["slow link"]);
        expect(normalized?.refusalReasons[0].code).toBe("guard-ineligible");
        expect(normalized?.warnings).toEqual(["stale inventory"]);
    });

    it("summarizes executable, blocked and disabled plans", () => {
        expect(placementPreviewSummary(plan())).toMatchObject({
            status: "executable",
            guardEligible: true,
            candidateCount: 1,
            eligibleCount: 1,
            routeCount: 1,
            refusalCodes: [],
        });
        expect(
            placementPreviewSummary(
                plan({
                    enabled: true,
                    executable: false,
                    selected: null,
                    refusalReasons: [{ code: "guard-ineligible", message: "Guard failed" }],
                    candidates: [candidate(), candidate({ nodeId: "node-b", name: "Node B", eligible: false, rank: null })],
                }),
            ),
        ).toMatchObject({ status: "blocked", refusalCodes: ["guard-ineligible"], candidateCount: 2, eligibleCount: 1 });
        expect(placementPreviewSummary(plan({ enabled: false, executable: false })).status).toBe("disabled");
    });

    it("sorts eligible candidates by rank before excluded candidates", () => {
        const sorted = sortPlacementCandidates([
            candidate({ nodeId: "node-c", name: "C", eligible: false, rank: null }),
            candidate({ nodeId: "node-b", name: "B", eligible: true, rank: 2 }),
            candidate({ nodeId: "node-a", name: "A", eligible: true, rank: 1 }),
            candidate({ nodeId: "node-a2", name: "A ", eligible: false, rank: null }),
        ]);
        expect(sorted.map((entry) => entry.nodeId)).toEqual(["node-a", "node-b", "node-a2", "node-c"]);
    });

    it("builds health rows from guard services and marks missing live facts", () => {
        expect(placementHealthRows(plan())).toEqual([{ service: "web", replicas: 2, alternativeHealthyTargets: 1 }]);
        const missing = plan();
        missing.source.health = {};
        expect(placementHealthRows(missing)).toEqual([{ service: "web", replicas: null, alternativeHealthyTargets: null }]);
    });

    it("formats threshold metrics and scores", () => {
        expect(placementMetricLabelKey("cpu-load-per-core")).toBe("ops.placement.thresholds.cpu");
        expect(placementMetricLabelKey("memory-used-percent")).toBe("ops.placement.thresholds.memory");
        expect(placementMetricLabelKey("disk-free-percent")).toBe("ops.placement.thresholds.disk");
        expect(placementMetricLabelKey("stacks")).toBe("ops.placement.thresholds.stacks");
        expect(placementMetricLabelKey("running-stacks")).toBe("ops.placement.thresholds.runningStacks");
        expect(placementMetricLabelKey("odd")).toBe("ops.placement.thresholds.other");
        expect(formatPlacementMetricValue("cpu-load-per-core", 0.85)).toBe("0.85");
        expect(formatPlacementMetricValue("memory-used-percent", 62.45)).toBe("62.5%");
        expect(formatPlacementMetricValue("disk-free-percent", 15)).toBe("15%");
        expect(formatPlacementMetricValue("stacks", 50)).toBe("50");
        expect(formatPlacementScore(0.123456)).toBe("0.123");
        expect(formatPlacementScore(null)).toBe("—");
    });

    it("derives rollback summaries and translation keys from error messages", () => {
        expect(placementRollbackFromMessage("Move failed. Rollback also failed: boom")).toBe("rollback-failed");
        expect(placementRollbackFromMessage("The target state is uncertain; check the target")).toBe("uncertain");
        expect(placementRollbackFromMessage("Failed. The source stack and source routes were restored.")).toBe("restored");
        expect(placementRollbackFromMessage("Failed. The source stack was restarted.")).toBe("restored");
        expect(placementRollbackFromMessage("Failed with no note")).toBe("reported-in-error");
        expect(placementRollbackKey("restored")).toBe("ops.placement.rollback.restored");
        expect(placementRollbackKey("rollback-failed")).toBe("ops.placement.rollback.rollback-failed");
        expect(placementRollbackKey("uncertain")).toBe("ops.placement.rollback.uncertain");
        expect(placementRollbackKey("reported-in-error")).toBe("ops.placement.rollback.reported-in-error");
        expect(placementRollbackKey("other")).toBeNull();
    });

    it("parses placement audit run details and tolerates malformed input", () => {
        const success = placementRunDetailSummary(
            JSON.stringify({
                outcome: "success",
                target: { nodeId: "node-a", name: "Node A" },
                selected: { nodeId: "node-a", name: "Node A" },
                refusalReasons: [],
                truncated: false,
            }),
        );
        expect(success).toMatchObject({
            outcome: "success",
            targetNodeId: "node-a",
            targetName: "Node A",
            error: null,
            rollback: null,
            refusalCodes: [],
            truncated: false,
        });
        const failed = placementRunDetailSummary(
            JSON.stringify({
                outcome: "failed",
                target: { nodeId: "node-a", name: "Node A" },
                error: "Health gate failed",
                rollback: "restored",
                refusalReasons: [{ code: "no-eligible-candidate", message: "x" }],
                truncated: true,
            }),
        );
        expect(failed).toMatchObject({
            outcome: "failed",
            error: "Health gate failed",
            rollback: "restored",
            refusalCodes: ["no-eligible-candidate"],
            truncated: true,
        });
        const refusal = placementRunDetailSummary(
            JSON.stringify({ outcome: "refused", selected: null, refusalReasons: [{ code: "guard-ineligible" }] }),
        );
        expect(refusal.refusalCodes).toEqual(["guard-ineligible"]);
        expect(refusal.automatic).toBe(false);
        const automatic = placementRunDetailSummary(
            JSON.stringify({ outcome: "success", trigger: "automatic", target: { nodeId: "node-a", name: "Node A" } }),
        );
        expect(automatic).toMatchObject({ trigger: "automatic", automatic: true, targetNodeId: "node-a" });
        expect(placementRunDetailSummary("not json").raw).toBe("not json");
        expect(placementRunDetailSummary("not json").outcome).toBeNull();
        expect(placementRunDetailSummary(null)).toMatchObject({ raw: null, outcome: null, refusalCodes: [] });
    });
});

describe("placement error view", () => {
    it("classifies failed moves and prefers the server-provided rollback", () => {
        const reasons = [{ code: "placement-failed", message: "Move failed" }];
        expect(
            placementErrorView({
                ok: false,
                code: "placement-failed",
                msg: "Move failed. The source stack was restored.",
                rollback: "uncertain",
                auditRunId: 5,
                reasons,
            }),
        ).toEqual({
            titleKey: "ops.placement.executeFailedTitle",
            rollback: "uncertain",
            reasons,
            auditRunId: 5,
        });
    });

    it("falls back to message classification only for failed moves without a server rollback", () => {
        expect(placementErrorView({ ok: false, code: "placement-failed", msg: "Move failed. Rollback also failed: boom" })).toMatchObject({
            titleKey: "ops.placement.executeFailedTitle",
            rollback: "rollback-failed",
            reasons: [],
            auditRunId: null,
        });
    });

    it("never shows a rollback for refusals, busy or non-move errors and gives them their own titles", () => {
        const reasons = [{ code: "placement-disabled", message: "Placement is disabled" }];
        expect(
            placementErrorView({
                ok: false,
                code: "placement-refused",
                msg: "Placement refused. The source stack was restored.",
                reasons,
                auditRunId: 8,
            }),
        ).toEqual({
            titleKey: "ops.placement.executeRefusedTitle",
            rollback: null,
            reasons,
            auditRunId: 8,
        });
        expect(placementErrorView({ ok: false, code: "busy", msg: "Another placement is in progress" })).toEqual({
            titleKey: "ops.placement.executeBusyTitle",
            rollback: null,
            reasons: [],
            auditRunId: null,
        });
        expect(placementErrorView({ ok: false, msg: "Validation failed. The source stack was restored." }).rollback).toBeNull();
    });

    it("blocks settings save while another save or execution is running", () => {
        expect(placementFormBusy({ disabled: false, saving: false, executing: false })).toBe(false);
        expect(placementFormBusy({ disabled: false, saving: false, executing: true })).toBe(true);
        expect(placementFormBusy({ disabled: false, saving: true, executing: false })).toBe(true);
        expect(placementFormBusy({ disabled: true, saving: false, executing: false })).toBe(true);
    });
});

describe("placement i18n coverage", () => {
    const en = JSON.parse(readFileSync(new URL("../../lang/en.json", import.meta.url), "utf8")) as Record<string, unknown>;

    function hasKey(key: string): boolean {
        let cursor: unknown = en;
        for (const part of key.split(".")) {
            if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
                return false;
            }
            const record = cursor as Record<string, unknown>;
            if (!(part in record)) {
                return false;
            }
            cursor = record[part];
        }
        return typeof cursor === "string" && cursor.length > 0;
    }

    it("contains the placement settings, preview and history keys", () => {
        const keys = [
            "ops.tabs.placement",
            "ops.kinds.placement",
            "ops.kinds.placement-refused",
            "ops.kinds.placement-failed",
            "ops.kinds.gateway-move-refused",
            "ops.kinds.gateway-move-failed",
            "ops.activity.status.refused",
            "ops.stack.placementTitle",
            "ops.stack.placementDescription",
            "ops.stack.placementOpenOps",
            "ops.placement.title",
            "ops.placement.description",
            "ops.placement.enabled",
            "ops.placement.enabledHint",
            "ops.placement.thresholdsTitle",
            "ops.placement.maxCpuLoadPerCore",
            "ops.placement.maxCpuLoadPerCoreHint",
            "ops.placement.maxMemoryUsedPercent",
            "ops.placement.maxMemoryUsedPercentHint",
            "ops.placement.minDiskFreePercent",
            "ops.placement.minDiskFreePercentHint",
            "ops.placement.maxStacks",
            "ops.placement.maxStacksHint",
            "ops.placement.maxRunningStacks",
            "ops.placement.maxRunningStacksHint",
            "ops.placement.autoTitle",
            "ops.placement.autoEnabled",
            "ops.placement.autoEnabledHint",
            "ops.placement.autoIntervalMinutes",
            "ops.placement.autoIntervalMinutesHint",
            "ops.placement.autoCooldownMinutes",
            "ops.placement.autoCooldownMinutesHint",
            "ops.placement.autoMaxMovesPerRun",
            "ops.placement.autoMaxMovesPerRunHint",
            "ops.placement.autoTriggerNote",
            "ops.placement.autoOptInNote",
            "ops.placement.autoSafetyNote",
            "ops.placement.autoImpactNote",
            "ops.placement.autoLastRun",
            "ops.placement.autoRun",
            "ops.placement.autoRunning",
            "ops.placement.autoRunHint",
            "ops.placement.autoRunConfirmTitle",
            "ops.placement.autoRunConfirmMessage",
            "ops.placement.autoRunConfirmButton",
            "ops.placement.autoRunSucceeded",
            "ops.placement.limitsTitle",
            "ops.placement.limitsNote",
            "ops.placement.save",
            "ops.placement.saved",
            "ops.placement.remoteNote",
            "ops.placement.previewTitle",
            "ops.placement.previewDescription",
            "ops.placement.stackLabel",
            "ops.placement.stackPlaceholder",
            "ops.placement.previewAction",
            "ops.placement.previewing",
            "ops.placement.executeAction",
            "ops.placement.executing",
            "ops.placement.executeHint",
            "ops.placement.executeBlockedHint",
            "ops.placement.confirmTitle",
            "ops.placement.confirmMessage",
            "ops.placement.confirmButton",
            "ops.placement.executeSuccessTitle",
            "ops.placement.executeSuccessTarget",
            "ops.placement.executeSuccessMove",
            "ops.placement.executeSucceeded",
            "ops.placement.executeFailedTitle",
            "ops.placement.executeRefusedTitle",
            "ops.placement.executeBusyTitle",
            "ops.placement.auditRun",
            "ops.placement.selectedTarget",
            "ops.placement.noTarget",
            "ops.placement.candidateCounts",
            "ops.placement.effectiveSettings",
            "ops.placement.guardTitle",
            "ops.placement.guardEligible",
            "ops.placement.guardIneligible",
            "ops.placement.stackMarker",
            "ops.placement.healthTitle",
            "ops.placement.routeImpactTitle",
            "ops.placement.gatewayAware",
            "ops.placement.noRoutes",
            "ops.placement.retractedOnSource",
            "ops.placement.announcedFromTarget",
            "ops.placement.routeMoved",
            "ops.placement.warningsTitle",
            "ops.placement.refusalsTitle",
            "ops.placement.candidatesTitle",
            "ops.placement.noCandidates",
            "ops.placement.candidateEligible",
            "ops.placement.candidateExcluded",
            "ops.placement.scoreLabel",
            "ops.placement.thresholdFactsTitle",
            "ops.placement.pass",
            "ops.placement.fail",
            "ops.placement.historyTitle",
            "ops.placement.historyDescription",
            "ops.placement.historyEmpty",
            "ops.placement.historyEmptyDescription",
            "ops.placement.historyAutomatic",
            "ops.placement.historyTarget",
            "ops.placement.historyOutcome",
            "ops.placement.historyError",
            "ops.placement.historyRefusals",
            "ops.placement.historyTruncated",
            "ops.placement.historyDetail",
            "stacks.move.gatewayAwareNote",
            "nodes.drain.gatewayAwareNote",
        ];
        for (const key of keys) {
            expect(hasKey(key), key).toBe(true);
        }
    });

    it("contains form error, threshold, marker and rollback labels", () => {
        const keys = [
            "ops.placement.errors.maxCpuLoadPerCore",
            "ops.placement.errors.maxMemoryUsedPercent",
            "ops.placement.errors.minDiskFreePercent",
            "ops.placement.errors.maxStacks",
            "ops.placement.errors.maxRunningStacks",
            "ops.placement.errors.autoIntervalMinutes",
            "ops.placement.errors.autoCooldownMinutes",
            "ops.placement.errors.autoMaxMovesPerRun",
            "ops.placement.errors.autoRun",
            "ops.placement.errors.fixErrors",
            "ops.placement.errors.stackRequired",
            "ops.placement.errors.loadStacks",
            "ops.placement.errors.previewFailed",
            "ops.placement.errors.executeFailed",
            "ops.placement.errors.busy",
            ...["cpu", "memory", "disk", "stacks", "runningStacks", "other"].map((key) => "ops.placement.thresholds." + key),
            ...["movable", "immovable", "unmarked", "invalid"].map((key) => "ops.placement.markerValues." + key),
            ...["stack", "service", "none"].map((key) => "ops.placement.markerSources." + key),
            ...["local", "backend", "entry"].map((key) => "ops.placement.routeRoles." + key),
            ...["v2", "legacy"].map((key) => "ops.placement.moveMode." + key),
            ...["executable", "blocked", "disabled"].map((key) => "ops.placement.status." + key),
            ...["restored", "rollback-failed", "uncertain", "reported-in-error"].map((key) => "ops.placement.rollback." + key),
            "ops.placement.rollbackLabel",
            "ops.placement.portConflicts",
            "ops.placement.ingressConflicts",
            "ops.placement.columns.service",
            "ops.placement.columns.marker",
            "ops.placement.columns.eligible",
            "ops.placement.columns.replicas",
            "ops.placement.columns.alternatives",
            "ops.placement.columns.metric",
            "ops.placement.columns.value",
            "ops.placement.columns.limit",
            "ops.placement.columns.result",
        ];
        for (const key of keys) {
            expect(hasKey(key), key).toBe(true);
        }
    });
});
