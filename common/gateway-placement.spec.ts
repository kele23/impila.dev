import { describe, expect, it } from "vitest";
import {
    GATEWAY_MOVABLE_LABEL,
    GATEWAY_PLACEMENT_EXTENSION,
    GATEWAY_PLACEMENT_MOVABLE_KEY,
    evaluateGatewayPlacementAnalysis,
    normalizeGatewayMovableValue,
    type GatewayPlacementComposeAnalysis,
    type GatewayPlacementHealth,
    type GatewayPlacementMarkerIssue,
    type GatewayPlacementServiceAnalysis,
    type GatewayPlacementVolume,
    type GatewayServicePlacementMarker,
    type GatewayStackPlacementMarker,
} from "./gateway-placement";

function makeService(
    service: string,
    overrides: Partial<Omit<GatewayPlacementServiceAnalysis, "service">> = {},
): GatewayPlacementServiceAnalysis {
    return {
        service,
        marker: { service, value: "movable", movable: true, source: "service", raw: "true" },
        volumes: [],
        declaredReplicas: 2,
        ...overrides,
    };
}

function makeAnalysis(
    services: GatewayPlacementServiceAnalysis[],
    extra: {
        parsed?: boolean;
        parseError?: string | null;
        unresolved?: string[];
        issues?: GatewayPlacementMarkerIssue[];
        stack?: GatewayStackPlacementMarker;
    } = {},
): GatewayPlacementComposeAnalysis {
    return {
        parsed: extra.parsed ?? true,
        parseError: extra.parseError ?? null,
        unresolved: extra.unresolved ?? [],
        marker: {
            stack: extra.stack ?? { value: "unmarked", raw: null },
            services: services.map((service) => service.marker),
            issues: extra.issues ?? [],
        },
        services,
    };
}

function serviceReasonCodes(
    analysis: GatewayPlacementComposeAnalysis,
    service: string,
    health: GatewayPlacementHealth | null = { replicas: 2, alternativeHealthyTargets: 1 },
) {
    const result = evaluateGatewayPlacementAnalysis(analysis, health ? { [service]: health } : {});
    return result.services.find((entry) => entry.service === service)?.reasons.map((reason) => reason.code) ?? [];
}

describe("gateway placement marker constants and value normalization", () => {
    it("uses the impila.* label and x-impila extension conventions", () => {
        expect(GATEWAY_PLACEMENT_EXTENSION).toBe("x-impila");
        expect(GATEWAY_PLACEMENT_MOVABLE_KEY).toBe("movable");
        expect(GATEWAY_MOVABLE_LABEL).toBe("impila.movable");
    });

    it("accepts booleans and literal true/false strings only", () => {
        expect(normalizeGatewayMovableValue(true)).toBe(true);
        expect(normalizeGatewayMovableValue(false)).toBe(false);
        expect(normalizeGatewayMovableValue("true")).toBe(true);
        expect(normalizeGatewayMovableValue(" FALSE ")).toBe(false);
        for (const invalid of ["yes", "no", "1", "0", "on", "off", "", "maybe", 1, 0, null, undefined, {}, []]) {
            expect(normalizeGatewayMovableValue(invalid)).toBeNull();
        }
    });
});

