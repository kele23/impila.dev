import { describe, expect, it } from "vitest";
import yaml from "yaml";
import { GATEWAY_MOVABLE_LABEL, type GatewayPlacementHealth } from "../../common/gateway-placement";
import { analyzeGatewayPlacementCompose, evaluateGatewayPlacement, parseGatewayPlacementMarker } from "./gateway-placement";

function lines(...parts: string[]): string {
    return parts.join("\n");
}

const HEALTH = { replicas: 2, alternativeHealthyTargets: 1 };

describe("gateway placement marker parsing", () => {
    it("treats a standard compose stack as unmarked and blocks it by default", () => {
        const compose = lines("services:", "  web:", "    image: nginx", "    deploy:", "      replicas: 2");
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.stack).toEqual({ value: "unmarked", raw: null });
        expect(marker.services).toEqual([{ service: "web", value: "unmarked", movable: false, source: "none", raw: null }]);
        expect(marker.issues).toEqual([]);

        const result = evaluateGatewayPlacement({ compose, health: { web: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toHaveLength(1);
        expect(result.reasons[0]).toMatchObject({ code: "not-marked", service: "web" });
        expect(result.reasons[0].message).toContain("not marked movable");
        expect(result.reasons[0].message).toContain(GATEWAY_MOVABLE_LABEL);
    });

    it("applies the stack-level x-impila.movable default to every service", () => {
        const compose = lines("x-impila:", "  movable: true", "services:", "  api:", "    image: nginx", "  worker:", "    image: busybox");
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.stack).toEqual({ value: "movable", raw: "true" });
        expect(marker.issues).toEqual([]);
        expect(marker.services).toEqual([
            { service: "api", value: "movable", movable: true, source: "stack", raw: "true" },
            { service: "worker", value: "movable", movable: true, source: "stack", raw: "true" },
        ]);
        expect(evaluateGatewayPlacement({ compose, health: { api: HEALTH, worker: HEALTH } }).eligible).toBe(true);
    });

    it("parses service labels in map and list forms and lets them override the stack default", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            '      impila.movable: "true"',
            "  worker:",
            "    image: busybox",
            "    labels:",
            "      - impila.movable=TRUE",
            "  db:",
            "    image: postgres",
            "    labels:",
            '      impila.movable: "false"',
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.services).toEqual([
            { service: "api", value: "movable", movable: true, source: "service", raw: "true" },
            { service: "db", value: "immovable", movable: false, source: "service", raw: "false" },
            { service: "worker", value: "movable", movable: true, source: "service", raw: "TRUE" },
        ]);
        const result = evaluateGatewayPlacement({
            compose,
            health: { api: HEALTH, db: HEALTH, worker: HEALTH },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual([expect.objectContaining({ code: "marker-disabled", service: "db" })]);
        expect(result.services.find((service) => service.service === "api")?.eligible).toBe(true);
        expect(result.services.find((service) => service.service === "worker")?.eligible).toBe(true);
        expect(result.services.find((service) => service.service === "db")?.eligible).toBe(false);
    });

    it("accepts YAML boolean label values and an explicit stack-level false default with service overrides", () => {
        const compose = lines(
            "x-impila:",
            "  movable: false",
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            "      impila.movable: true",
            "  worker:",
            "    image: busybox",
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.stack).toEqual({ value: "immovable", raw: "false" });
        expect(marker.services).toEqual([
            { service: "api", value: "movable", movable: true, source: "service", raw: "true" },
            { service: "worker", value: "immovable", movable: false, source: "stack", raw: "false" },
        ]);
        const result = evaluateGatewayPlacement({ compose, health: { api: HEALTH, worker: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual([expect.objectContaining({ code: "marker-disabled", service: "worker" })]);
    });

    it("ignores unknown x-impila keys and treats a null x-impila as absent", () => {
        const compose = lines(
            "x-impila:",
            "  placement:",
            "    enabled: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            "      com.example.other: value",
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.stack).toEqual({ value: "unmarked", raw: null });
        expect(marker.issues).toEqual([]);
        expect(marker.services[0].value).toBe("unmarked");

        const nullExtension = lines("x-impila:", "services:", "  api:", "    image: nginx");
        expect(parseGatewayPlacementMarker(nullExtension).stack).toEqual({ value: "unmarked", raw: null });
        expect(parseGatewayPlacementMarker(nullExtension).issues).toEqual([]);
    });

    it("reports invalid service label values on the service and never falls back to the stack default", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  bad-word:",
            "    image: nginx",
            "    labels:",
            '      impila.movable: "yes"',
            "  bad-empty:",
            "    image: nginx",
            "    labels:",
            "      - impila.movable",
            "  bad-number:",
            "    image: nginx",
            "    labels:",
            "      impila.movable: 1",
            "  good:",
            "    image: nginx",
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.stack).toEqual({ value: "movable", raw: "true" });
        expect(marker.services.find((service) => service.service === "bad-word")).toEqual({
            service: "bad-word",
            value: "invalid",
            movable: false,
            source: "service",
            raw: "yes",
        });
        expect(marker.services.find((service) => service.service === "bad-empty")).toMatchObject({ value: "invalid", raw: "" });
        expect(marker.services.find((service) => service.service === "bad-number")).toMatchObject({ value: "invalid", raw: "1" });
        expect(
            marker.issues.map((issue) => ({
                code: issue.code,
                scope: issue.scope,
                service: issue.service,
                field: issue.field,
                value: issue.value,
            })),
        ).toEqual([
            { code: "invalid-marker-value", scope: "service", service: "bad-empty", field: "labels.impila.movable", value: "" },
            { code: "invalid-marker-value", scope: "service", service: "bad-number", field: "labels.impila.movable", value: "1" },
            { code: "invalid-marker-value", scope: "service", service: "bad-word", field: "labels.impila.movable", value: "yes" },
        ]);
        const result = evaluateGatewayPlacement({
            compose,
            health: { "bad-word": HEALTH, "bad-empty": HEALTH, "bad-number": HEALTH, good: HEALTH },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons.map((reason) => ({ code: reason.code, service: reason.service }))).toEqual([
            { code: "invalid-marker", service: "bad-empty" },
            { code: "invalid-marker", service: "bad-number" },
            { code: "invalid-marker", service: "bad-word" },
        ]);
        expect(result.services.find((service) => service.service === "bad-word")?.reasons[0].message).toContain("expected true or false");
        expect(result.services.find((service) => service.service === "good")?.eligible).toBe(true);
    });

    it("reports invalid stack-level values and non-mapping extensions", () => {
        const invalidValue = lines("x-impila:", "  movable: maybe", "services:", "  api:", "    image: nginx");
        const valueMarker = parseGatewayPlacementMarker(invalidValue);
        expect(valueMarker.stack).toEqual({ value: "invalid", raw: "maybe" });
        expect(valueMarker.services).toEqual([{ service: "api", value: "invalid", movable: false, source: "stack", raw: "maybe" }]);
        expect(valueMarker.issues).toEqual([
            {
                code: "invalid-marker-value",
                scope: "stack",
                service: null,
                field: "x-impila.movable",
                value: "maybe",
                message: 'Invalid x-impila.movable value "maybe"; expected true or false.',
            },
        ]);
        const valueResult = evaluateGatewayPlacement({ compose: invalidValue, health: { api: HEALTH } });
        expect(valueResult.eligible).toBe(false);
        expect(valueResult.reasons).toHaveLength(1);
        expect(valueResult.reasons[0]).toMatchObject({
            code: "invalid-marker",
            service: null,
            details: { field: "x-impila.movable", value: "maybe" },
        });
        expect(valueResult.services[0].reasons).toHaveLength(1);

        const invalidExtension = lines("x-impila: true", "services:", "  api:", "    image: nginx");
        const extensionMarker = parseGatewayPlacementMarker(invalidExtension);
        expect(extensionMarker.stack).toEqual({ value: "invalid", raw: "true" });
        expect(extensionMarker.issues).toEqual([
            expect.objectContaining({
                code: "invalid-extension",
                scope: "stack",
                service: null,
                field: "x-impila",
                value: "true",
            }),
        ]);
        expect(extensionMarker.issues[0].message).toContain('must be a mapping with a "movable" key');
        expect(evaluateGatewayPlacement({ compose: invalidExtension, health: { api: HEALTH } }).reasons[0].code).toBe("invalid-marker");
    });

    it("keeps blocking on an invalid stack default even when every service has a valid label", () => {
        const compose = lines(
            "x-impila:",
            "  movable: maybe",
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            '      impila.movable: "true"',
            "  worker:",
            "    image: busybox",
            "    labels:",
            "      - impila.movable=true",
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.services.map((service) => ({ service: service.service, value: service.value, source: service.source }))).toEqual([
            { service: "api", value: "movable", source: "service" },
            { service: "worker", value: "movable", source: "service" },
        ]);
        const result = evaluateGatewayPlacement({ compose, health: { api: HEALTH, worker: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toHaveLength(1);
        expect(result.reasons[0]).toMatchObject({
            code: "invalid-marker",
            service: null,
            details: { field: "x-impila.movable", value: "maybe" },
        });
        expect(result.services.every((service) => service.eligible)).toBe(true);
    });

    it("requires every service in a multi-service stack to be effectively marked movable", () => {
        const partial = lines(
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            '      impila.movable: "true"',
            "  worker:",
            "    image: busybox",
        );
        const marker = parseGatewayPlacementMarker(partial);
        expect(marker.services.map((service) => ({ service: service.service, value: service.value, source: service.source }))).toEqual([
            { service: "api", value: "movable", source: "service" },
            { service: "worker", value: "unmarked", source: "none" },
        ]);
        const result = evaluateGatewayPlacement({ compose: partial, health: { api: HEALTH, worker: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual([expect.objectContaining({ code: "not-marked", service: "worker" })]);
        expect(result.services.find((service) => service.service === "api")?.eligible).toBe(true);
        expect(result.services.find((service) => service.service === "worker")?.eligible).toBe(false);

        const allMarked = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "  db:",
            "    image: postgres",
            "    volumes:",
            "      - data:/var/lib/postgresql/data",
        );
        const mixed = evaluateGatewayPlacement({ compose: allMarked, health: { api: HEALTH, db: HEALTH } });
        expect(mixed.eligible).toBe(false);
        expect(mixed.reasons).toEqual([
            expect.objectContaining({
                code: "stateful-volume",
                service: "db",
                details: { kind: "named-volume", source: "data", target: "/var/lib/postgresql/data" },
            }),
        ]);
        expect(mixed.services.find((service) => service.service === "api")?.eligible).toBe(true);
        expect(mixed.services.find((service) => service.service === "db")?.eligible).toBe(false);
    });

    it("fails closed for unparseable YAML, non-mapping services and stacks without services", () => {
        const broken = evaluateGatewayPlacement({ compose: "services: [unterminated", health: {} });
        expect(broken.eligible).toBe(false);
        expect(broken.reasons).toHaveLength(1);
        expect(broken.reasons[0]).toMatchObject({ code: "compose-unparseable", service: null });
        expect(broken.services).toEqual([]);

        const emptyText = evaluateGatewayPlacement({ compose: "   ", health: {} });
        expect(emptyText.reasons[0].code).toBe("compose-unparseable");

        const nonMapping = evaluateGatewayPlacement({ compose: lines("services:", "  - api"), health: {} });
        expect(nonMapping.eligible).toBe(false);
        expect(nonMapping.reasons[0].message).toContain("services must be a mapping");

        const noServices = evaluateGatewayPlacement({ compose: "services: {}", health: {} });
        expect(noServices.eligible).toBe(false);
        expect(noServices.reasons[0]).toMatchObject({ code: "no-services", service: null });

        const missingServices = evaluateGatewayPlacement({ compose: 'version: "3"', health: {} });
        expect(missingServices.reasons[0].code).toBe("no-services");
    });
});

describe("gateway placement volume guards", () => {
    it("blocks named volumes in short and long syntax", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  short:",
            "    image: nginx",
            "    volumes:",
            "      - data:/var/lib/data",
            "  long:",
            "    image: nginx",
            "    volumes:",
            "      - type: volume",
            "        source: cache",
            "        target: /cache",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services.find((service) => service.service === "short")?.volumes).toEqual([
            { service: "short", kind: "named-volume", source: "data", target: "/var/lib/data", stateful: true },
        ]);
        expect(analysis.services.find((service) => service.service === "long")?.volumes).toEqual([
            { service: "long", kind: "named-volume", source: "cache", target: "/cache", stateful: true },
        ]);
    });

    it("blocks bind mounts in short and long syntax, including read-only mounts", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  relative:",
            "    image: nginx",
            "    volumes:",
            "      - ./conf:/etc/nginx/conf.d:ro",
            "  absolute:",
            "    image: nginx",
            "    volumes:",
            "      - /srv/app:/app:rw",
            "  home:",
            "    image: nginx",
            "    volumes:",
            "      - ~/data:/data",
            "  long:",
            "    image: nginx",
            "    volumes:",
            "      - type: bind",
            "        source: /host",
            "        target: /container",
            "        read_only: true",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services.find((service) => service.service === "relative")?.volumes).toEqual([
            { service: "relative", kind: "bind-mount", source: "./conf", target: "/etc/nginx/conf.d", stateful: true },
        ]);
        expect(analysis.services.find((service) => service.service === "absolute")?.volumes[0]).toMatchObject({
            kind: "bind-mount",
            source: "/srv/app",
            target: "/app",
            stateful: true,
        });
        expect(analysis.services.find((service) => service.service === "home")?.volumes[0]).toMatchObject({
            kind: "bind-mount",
            source: "~/data",
        });
        expect(analysis.services.find((service) => service.service === "long")?.volumes).toEqual([
            { service: "long", kind: "bind-mount", source: "/host", target: "/container", stateful: true },
        ]);
        const result = evaluateGatewayPlacement({ compose, health: { relative: HEALTH, absolute: HEALTH, home: HEALTH, long: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons.filter((reason) => reason.code === "stateful-volume")).toHaveLength(4);
        expect(result.reasons.every((reason) => reason.message.includes("only tmpfs mounts are allowed"))).toBe(true);
    });

    it("blocks anonymous volumes, volumes_from and unknown volume types", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  anon-short:",
            "    image: nginx",
            "    volumes:",
            "      - /var/lib/anon",
            "  anon-long:",
            "    image: nginx",
            "    volumes:",
            "      - type: volume",
            "        target: /var/lib/anon",
            "  from:",
            "    image: nginx",
            "    volumes_from:",
            "      - other",
            "  npipe:",
            "    image: nginx",
            "    volumes:",
            "      - type: npipe",
            "        source: x",
            "        target: y",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services.find((service) => service.service === "anon-short")?.volumes).toEqual([
            { service: "anon-short", kind: "anonymous-volume", source: null, target: "/var/lib/anon", stateful: true },
        ]);
        expect(analysis.services.find((service) => service.service === "anon-long")?.volumes).toEqual([
            { service: "anon-long", kind: "anonymous-volume", source: null, target: "/var/lib/anon", stateful: true },
        ]);
        expect(analysis.services.find((service) => service.service === "from")?.volumes).toEqual([
            { service: "from", kind: "volumes-from", source: "other", target: null, stateful: true },
        ]);
        expect(analysis.services.find((service) => service.service === "npipe")?.volumes).toEqual([
            { service: "npipe", kind: "unknown", source: "x", target: "y", stateful: true },
        ]);
        const result = evaluateGatewayPlacement({
            compose,
            health: { "anon-short": HEALTH, "anon-long": HEALTH, from: HEALTH, npipe: HEALTH },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons.map((reason) => ({ service: reason.service, kind: reason.details?.kind }))).toEqual([
            { service: "anon-long", kind: "anonymous-volume" },
            { service: "anon-short", kind: "anonymous-volume" },
            { service: "from", kind: "volumes-from" },
            { service: "npipe", kind: "unknown" },
        ]);
    });

    it("allows tmpfs mounts and ignores unused top-level named volumes", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "volumes:",
            "  unused:",
            "services:",
            "  short:",
            "    image: nginx",
            "    tmpfs:",
            "      - /run",
            "      - /tmp:size=64m",
            "  long:",
            "    image: nginx",
            "    volumes:",
            "      - type: tmpfs",
            "        target: /scratch",
            "  plain:",
            "    image: nginx",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services.find((service) => service.service === "short")?.volumes).toEqual([
            { service: "short", kind: "tmpfs", source: null, target: "/run", stateful: false },
            { service: "short", kind: "tmpfs", source: null, target: "/tmp", stateful: false },
        ]);
        expect(analysis.services.find((service) => service.service === "long")?.volumes).toEqual([
            { service: "long", kind: "tmpfs", source: null, target: "/scratch", stateful: false },
        ]);
        expect(analysis.services.find((service) => service.service === "plain")?.volumes).toEqual([]);
        const result = evaluateGatewayPlacement({ compose, health: { short: HEALTH, long: HEALTH, plain: HEALTH } });
        expect(result.eligible).toBe(true);
        expect(result.reasons).toEqual([]);
    });

    it("still blocks a service that mixes tmpfs with a stateful mount", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    tmpfs:",
            "      - /tmp",
            "    volumes:",
            "      - data:/var/lib/data",
        );
        const result = evaluateGatewayPlacement({ compose, health: { api: HEALTH } });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual([
            expect.objectContaining({
                code: "stateful-volume",
                service: "api",
                details: { kind: "named-volume", source: "data", target: "/var/lib/data" },
            }),
        ]);
    });

    it("treats unresolved volume variables as unknown stateful mounts", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    volumes:",
            "      - ${DATA_DIR}:/data",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services[0].volumes).toEqual([
            { service: "api", kind: "unknown", source: "${DATA_DIR}", target: "/data", stateful: true },
        ]);
        expect(evaluateGatewayPlacement({ compose, health: { api: HEALTH } }).reasons[0].code).toBe("stateful-volume");
    });
});

