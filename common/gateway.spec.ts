import { describe, expect, it } from "vitest";
import {
    defaultGatewayImage,
    defaultGatewaySettings,
    defaultGatewayTlsMode,
    formatGatewayUpstreamAddress,
    GATEWAY_CONFIG_SCHEMA_VERSION,
    GATEWAY_CUSTOM_IMAGE_REPO,
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_MODULE_MIN_VERSION,
    GATEWAY_UPSTREAM_IMAGE,
    gatewayAnnouncementsAgree,
    gatewayCompatibilityError,
    gatewayCredentialSigningString,
    gatewayIngressCompatible,
    gatewayUpstreamKey,
    isGatewayAlgorithm,
    isGatewayPort,
    isGatewayTlsMode,
    isImpilaGatewayImage,
    normalizeGatewayHealthPath,
    normalizeGatewayHostname,
    normalizeGatewayHostnames,
    normalizeGatewayTrustedProxy,
    normalizeGatewayUpstreams,
    parseGatewayUpstream,
    parseGatewayAnnouncementSnapshot,
    parseGatewayRouteAnnouncement,
} from "./gateway";

describe("gateway shared helpers", () => {
    it("defaults hostname routes to acme and port routes to none", () => {
        expect(defaultGatewayTlsMode("hostname")).toBe("acme");
        expect(defaultGatewayTlsMode("port")).toBe("none");
    });
    it("normalizes and validates hostnames", () => {
        expect(normalizeGatewayHostname(" App.Example.COM. ")).toBe("app.example.com");
        expect(normalizeGatewayHostname("localhost")).toBe("localhost");
        expect(normalizeGatewayHostname("127.0.0.1")).toBeNull();
        expect(normalizeGatewayHostname("https://app.example.com")).toBeNull();
        expect(normalizeGatewayHostname("app.example.com:8080")).toBeNull();
        expect(normalizeGatewayHostname("*.example.com")).toBeNull();
        expect(normalizeGatewayHostname("app_example.com")).toBeNull();
        expect(normalizeGatewayHostname("")).toBeNull();
        expect(normalizeGatewayHostname(123)).toBeNull();
        expect(normalizeGatewayHostnames(["A.example.com", "a.example.com", "bad host", 42])).toEqual({
            hostnames: ["a.example.com"],
            invalid: ["bad host", "42"],
        });
        expect(normalizeGatewayHostnames("nope")).toEqual({ hostnames: [], invalid: [] });
    });

    it("normalizes health paths", () => {
        expect(normalizeGatewayHealthPath(undefined)).toBe("/");
        expect(normalizeGatewayHealthPath("  ")).toBe("/");
        expect(normalizeGatewayHealthPath(" /healthz ")).toBe("/healthz");
        expect(normalizeGatewayHealthPath("healthz")).toBeNull();
        expect(normalizeGatewayHealthPath("/a b")).toBeNull();
        expect(normalizeGatewayHealthPath("/" + "a".repeat(600))).toBeNull();
    });

    it("checks ports, algorithms, tls modes and upstream formatting", () => {
        expect(isGatewayPort(80)).toBe(true);
        expect(isGatewayPort(65535)).toBe(true);
        expect(isGatewayPort(0)).toBe(false);
        expect(isGatewayPort(70000)).toBe(false);
        expect(isGatewayPort(80.5)).toBe(false);
        expect(isGatewayPort("80")).toBe(false);
        expect(isGatewayAlgorithm("least_conn")).toBe(true);
        expect(isGatewayAlgorithm("round_robin")).toBe(true);
        expect(isGatewayAlgorithm("ip_hash")).toBe(false);
        expect(isGatewayTlsMode("acme")).toBe(true);
        expect(isGatewayTlsMode("static")).toBe(true);
        expect(isGatewayTlsMode("invalid")).toBe(false);
        expect(formatGatewayUpstreamAddress("10.0.0.5", 3000)).toBe("10.0.0.5:3000");
        expect(formatGatewayUpstreamAddress("fd00::5", 3000)).toBe("[fd00::5]:3000");
        expect(formatGatewayUpstreamAddress("[fd00::5]", 3000)).toBe("[fd00::5]:3000");
        expect(gatewayUpstreamKey("http://10.0.0.5:3000/")).toBe("10.0.0.5:3000");
        expect(gatewayUpstreamKey("https://[fd00::5]:3000")).toBe("[fd00::5]:3000");
    });

    it("parses and normalizes explicit endpoint upstreams", () => {
        expect(parseGatewayUpstream("192.168.68.121:6324")).toEqual({
            host: "192.168.68.121",
            port: 6324,
            address: "192.168.68.121:6324",
        });
        expect(parseGatewayUpstream(" App.Home.:8080 ")).toEqual({ host: "app.home", port: 8080, address: "app.home:8080" });
        expect(parseGatewayUpstream("[fd00::5]:3000")).toEqual({ host: "fd00::5", port: 3000, address: "[fd00::5]:3000" });
        for (const invalid of [
            "http://10.0.0.5:3000",
            "10.0.0.5",
            "10.0.0.5:0",
            "10.0.0.5:65536",
            "256.1.1.1:80",
            "fd00::5:3000",
            "bad host:80",
            "user@host:80",
            "host:80/path",
            42,
        ]) {
            expect(parseGatewayUpstream(invalid)).toBeNull();
        }
        expect(normalizeGatewayUpstreams(["10.0.0.5:3000", "10.0.0.5:3000", "bad", "[fd00::5]:443", "APP.home:8080"])).toEqual({
            upstreams: ["10.0.0.5:3000", "[fd00::5]:443", "app.home:8080"],
            invalid: ["bad"],
        });
        expect(normalizeGatewayUpstreams("nope")).toEqual({ upstreams: [], invalid: [] });
    });

    it("recognizes the custom Impila gateway image", () => {
        expect(GATEWAY_DEFAULT_IMAGE).toBe(defaultGatewayImage());
        expect(defaultGatewayImage("")).toBe(GATEWAY_CUSTOM_IMAGE_REPO + ":latest");
        expect(defaultGatewayImage("1.6.0")).toBe(GATEWAY_CUSTOM_IMAGE_REPO + ":1.6.0");
        expect(defaultGatewayImage("v1.6.0")).toBe(GATEWAY_CUSTOM_IMAGE_REPO + ":1.6.0");
        expect(defaultGatewayImage("1.6.0-nightly-20260101000000")).toBe(GATEWAY_CUSTOM_IMAGE_REPO + ":latest");
        expect(defaultGatewayImage("1.6.0-beta.1")).toBe(GATEWAY_CUSTOM_IMAGE_REPO + ":latest");
        expect(GATEWAY_UPSTREAM_IMAGE).toBe("caddy:2.11.9-alpine");
        expect(isImpilaGatewayImage(GATEWAY_DEFAULT_IMAGE)).toBe(true);
        expect(isImpilaGatewayImage(" ghcr.io/kele23/impila-gateway:v1.2.3 ")).toBe(true);
        expect(isImpilaGatewayImage("ghcr.io/kele23/impila-gateway")).toBe(true);
        expect(isImpilaGatewayImage(GATEWAY_CUSTOM_IMAGE_REPO + "@sha256:" + "a".repeat(64))).toBe(true);
        expect(isImpilaGatewayImage("caddy:2.11.9-alpine")).toBe(false);
        expect(isImpilaGatewayImage("ghcr.io/kele23/impila-gateway-extra:latest")).toBe(false);
        expect(isImpilaGatewayImage("ghcr.io/kele23/impila-gateway:")).toBe(false);
        expect(isImpilaGatewayImage("ghcr.io/kele23/impila-gateway:latest@sha256:" + "a".repeat(64))).toBe(false);
        expect(isImpilaGatewayImage("ghcr.io/kele23/impila-gateway@sha256:bad")).toBe(false);
        expect(isImpilaGatewayImage(null)).toBe(false);
    });

    it("defaults to the custom image with unallocated data ports", () => {
        expect(defaultGatewaySettings()).toMatchObject({
            image: GATEWAY_DEFAULT_IMAGE,
            imageMode: "default",
            hstsEnabled: true,
            trustedProxies: [],
            dataUdpPort: null,
            dataWsPort: null,
        });
    });

    it("checks the gateway module config schema and version handshake", () => {
        expect(gatewayCompatibilityError({ schemaVersion: GATEWAY_CONFIG_SCHEMA_VERSION, version: GATEWAY_MODULE_MIN_VERSION })).toBeNull();
        expect(gatewayCompatibilityError({ version: "0.1.0" })).toBeNull();
        expect(gatewayCompatibilityError({ schemaVersion: 1, version: "1" })).toBeNull();
        expect(gatewayCompatibilityError({ schemaVersion: 2, version: "0.1.0" })).toMatch(
            /schema version 2 is not compatible.*requires schema version 1/,
        );
        expect(gatewayCompatibilityError({ schemaVersionError: '"2"', version: "0.1.0" })).toMatch(
            /schema version "2" is not compatible.*requires schema version 1/,
        );
        expect(gatewayCompatibilityError({ schemaVersion: 1, version: "0.0.9" })).toMatch(
            /version 0\.0\.9 is older than the minimum supported version 0\.1\.0/,
        );
        expect(gatewayCompatibilityError({ schemaVersion: 2, version: "0.1.0" }, { image: GATEWAY_CUSTOM_IMAGE_REPO + ":9.9.9" })).toMatch(
            /ghcr\.io\/kele23\/impila-gateway:9\.9\.9/,
        );
    });

    it("normalizes trusted proxy addresses and CIDR ranges", () => {
        expect(normalizeGatewayTrustedProxy(" 10.0.0.0/8 ")).toBe("10.0.0.0/8");
        expect(normalizeGatewayTrustedProxy("192.168.68.10")).toBe("192.168.68.10");
        expect(normalizeGatewayTrustedProxy("FD00::1/64")).toBe("fd00::1/64");
        expect(normalizeGatewayTrustedProxy("::1")).toBe("::1");
        expect(normalizeGatewayTrustedProxy("10.0.0.0/08")).toBe("10.0.0.0/8");
        expect(normalizeGatewayTrustedProxy("proxy.home")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.0/33")).toBeNull();
        expect(normalizeGatewayTrustedProxy("fd00::1/129")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.0/")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.0/8/9")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.256")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.01")).toBeNull();
        expect(normalizeGatewayTrustedProxy("10.0.0.0/8 bad")).toBeNull();
        expect(normalizeGatewayTrustedProxy("")).toBeNull();
        expect(normalizeGatewayTrustedProxy(42)).toBeNull();
    });

    it("builds the canonical gateway credential signing string", () => {
        expect(
            gatewayCredentialSigningString({
                nodeId: "node-a",
                gatewayEdPublicKey: "ed-key",
                gatewayXPublicKey: "x-key",
                notBefore: "2026-12-29T19:55:00.000Z",
                expiresAt: "2027-01-28T20:00:00.000Z",
            }),
        ).toBe("impila-gateway-credential-v1|node-a|ed-key|x-key|2026-12-29T19:55:00.000Z|2027-01-28T20:00:00.000Z");
    });

    it("validates route announcements and snapshots", () => {
        const announcement = {
            id: "route-1",
            kind: "stack" as const,
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname" as const,
            hostnames: ["App.Example.com"],
            listenPort: null,
            tlsMode: "none" as const,
            tlsCertRef: null,
            algorithm: "least_conn" as const,
            healthChecks: true,
            healthPath: "/health",
            healthIntervalMs: 5000,
            healthTimeoutMs: 2000,
            enabled: true,
            healthyTargets: 3,
        };
        expect(parseGatewayRouteAnnouncement(announcement)).toEqual({
            ...announcement,
            role: "local",
            hostnames: ["app.example.com"],
        });
        expect(parseGatewayRouteAnnouncement({ ...announcement, kind: "endpoint" })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, hostnames: [] })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, hostnames: ["bad host"] })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, listenPort: 8000 })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, healthTimeoutMs: 9000 })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, healthyTargets: -1 })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, healthyTargets: 1.5 })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, enabled: "yes" })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, healthPath: "health" })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, tlsCertRef: "" })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, tlsCertRef: "  " })).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, tlsCertRef: "cert-ref" })).toMatchObject({
            tlsCertRef: "cert-ref",
        });
        const portAnnouncement = parseGatewayRouteAnnouncement({
            ...announcement,
            ingressMode: "port",
            hostnames: [],
            listenPort: 8000,
        });
        expect(portAnnouncement).toMatchObject({ ingressMode: "port", hostnames: [], listenPort: 8000 });
        expect(
            parseGatewayRouteAnnouncement({ ...announcement, ingressMode: "port", hostnames: ["app.example.com"], listenPort: 8000 }),
        ).toBeNull();
        expect(parseGatewayRouteAnnouncement({ ...announcement, ingressMode: "port", hostnames: [], listenPort: null })).toBeNull();

        expect(parseGatewayAnnouncementSnapshot({ routes: [announcement], endpoint: "node-b" })).toEqual({
            routes: [{ ...announcement, role: "local", hostnames: ["app.example.com"] }],
            endpoint: "node-b",
        });
        expect(parseGatewayRouteAnnouncement({ ...announcement, role: "backend" })).toMatchObject({ role: "backend" });
        expect(parseGatewayRouteAnnouncement({ ...announcement, role: "entry" })).toMatchObject({ role: "entry" });
        expect(parseGatewayRouteAnnouncement({ ...announcement, role: "invalid" })).toBeNull();
        expect(
            parseGatewayRouteAnnouncement({ ...announcement, role: "backend", ingressMode: "port", hostnames: [], listenPort: 8000 }),
        ).toBeNull();
        expect(parseGatewayAnnouncementSnapshot({ routes: [] })).toEqual({ routes: [] });
        expect(parseGatewayAnnouncementSnapshot({ routes: [announcement, announcement] })).toBeNull();
        expect(parseGatewayAnnouncementSnapshot({ routes: [announcement], endpoint: "x".repeat(81) })).toBeNull();
        expect(parseGatewayAnnouncementSnapshot({ routes: "nope" })).toBeNull();
        expect(
            parseGatewayAnnouncementSnapshot({
                routes: Array.from({ length: 257 }, (_, index) => ({ ...announcement, id: "route-" + index })),
            }),
        ).toBeNull();
    });

    it("compares gateway ingress and announcement agreement", () => {
        const ingress = { ingressMode: "hostname" as const, hostnames: ["a.example.com", "b.example.com"], listenPort: null };
        expect(
            gatewayIngressCompatible(ingress, { ingressMode: "hostname", hostnames: ["B.example.com", "a.example.com"], listenPort: null }),
        ).toBe(true);
        expect(gatewayIngressCompatible(ingress, { ingressMode: "hostname", hostnames: ["a.example.com"], listenPort: null })).toBe(false);
        expect(gatewayIngressCompatible(ingress, { ingressMode: "port", hostnames: [], listenPort: 8000 })).toBe(false);
        expect(
            gatewayIngressCompatible(
                { ingressMode: "port", hostnames: [], listenPort: 8000 },
                { ingressMode: "port", hostnames: [], listenPort: 8000 },
            ),
        ).toBe(false);
        const base = {
            id: "route-1",
            kind: "stack" as const,
            role: "local" as const,
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname" as const,
            hostnames: ["a.example.com"],
            listenPort: null,
            tlsMode: "none" as const,
            tlsCertRef: null,
            algorithm: "least_conn" as const,
            healthChecks: true,
            healthPath: "/",
            healthIntervalMs: 5000,
            healthTimeoutMs: 2000,
            enabled: true,
            healthyTargets: 1,
        };
        expect(gatewayAnnouncementsAgree(base, { ...base, healthyTargets: 9, service: "api", targetPort: 4000 })).toBe(true);
        expect(gatewayAnnouncementsAgree(base, { ...base, hostnames: ["b.example.com"] })).toBe(false);
        expect(gatewayAnnouncementsAgree(base, { ...base, algorithm: "round_robin" })).toBe(false);
        expect(gatewayAnnouncementsAgree(base, { ...base, healthPath: "/health" })).toBe(false);
        const port = { ...base, ingressMode: "port" as const, hostnames: [], listenPort: 8000 };
        expect(gatewayAnnouncementsAgree(port, { ...port, healthyTargets: 2 })).toBe(true);
        expect(gatewayAnnouncementsAgree(port, { ...port, listenPort: 8001 })).toBe(false);
    });
});