describe("evaluateGatewayPlacementAnalysis", () => {
    it("approves every marked service with clean volumes and live replica/health facts", () => {
        const analysis = makeAnalysis([
            makeService("api", {
                volumes: [
                    {
                        service: "api",
                        kind: "tmpfs",
                        source: null,
                        target: "/tmp",
                        stateful: false,
                    },
                ],
            }),
            makeService("worker"),
        ]);
        const result = evaluateGatewayPlacementAnalysis(analysis, {
            api: { replicas: 3, alternativeHealthyTargets: 1 },
            worker: { replicas: 2, alternativeHealthyTargets: 2 },
        });
        expect(result.eligible).toBe(true);
        expect(result.reasons).toEqual([]);
        expect(
            result.services.map((service) => ({ service: service.service, eligible: service.eligible, reasons: service.reasons })),
        ).toEqual([
            { service: "api", eligible: true, reasons: [] },
            { service: "worker", eligible: true, reasons: [] },
        ]);
    });

    it("reports unmarked and explicitly disabled services without evaluating their volumes or health", () => {
        const analysis = makeAnalysis([
            makeService("plain", {
                marker: { service: "plain", value: "unmarked", movable: false, source: "none", raw: null },
                declaredReplicas: null,
                volumes: [{ service: "plain", kind: "named-volume", source: "data", target: "/data", stateful: true }],
            }),
            makeService("off", {
                marker: { service: "off", value: "immovable", movable: false, source: "service", raw: "false" },
                declaredReplicas: null,
            }),
        ]);
        const result = evaluateGatewayPlacementAnalysis(analysis);
        expect(result.eligible).toBe(false);
        expect(result.reasons.map((reason) => ({ code: reason.code, service: reason.service }))).toEqual([
            { code: "not-marked", service: "plain" },
            { code: "marker-disabled", service: "off" },
        ]);
        expect(result.reasons[0].message).toContain("plain");
        expect(result.reasons[0].message).toContain("impila.movable");
        expect(result.services[0].reasons.map((reason) => reason.code)).toEqual(["not-marked"]);
        expect(result.services[1].reasons.map((reason) => reason.code)).toEqual(["marker-disabled"]);
    });

    it("reports invalid marker issues and blocks even when a service overrides an invalid stack default", () => {
        const stackIssue: GatewayPlacementMarkerIssue = {
            code: "invalid-marker-value",
            scope: "stack",
            service: null,
            field: `${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY}`,
            value: "maybe",
            message: `Invalid ${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY} value "maybe"; expected true or false.`,
        };
        const analysis = makeAnalysis(
            [
                makeService("api", { marker: { service: "api", value: "movable", movable: true, source: "service", raw: "true" } }),
                makeService("worker", { marker: { service: "worker", value: "invalid", movable: false, source: "stack", raw: "maybe" } }),
            ],
            { stack: { value: "invalid", raw: "maybe" }, issues: [stackIssue] },
        );
        const result = evaluateGatewayPlacementAnalysis(analysis, {
            api: { replicas: 2, alternativeHealthyTargets: 1 },
            worker: { replicas: 2, alternativeHealthyTargets: 1 },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toHaveLength(1);
        expect(result.reasons[0]).toMatchObject({
            code: "invalid-marker",
            service: null,
            details: { field: "x-impila.movable", value: "maybe" },
        });
        expect(result.services[0].eligible).toBe(true);
        expect(result.services[1].eligible).toBe(false);
        expect(result.services[1].reasons).toHaveLength(1);
        expect(result.services[1].reasons[0].details).toEqual({ field: "x-impila.movable", value: "maybe" });
    });

    it("reports service-scoped invalid label values on the service only", () => {
        const issue: GatewayPlacementMarkerIssue = {
            code: "invalid-marker-value",
            scope: "service",
            service: "api",
            field: `labels.${GATEWAY_MOVABLE_LABEL}`,
            value: "yes",
            message: `Service "api" has an invalid impila.movable label value "yes"; expected true or false.`,
        };
        const analysis = makeAnalysis(
            [
                makeService("api", { marker: { service: "api", value: "invalid", movable: false, source: "service", raw: "yes" } }),
                makeService("worker"),
            ],
            { issues: [issue] },
        );
        const result = evaluateGatewayPlacementAnalysis(analysis, {
            api: { replicas: 2, alternativeHealthyTargets: 1 },
            worker: { replicas: 2, alternativeHealthyTargets: 1 },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toHaveLength(1);
        expect(result.reasons[0]).toMatchObject({
            code: "invalid-marker",
            service: "api",
            message: issue.message,
            details: { field: "labels.impila.movable", value: "yes" },
        });
        expect(result.services.find((entry) => entry.service === "api")?.eligible).toBe(false);
        expect(result.services.find((entry) => entry.service === "worker")?.eligible).toBe(true);
    });

    it("blocks each stateful volume kind and allows tmpfs", () => {
        const volumes: GatewayPlacementVolume[] = [
            { service: "api", kind: "named-volume", source: "data", target: "/var/lib/data", stateful: true },
            { service: "api", kind: "bind-mount", source: "./data", target: "/data", stateful: true },
            { service: "api", kind: "anonymous-volume", source: null, target: "/anon", stateful: true },
            { service: "api", kind: "volumes-from", source: "other", target: null, stateful: true },
            { service: "api", kind: "unknown", source: null, target: null, stateful: true },
            { service: "api", kind: "tmpfs", source: null, target: "/tmp", stateful: false },
        ];
        const analysis = makeAnalysis([makeService("api", { volumes })]);
        const result = evaluateGatewayPlacementAnalysis(analysis, { api: { replicas: 2, alternativeHealthyTargets: 1 } });
        expect(result.eligible).toBe(false);
        const statefulReasons = result.reasons.filter((reason) => reason.code === "stateful-volume");
        expect(statefulReasons).toHaveLength(5);
        expect(statefulReasons.map((reason) => reason.details?.kind)).toEqual([
            "named-volume",
            "bind-mount",
            "anonymous-volume",
            "volumes-from",
            "unknown",
        ]);
        expect(statefulReasons[0].details).toEqual({ kind: "named-volume", source: "data", target: "/var/lib/data" });
        expect(statefulReasons[0].message).toContain("stateful named-volume mount");
        expect(statefulReasons[0].message).toContain("only tmpfs mounts are allowed");
        expect(statefulReasons[1].details).toEqual({ kind: "bind-mount", source: "./data", target: "/data" });
        expect(statefulReasons[2].details).toEqual({ kind: "anonymous-volume", target: "/anon" });
        expect(statefulReasons[2].message).toContain("(anonymous)");
    });

    it("requires live health facts and ignores compose declared replicas for eligibility", () => {
        const analysis = makeAnalysis([
            makeService("declared-two", { declaredReplicas: 2 }),
            makeService("declared-one", { declaredReplicas: 1 }),
        ]);
        const missing = evaluateGatewayPlacementAnalysis(analysis);
        expect(missing.eligible).toBe(false);
        expect(missing.reasons.map((reason) => ({ code: reason.code, service: reason.service }))).toEqual([
            { code: "missing-health", service: "declared-two" },
            { code: "missing-health", service: "declared-one" },
        ]);
        expect(missing.reasons[0].message).toContain("replicas and alternativeHealthyTargets are required");
        expect(serviceReasonCodes(analysis, "declared-two")).toEqual([]);
        expect(serviceReasonCodes(analysis, "declared-one", { replicas: 2, alternativeHealthyTargets: 1 })).toEqual([]);
        expect(serviceReasonCodes(analysis, "declared-two", null)).toEqual(["missing-health"]);
    });

    it("blocks present-but-invalid live health values and zero counts fall through to threshold checks", () => {
        const analysis = makeAnalysis([makeService("api", { declaredReplicas: 2 })]);
        const invalid: Array<{ health: GatewayPlacementHealth; fields: string[] }> = [
            { health: { replicas: Number.NaN, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: Number.POSITIVE_INFINITY, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: -1, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: 2.5, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: "2" as unknown as number, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { alternativeHealthyTargets: 1 } as GatewayPlacementHealth, fields: ["replicas"] },
            { health: { replicas: 2, alternativeHealthyTargets: Number.NaN }, fields: ["alternativeHealthyTargets"] },
            { health: { replicas: 2, alternativeHealthyTargets: -1 }, fields: ["alternativeHealthyTargets"] },
            { health: { replicas: 2, alternativeHealthyTargets: 1.5 }, fields: ["alternativeHealthyTargets"] },
            { health: { replicas: 2 } as GatewayPlacementHealth, fields: ["alternativeHealthyTargets"] },
            {
                health: { replicas: Number.NaN, alternativeHealthyTargets: Number.NEGATIVE_INFINITY },
                fields: ["replicas", "alternativeHealthyTargets"],
            },
        ];
        for (const entry of invalid) {
            const result = evaluateGatewayPlacementAnalysis(analysis, { api: entry.health });
            expect(result.eligible).toBe(false);
            expect(result.reasons).toHaveLength(1);
            expect(result.reasons[0]).toMatchObject({
                code: "invalid-health",
                service: "api",
                details: { invalidFields: entry.fields },
            });
            expect(result.reasons[0].message).toContain("non-negative finite integers");
        }
        expect(serviceReasonCodes(analysis, "api", { replicas: 0, alternativeHealthyTargets: 1 })).toEqual(["sole-replica"]);
        expect(serviceReasonCodes(analysis, "api", { replicas: 2, alternativeHealthyTargets: 0 })).toEqual([
            "no-alternative-healthy-target",
        ]);
    });

    it("requires at least one alternative healthy target", () => {
        const analysis = makeAnalysis([makeService("api", { declaredReplicas: 2 })]);
        expect(serviceReasonCodes(analysis, "api", { replicas: 2, alternativeHealthyTargets: 0 })).toEqual([
            "no-alternative-healthy-target",
        ]);
        const result = evaluateGatewayPlacementAnalysis(analysis, { api: { replicas: 2, alternativeHealthyTargets: 0 } });
        expect(result.eligible).toBe(false);
        expect(result.reasons[0]).toMatchObject({
            code: "no-alternative-healthy-target",
            service: "api",
            details: { alternativeHealthyTargets: 0 },
        });
        expect(result.reasons[0].message).toContain("at least one healthy target must remain available");
        expect(serviceReasonCodes(analysis, "api", { replicas: 2, alternativeHealthyTargets: -3 })).toEqual(["invalid-health"]);
        expect(serviceReasonCodes(analysis, "api", { replicas: 2, alternativeHealthyTargets: 1 })).toEqual([]);
    });

    it("reports both replica and healthy-target blockers for a marked service", () => {
        const analysis = makeAnalysis([
            makeService("api", {
                declaredReplicas: 1,
                volumes: [{ service: "api", kind: "named-volume", source: "data", target: "/data", stateful: true }],
            }),
        ]);
        const result = evaluateGatewayPlacementAnalysis(analysis, { api: { replicas: 1, alternativeHealthyTargets: 0 } });
        expect(result.eligible).toBe(false);
        expect(result.reasons.map((reason) => reason.code)).toEqual(["stateful-volume", "sole-replica", "no-alternative-healthy-target"]);
        expect(result.services[0].eligible).toBe(false);
        expect(result.services[0].reasons).toEqual(result.reasons);
    });

    it("fails closed for unparseable compose and stacks without services", () => {
        const unparseable = evaluateGatewayPlacementAnalysis(makeAnalysis([], { parsed: false, parseError: "bad: [yaml" }));
        expect(unparseable.eligible).toBe(false);
        expect(unparseable.reasons).toHaveLength(1);
        expect(unparseable.reasons[0]).toMatchObject({ code: "compose-unparseable", service: null });
        expect(unparseable.reasons[0].message).toContain("bad: [yaml");
        expect(unparseable.services).toEqual([]);

        const empty = evaluateGatewayPlacementAnalysis(makeAnalysis([]));
        expect(empty.eligible).toBe(false);
        expect(empty.reasons[0]).toMatchObject({ code: "no-services", service: null });
        expect(empty.reasons[0].message).toContain("declares no services");
    });

    it("fails closed when compose uses constructs that require the resolved config", () => {
        const unresolved = evaluateGatewayPlacementAnalysis(
            makeAnalysis([makeService("api")], { unresolved: ["include", "services.api.extends"] }),
            { api: { replicas: 2, alternativeHealthyTargets: 1 } },
        );
        expect(unresolved.eligible).toBe(false);
        expect(unresolved.reasons).toHaveLength(1);
        expect(unresolved.reasons[0]).toMatchObject({
            code: "compose-unresolved",
            service: null,
            details: { unresolved: ["include", "services.api.extends"] },
        });
        expect(unresolved.reasons[0].message).toContain("resolved compose config");
        expect(unresolved.services).toEqual([]);
    });

    it("does not mutate the analysis passed by the caller", () => {
        const analysis = makeAnalysis(
            [
                makeService("api", {
                    marker: {
                        service: "api",
                        value: "movable",
                        movable: true,
                        source: "stack",
                        raw: "true",
                    } as GatewayServicePlacementMarker,
                    volumes: [{ service: "api", kind: "named-volume", source: "data", target: "/data", stateful: true }],
                }),
            ],
            { stack: { value: "movable", raw: "true" } },
        );
        const snapshot = JSON.stringify(analysis);
        evaluateGatewayPlacementAnalysis(analysis, { api: { replicas: 2, alternativeHealthyTargets: 1 } });
        expect(JSON.stringify(analysis)).toBe(snapshot);
    });
});
