import { describe, expect, it } from "vitest";
import type { GatewayRouteStatus, GatewayTarget } from "../../../common/gateway";
import type { GatewayClusterNode } from "./gateway-publications";
import {
    buildGatewayPublications,
    mergeGatewayCertificates,
    publicationEditorRoute,
    publicationIsPublished,
    publicationsForStack,
} from "./gateway-publications";

function target(address: string, health: GatewayTarget["health"] = "healthy"): GatewayTarget {
    return {
        containerId: "c-" + address,
        containerName: "web",
        network: "app_default",
        ip: address.split(":")[0],
        address,
        port: 3000,
        health,
        requests: 0,
        fails: 0,
    };
}

function route(overrides: Partial<GatewayRouteStatus> = {}): GatewayRouteStatus {
    return {
        id: "route-1",
        enabled: true,
        kind: "stack",
        role: "local",
        stack: "app",
        service: "web",
        targetPort: 3000,
        upstreams: [],
        healthChecks: true,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        healthPath: "/",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "acme",
        tlsCertRef: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        targets: [],
        applied: true,
        error: null,
        participants: [],
        ...overrides,
    };
}

function node(endpoint: string, name: string, routes: GatewayRouteStatus[]): GatewayClusterNode {
    return {
        endpoint,
        name,
        isLocal: endpoint === "",
        online: true,
        error: "",
        overview: {
            settings: {
                enabled: true,
                image: "ghcr.io/kele23/impila-gateway:latest",
                httpPort: 80,
                httpsPort: 443,
                portPool: [],
                acmeDirectory: null,
                acmeTrustedRootPem: null,
                acmeDisableTlsAlpn: false,
                dnsServers: [],
                hstsEnabled: true,
                trustedProxies: [],
                dataUdpPort: null,
                dataWsPort: null,
            },
            gateway: {
                name: "impila-gateway",
                present: true,
                running: true,
                runningContainers: 1,
                image: "ghcr.io/kele23/impila-gateway:latest",
                httpPort: 80,
                httpsPort: 443,
                portPool: [],
                version: "1.0.0",
            },
            routes,
            error: null,
            remoteRoutes: [],
            warnings: [],
            certificates: [],
        },
    };
}

describe("gateway cluster publications", () => {
    it("merges a backend route and its entry route into one flow", () => {
        const backend = route({
            id: "r1",
            role: "backend",
            stack: "dsh",
            service: "deepseek-harness",
            hostnames: ["dsh.home"],
            targets: [target("10.0.0.5:3000")],
        });
        const entry = route({
            id: "r1",
            role: "entry",
            stack: "dsh",
            service: "deepseek-harness",
            hostnames: ["dsh.home"],
            targetPort: 8080,
        });
        const pubs = buildGatewayPublications([node("server", "SERVER", [backend]), node("", "RASPI", [entry])]);
        expect(pubs).toHaveLength(1);
        const pub = pubs[0];
        expect(pub.entryNodes.map((item) => item.nodeName)).toEqual(["RASPI"]);
        expect(pub.backendNodes.map((item) => item.nodeName)).toEqual(["SERVER"]);
        expect(pub.targetCount).toBe(1);
        expect(pub.healthyCount).toBe(1);
        expect(pub.enabled).toBe(true);
        expect(pub.targets[0].target.address).toBe("10.0.0.5:3000");
        expect(publicationIsPublished(pub)).toBe(true);
        expect(publicationEditorRoute(pub)?.route.role).toBe("backend");
    });

    it("reports a backend-only publication as not published", () => {
        const backend = route({
            id: "r1",
            role: "backend",
            stack: "dsh",
            service: "deepseek-harness",
            hostnames: ["dsh.home"],
            targets: [target("10.0.0.5:3000")],
        });
        const pubs = buildGatewayPublications([node("server", "SERVER", [backend])]);
        expect(pubs).toHaveLength(1);
        expect(pubs[0].entryNodes).toEqual([]);
        expect(publicationIsPublished(pubs[0])).toBe(false);
        expect(publicationsForStack(pubs, "dsh")).toHaveLength(1);
        expect(publicationsForStack(pubs, "other")).toEqual([]);
    });

    it("keeps custom upstreams as editable endpoint publications", () => {
        const custom = route({
            id: "custom-1",
            kind: "endpoint",
            stack: "",
            service: "stove",
            hostnames: ["stove.home"],
            upstreams: ["192.168.68.129:80"],
            targets: [target("192.168.68.129:80")],
        });
        const pubs = buildGatewayPublications([node("", "RASPI", [custom])]);
        expect(pubs[0]).toMatchObject({ kind: "endpoint", customUpstreams: ["192.168.68.129:80"], enabled: true });
        expect(publicationEditorRoute(pubs[0])?.nodeName).toBe("RASPI");
        expect(publicationIsPublished(pubs[0])).toBe(true);
    });

    it("merges shared local routes across nodes", () => {
        const a = route({ id: "shared", role: "local", targets: [target("10.0.0.5:3000")] });
        const b = route({ id: "shared", role: "local", targets: [target("10.0.0.6:3000", "unhealthy")] });
        const pubs = buildGatewayPublications([node("", "RASPI", [a]), node("server", "SERVER", [b])]);
        expect(pubs).toHaveLength(1);
        expect(pubs[0].entryNodes.map((item) => item.nodeName).sort()).toEqual(["RASPI", "SERVER"]);
        expect(pubs[0].targetCount).toBe(2);
        expect(pubs[0].healthyCount).toBe(1);
    });
});

describe("gateway cluster certificates", () => {
    it("merges a certificate shared by two nodes and joins its holders", () => {
        const local = node("", "RASPI", []);
        const remote = node("server", "SERVER", []);
        if (!local.overview || !remote.overview) {
            throw new Error("test fixtures must include overviews");
        }
        const certificate = {
            hostnames: ["app.example.com"],
            issuer: "Test CA",
            notBefore: "2026-01-01T00:00:00.000Z",
            notAfter: "2026-04-01T00:00:00.000Z",
            source: "acme" as const,
            holders: ["node-a"],
            shared: false,
        };
        local.overview.certificates = [certificate];
        remote.overview.certificates = [{ ...certificate, holders: ["node-b"], shared: false }];

        const merged = mergeGatewayCertificates([local, remote]);

        expect(merged).toHaveLength(1);
        expect(merged[0].holders).toEqual(["node-a", "node-b"]);
        expect(merged[0].shared).toBe(true);
    });

    it("keeps certificates with different hostnames or expiry separate", () => {
        const local = node("", "RASPI", []);
        if (!local.overview) {
            throw new Error("test fixtures must include overviews");
        }
        const certificate = {
            hostnames: ["app.example.com"],
            issuer: "Test CA",
            notBefore: "2026-01-01T00:00:00.000Z",
            notAfter: "2026-04-01T00:00:00.000Z",
            source: "acme" as const,
            holders: ["node-a"],
            shared: false,
        };
        local.overview.certificates = [
            certificate,
            { ...certificate, hostnames: ["other.example.com"] },
            { ...certificate, notAfter: "2026-05-01T00:00:00.000Z" },
        ];

        expect(mergeGatewayCertificates([local])).toHaveLength(3);
    });
});