describe("gateway placement replica and healthy-target guards", () => {
    it("keeps compose deploy.replicas informational and requires live health for every service", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  scaled:",
            "    image: nginx",
            "    deploy:",
            "      replicas: 2",
            "  single:",
            "    image: nginx",
            "    deploy:",
            "      replicas: 1",
            "  defaulted:",
            "    image: nginx",
            "  global:",
            "    image: nginx",
            "    deploy:",
            "      mode: global",
            "      replicas: 3",
        );
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.services.map((service) => [service.service, service.declaredReplicas])).toEqual([
            ["defaulted", null],
            ["global", null],
            ["scaled", 2],
            ["single", 1],
        ]);
        const missing = evaluateGatewayPlacement({ compose });
        expect(missing.eligible).toBe(false);
        expect(missing.reasons.map((reason) => ({ code: reason.code, service: reason.service }))).toEqual([
            { code: "missing-health", service: "defaulted" },
            { code: "missing-health", service: "global" },
            { code: "missing-health", service: "scaled" },
            { code: "missing-health", service: "single" },
        ]);
        const complete = evaluateGatewayPlacement({
            compose,
            health: {
                defaulted: { replicas: 2, alternativeHealthyTargets: 1 },
                global: { replicas: 2, alternativeHealthyTargets: 1 },
                scaled: { replicas: 2, alternativeHealthyTargets: 1 },
                single: { replicas: 2, alternativeHealthyTargets: 1 },
            },
        });
        expect(complete.eligible).toBe(true);
    });

    it("validates live health facts and never falls back to compose deploy.replicas", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    deploy:",
            "      replicas: 1",
        );
        expect(evaluateGatewayPlacement({ compose, health: { api: { replicas: 2, alternativeHealthyTargets: 1 } } }).eligible).toBe(true);
        const single = evaluateGatewayPlacement({ compose, health: { api: { replicas: 1, alternativeHealthyTargets: 1 } } });
        expect(single.eligible).toBe(false);
        expect(single.reasons).toEqual([expect.objectContaining({ code: "sole-replica", service: "api", details: { replicas: 1 } })]);
        expect(single.reasons[0].message).toBe('Service "api" has 1 replica(s); at least 2 replicas are required for placement.');
        const missing = evaluateGatewayPlacement({ compose });
        expect(missing.eligible).toBe(false);
        expect(missing.reasons).toEqual([expect.objectContaining({ code: "missing-health", service: "api" })]);
        expect(missing.reasons[0].message).toContain("replicas and alternativeHealthyTargets are required");
        const invalid: Array<{ health: GatewayPlacementHealth; fields: string[] }> = [
            { health: { replicas: Number.NaN, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: Number.POSITIVE_INFINITY, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: -1, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: 2.5, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { replicas: "2" as unknown as number, alternativeHealthyTargets: 1 }, fields: ["replicas"] },
            { health: { alternativeHealthyTargets: 1 } as GatewayPlacementHealth, fields: ["replicas"] },
            { health: { replicas: 2, alternativeHealthyTargets: Number.NaN }, fields: ["alternativeHealthyTargets"] },
            { health: { replicas: 2, alternativeHealthyTargets: -1 }, fields: ["alternativeHealthyTargets"] },
            { health: { replicas: 2 } as GatewayPlacementHealth, fields: ["alternativeHealthyTargets"] },
        ];
        for (const entry of invalid) {
            const result = evaluateGatewayPlacement({ compose, health: { api: entry.health } });
            expect(result.eligible).toBe(false);
            expect(result.reasons).toEqual([
                expect.objectContaining({
                    code: "invalid-health",
                    service: "api",
                    details: { invalidFields: entry.fields },
                }),
            ]);
        }
    });

    it("requires at least one alternative healthy target and reports its message", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    deploy:",
            "      replicas: 2",
        );
        const missing = evaluateGatewayPlacement({ compose, health: { api: { replicas: 2, alternativeHealthyTargets: 0 } } });
        expect(missing.eligible).toBe(false);
        expect(missing.reasons).toEqual([
            expect.objectContaining({ code: "no-alternative-healthy-target", service: "api", details: { alternativeHealthyTargets: 0 } }),
        ]);
        expect(missing.reasons[0].message).toBe(
            'Service "api" has no alternative healthy target while moving; at least one healthy target must remain available.',
        );
        expect(evaluateGatewayPlacement({ compose, health: { api: { replicas: 2, alternativeHealthyTargets: 1 } } }).eligible).toBe(true);
        expect(evaluateGatewayPlacement({ compose }).reasons.map((reason) => reason.code)).toEqual(["missing-health"]);
    });

    it("reports all blockers for a marked service when volume, replica and health fail together", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    volumes:",
            "      - data:/data",
        );
        const result = evaluateGatewayPlacement({ compose, health: { api: { replicas: 1, alternativeHealthyTargets: 0 } } });
        expect(result.eligible).toBe(false);
        expect(result.reasons.map((reason) => reason.code)).toEqual(["stateful-volume", "sole-replica", "no-alternative-healthy-target"]);
        expect(result.services[0].reasons).toEqual(result.reasons);
    });
});

describe("gateway placement YAML merge and unresolved compose handling", () => {
    it("resolves YAML anchors and merge keys for marker overrides and volume declarations", () => {
        const compose = lines(
            "x-impila:",
            "  movable: true",
            "x-marker: &marker",
            "  labels:",
            '    impila.movable: "false"',
            "x-stateful: &stateful",
            "  labels:",
            '    impila.movable: "true"',
            "  volumes:",
            "    - data:/data",
            "services:",
            "  opted-out:",
            "    <<: *marker",
            "  stateful:",
            "    <<: *stateful",
        );
        const marker = parseGatewayPlacementMarker(compose);
        expect(marker.services).toEqual([
            { service: "opted-out", value: "immovable", movable: false, source: "service", raw: "false" },
            { service: "stateful", value: "movable", movable: true, source: "service", raw: "true" },
        ]);
        const analysis = analyzeGatewayPlacementCompose(compose);
        expect(analysis.unresolved).toEqual([]);
        expect(analysis.services.find((service) => service.service === "stateful")?.volumes).toEqual([
            { service: "stateful", kind: "named-volume", source: "data", target: "/data", stateful: true },
        ]);
        const result = evaluateGatewayPlacement({
            compose,
            health: { "opted-out": HEALTH, stateful: HEALTH },
        });
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual([
            expect.objectContaining({ code: "marker-disabled", service: "opted-out" }),
            expect.objectContaining({
                code: "stateful-volume",
                service: "stateful",
                details: { kind: "named-volume", source: "data", target: "/data" },
            }),
        ]);
    });

    it("fails closed for raw compose with extends/include or malformed merge keys", () => {
        const includeCompose = lines(
            "include:",
            "  - ./base.yaml",
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
        );
        const includeAnalysis = analyzeGatewayPlacementCompose(includeCompose);
        expect(includeAnalysis.parsed).toBe(true);
        expect(includeAnalysis.unresolved).toEqual(["include"]);
        const includeResult = evaluateGatewayPlacement({ compose: includeCompose, health: { api: HEALTH } });
        expect(includeResult.eligible).toBe(false);
        expect(includeResult.reasons).toEqual([
            expect.objectContaining({
                code: "compose-unresolved",
                service: null,
                details: { unresolved: ["include"] },
            }),
        ]);
        expect(includeResult.reasons[0].message).toContain("resolved compose config");
        expect(includeResult.services).toEqual([]);

        const extendsCompose = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    extends:",
            "      file: base.yaml",
            "      service: base",
        );
        const extendsAnalysis = analyzeGatewayPlacementCompose(extendsCompose);
        expect(extendsAnalysis.unresolved).toEqual(["services.api.extends"]);
        const extendsResult = evaluateGatewayPlacement({ compose: extendsCompose, health: { api: HEALTH } });
        expect(extendsResult.eligible).toBe(false);
        expect(extendsResult.reasons[0]).toMatchObject({
            code: "compose-unresolved",
            service: null,
            details: { unresolved: ["services.api.extends"] },
        });
        const unresolvedObject = yaml.parse(extendsCompose, { merge: true }) as Record<string, unknown>;
        expect(evaluateGatewayPlacement({ compose: unresolvedObject, health: { api: HEALTH } }).reasons[0].code).toBe("compose-unresolved");

        const brokenMerge = evaluateGatewayPlacement({
            compose: lines("x-impila:", "  movable: true", "services:", "  api:", "    image: nginx", "    <<: not-a-map"),
            health: { api: HEALTH },
        });
        expect(brokenMerge.eligible).toBe(false);
        expect(brokenMerge.reasons[0].code).toBe("compose-unparseable");
        expect(brokenMerge.reasons[0].message).toContain("Merge sources");
    });
});

describe("gateway placement raw and resolved compose compatibility", () => {
    it("gives the same result for raw YAML and a resolved compose config object without mutating it", () => {
        const raw = lines(
            "x-impila:",
            "  movable: true",
            "services:",
            "  api:",
            "    image: nginx",
            "    labels:",
            '      impila.movable: "true"',
            "    deploy:",
            "      replicas: 2",
            "  worker:",
            "    image: busybox",
            "    labels:",
            "      - impila.movable=false",
            "    tmpfs:",
            "      - /tmp",
        );
        const resolved: Record<string, unknown> = {
            "x-impila": { movable: "true" },
            services: {
                api: {
                    image: "nginx",
                    labels: { "impila.movable": "true" },
                    deploy: { replicas: 2 },
                },
                worker: {
                    image: "busybox",
                    labels: { "impila.movable": "false" },
                    tmpfs: ["/tmp"],
                },
            },
        };
        const snapshot = JSON.stringify(resolved);
        const rawMarker = parseGatewayPlacementMarker(raw);
        const rawAnalysis = analyzeGatewayPlacementCompose(raw);
        const resolvedMarker = parseGatewayPlacementMarker(resolved);
        const resolvedAnalysis = analyzeGatewayPlacementCompose(resolved);
        expect(resolvedMarker).toEqual(rawMarker);
        expect(resolvedAnalysis.services).toEqual(rawAnalysis.services);
        expect(JSON.stringify(resolved)).toBe(snapshot);
        const health = { api: HEALTH, worker: HEALTH };
        expect(evaluateGatewayPlacement({ compose: resolved, health })).toEqual(evaluateGatewayPlacement({ compose: raw, health }));
    });

    it("leaves vanilla Dockge compose files, extensions and labels untouched and valid", () => {
        const compose = lines(
            "x-other:",
            "  keep: me",
            "x-impila:",
            "  movable: true",
            "services:",
            "  app:",
            "    image: nginx:alpine",
            "    restart: unless-stopped",
            "    labels:",
            '      traefik.enable: "true"',
            '      impila.movable: "true"',
            "    ports:",
            '      - "8080:80"',
            "    tmpfs:",
            "      - /tmp",
        );
        const doc = yaml.parseDocument(compose);
        expect(doc.errors).toEqual([]);
        const roundTripped = doc.toString();
        expect(roundTripped).toContain("x-other");
        expect(roundTripped).toContain("x-impila");
        expect(roundTripped).toContain("traefik.enable");
        expect(roundTripped).toContain("impila.movable");
        const parsed = yaml.parse(roundTripped);
        expect(parsed["x-other"]).toEqual({ keep: "me" });
        expect(parsed["x-impila"]).toEqual({ movable: true });
        expect(parsed.services.app.labels).toMatchObject({ "traefik.enable": "true", "impila.movable": "true" });

        const input = yaml.parse(compose) as Record<string, unknown>;
        const snapshot = JSON.stringify(input);
        const analysis = analyzeGatewayPlacementCompose(input);
        expect(analysis.parsed).toBe(true);
        expect(analysis.marker.stack).toEqual({ value: "movable", raw: "true" });
        expect(analysis.services[0].marker).toMatchObject({ service: "app", value: "movable", source: "service" });
        expect(JSON.stringify(input)).toBe(snapshot);
    });
});
