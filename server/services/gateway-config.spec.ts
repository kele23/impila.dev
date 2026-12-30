import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
    GATEWAY_DATA_DEFAULT_LIMITS,
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    GATEWAY_HSTS_HEADER,
    GATEWAY_HSTS_VALUE,
    type GatewayPeerDescriptor,
    type GatewayRoute,
} from "../../common/gateway";
import { generateNodeKeys, issueGatewayCredential } from "../peer/crypto";
import {
    renderGatewayConfig,
    renderGatewayConfigJson,
    type GatewayConfigEntry,
    type GatewayConfigImpila,
    type GatewayConfigRoute,
} from "./gateway-config";
import { PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA, PEER_CAPABILITY_GATEWAY_DATA_WS } from "./peers";

const tempDirs: string[] = [];

afterAll(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function route(overrides: Partial<GatewayRoute> = {}): GatewayRoute {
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
        healthPath: GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalMs: GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
        healthTimeoutMs: GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
        algorithm: GATEWAY_DEFAULT_ALGORITHM,
        tlsMode: "none",
        tlsCertRef: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function item(overrides: Partial<GatewayRoute> = {}, upstreams = ["10.0.0.5:3000"]): GatewayConfigRoute {
    return { route: route(overrides), upstreams };
}

function findHandler(config: ReturnType<typeof renderGatewayConfig>, serverName: string, routeIndex = 0) {
    const server = config.apps.http.servers[serverName];
    if (!server) {
        throw new Error(`missing server ${serverName}`);
    }
    const handlers = server.routes[routeIndex]?.handle ?? [];
    const handler = handlers.find((entry) => entry.handler !== "headers") ?? handlers[0];
    if (!handler) {
        throw new Error(`missing route ${routeIndex} in ${serverName}`);
    }
    return handler;
}

function caddyVersion(binary: string): [number, number, number] | null {
    try {
        const output = execFileSync(binary, ["version"], { encoding: "utf8" });
        const match = output.match(/v?(\d+)\.(\d+)\.(\d+)/);
        if (!match) {
            return null;
        }
        return [Number(match[1]), Number(match[2]), Number(match[3])];
    } catch {
        return null;
    }
}

const caddyBinary = process.env.CADDY_BIN || "caddy";
const version = caddyVersion(caddyBinary);
const caddySupportsSchema = version !== null && (version[0] > 2 || (version[0] === 2 && version[1] >= 11));

function validateWithCaddy(config: ReturnType<typeof renderGatewayConfig>) {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-gateway-config-"));
    tempDirs.push(dir);
    const file = path.join(dir, "caddy.json");
    writeFileSync(file, JSON.stringify(config), "utf8");
    execFileSync(caddyBinary, ["validate", "--config", file], { stdio: "pipe" });
}

function signedCredential(nodeId: string, identityEdPrivateKey: string) {
    const gatewayKeys = generateNodeKeys();
    const now = Date.now();
    return issueGatewayCredential({
        nodeId,
        gatewayEdPublicKey: gatewayKeys.edPublicKey,
        gatewayXPublicKey: gatewayKeys.xPublicKey,
        identityEdPrivateKey,
        notBefore: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
    });
}

function entryHarness() {
    const localIdentity = generateNodeKeys();
    const gatewayKeys = generateNodeKeys();
    const localCredential = issueGatewayCredential({
        nodeId: "node-local",
        gatewayEdPublicKey: gatewayKeys.edPublicKey,
        gatewayXPublicKey: gatewayKeys.xPublicKey,
        identityEdPrivateKey: localIdentity.edPrivateKey,
        notBefore: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const peerIdentity = generateNodeKeys();
    const peerCredential = signedCredential("node-peer", peerIdentity.edPrivateKey);
    const peerDescriptor: GatewayPeerDescriptor = { credential: peerCredential, udpPort: 8443, wsPort: 8444 };
    const impila: GatewayConfigImpila = {
        nodeId: "node-local",
        credential: localCredential,
        edPrivateKey: gatewayKeys.edPrivateKey,
        xPrivateKey: gatewayKeys.xPrivateKey,
        dataUdpPort: 8443,
        dataWsPort: 8444,
        peers: [
            {
                nodeId: "node-peer",
                url: "http://192.168.68.121:5001",
                edPublicKey: peerIdentity.edPublicKey,
                capabilities: [PEER_CAPABILITY_GATEWAY_DATA, PEER_CAPABILITY_GATEWAY_DATA_WS],
                descriptor: peerDescriptor,
            },
        ],
    };
    return { localCredential, peerIdentity, peerCredential, peerDescriptor, impila, gatewayKeys };
}

describe("renderGatewayConfig", () => {
    it("renders plain hostname ingress on the HTTP listener", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["App.Example.com"] }, ["10.0.0.6:3000", "10.0.0.5:3000"])],
        });
        expect(Object.keys(config.apps.http.servers)).toEqual(["http-80"]);
        const server = config.apps.http.servers["http-80"];
        expect(server.listen).toEqual([":80"]);
        expect(server.automatic_https).toEqual({ disable: true });
        expect(server.routes[0].match).toEqual([{ host: ["app.example.com"] }]);
        const handler = findHandler(config, "http-80");
        expect(handler).toMatchObject({
            handler: "reverse_proxy",
            upstreams: [{ dial: "10.0.0.5:3000" }, { dial: "10.0.0.6:3000" }],
            load_balancing: { selection_policy: { policy: "least_conn" } },
            health_checks: {
                active: {
                    uri: "/",
                    interval: 5_000_000_000,
                    timeout: 2_000_000_000,
                    fails: 2,
                    passes: 2,
                    follow_redirects: true,
                    headers: { Host: ["app.example.com"] },
                },
                passive: {
                    fail_duration: 30_000_000_000,
                    max_fails: 2,
                    unhealthy_status: [502, 503, 504],
                },
            },
        });
        expect(config.apps.tls).toBeUndefined();
    });

    it("supports multiple hostnames and round robin", () => {
        const config = renderGatewayConfig({
            httpPort: 8080,
            httpsPort: 8443,
            routes: [
                item(
                    {
                        ingressMode: "hostname",
                        hostnames: ["b.example.com", "a.example.com"],
                        algorithm: "round_robin",
                        healthPath: "/healthz",
                        healthIntervalMs: 3000,
                        healthTimeoutMs: 750,
                        tlsMode: "external",
                    },
                    ["10.0.0.8:3000", "10.0.0.8:3000"],
                ),
            ],
        });
        const server = config.apps.http.servers["http-8080"];
        expect(server.listen).toEqual([":8080"]);
        expect(server.routes[0].match).toEqual([{ host: ["a.example.com", "b.example.com"] }]);
        expect(findHandler(config, "http-8080")).toMatchObject({
            upstreams: [{ dial: "10.0.0.8:3000" }],
            load_balancing: { selection_policy: { policy: "round_robin" } },
            health_checks: { active: { uri: "/healthz", interval: 3_000_000_000, timeout: 750_000_000 } },
        });
    });

    it("renders ACME HTTPS routes with an HTTP redirect and automation policy", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                item({ hostnames: ["app.example.com"], tlsMode: "acme" }),
                item({ id: "route-2", hostnames: ["plain.example.com"], tlsMode: "none" }),
            ],
        });
        expect(Object.keys(config.apps.http.servers)).toEqual(["http-80", "https-443"]);
        const httpServer = config.apps.http.servers["http-80"];
        expect(httpServer.routes.map((r) => r.handle[0].handler)).toEqual(["reverse_proxy", "static_response"]);
        expect(httpServer.routes[1]).toMatchObject({
            match: [{ host: ["app.example.com"] }],
            handle: [
                {
                    handler: "static_response",
                    status_code: 308,
                    headers: { Location: ["https://{http.request.host}{http.request.uri}"] },
                },
            ],
        });
        const httpsServer = config.apps.http.servers["https-443"];
        expect(httpsServer.listen).toEqual([":443"]);
        // Automatic HTTPS stays enabled on the TLS listener so Caddy manages
        // certificates and serves ACME HTTP-01 challenges.
        expect(httpsServer.tls_connection_policies).toBeUndefined();
        expect(httpsServer.automatic_https).toBeUndefined();
        expect(httpsServer.routes).toHaveLength(1);
        expect(findHandler(config, "https-443")).toMatchObject({ handler: "reverse_proxy" });
        expect(config.apps.tls).toEqual({
            automation: { policies: [{ subjects: ["app.example.com"], issuers: [{ module: "acme" }] }] },
        });
    });

    it("emits HSTS on HTTPS hostname routes only and can disable it", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                item({ id: "acme-1", hostnames: ["acme.example.com"], tlsMode: "acme" }),
                item({ id: "static-1", hostnames: ["static.example.com"], tlsMode: "static" }),
                item({ id: "plain-1", hostnames: ["plain.example.com"], tlsMode: "none" }),
                item({ id: "port-1", ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "none" }),
            ],
        });
        expect(config.apps.http.servers["https-443"].routes).toHaveLength(2);
        for (const entry of config.apps.http.servers["https-443"].routes) {
            expect(entry.handle).toHaveLength(2);
            expect(entry.handle[0]).toEqual({
                handler: "headers",
                response: { set: { [GATEWAY_HSTS_HEADER]: [GATEWAY_HSTS_VALUE] } },
            });
            expect(entry.handle[1]).toMatchObject({ handler: "reverse_proxy" });
        }
        for (const serverName of ["http-80", "port-8080"]) {
            for (const entry of config.apps.http.servers[serverName].routes) {
                expect(entry.handle.some((handler) => handler.handler === "headers")).toBe(false);
            }
        }

        const disabled = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            hstsEnabled: false,
            routes: [item({ hostnames: ["app.example.com"], tlsMode: "acme" })],
        });
        expect(disabled.apps.http.servers["https-443"].routes[0].handle).toHaveLength(1);
        expect(disabled.apps.http.servers["https-443"].routes[0].handle[0]).toMatchObject({ handler: "reverse_proxy" });
    });

    it("emits impila_inflight handlers only when in-flight tracking is enabled", () => {
        const routes = [
            item({ id: "shared-local", hostnames: ["app.example.com"], tlsMode: "acme" }),
            item({ id: "port-route", ingressMode: "port", hostnames: [], listenPort: 8080 }),
            {
                route: route({ id: "backend-route", role: "backend", tlsMode: "none" }),
                upstreams: ["10.0.0.6:3000"],
                entry: { localWeight: 0, peers: [{ nodeId: "node-b", weight: 1 }] },
            },
        ];
        const impila = entryHarness().impila;
        const config = renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes, impila, trackInFlight: true });
        const https = config.apps.http.servers["https-443"].routes[0];
        expect(https.handle.map((handler) => handler.handler)).toEqual(["headers", "impila_inflight", "reverse_proxy"]);
        expect(https.handle[1]).toEqual({ handler: "impila_inflight", route_id: "shared-local" });
        expect(config.apps.http.servers["port-8080"].routes[0].handle[0]).toEqual({
            handler: "impila_inflight",
            route_id: "port-route",
        });
        expect(config.apps.http.servers["internal-backend-route"].routes[0].handle[0]).toEqual({
            handler: "impila_inflight",
            route_id: "backend-route",
        });

        const without = renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes, impila });
        expect(without.apps.http.servers["https-443"].routes[0].handle.map((handler) => handler.handler)).toEqual([
            "headers",
            "reverse_proxy",
        ]);
        expect(without.apps.http.servers["port-8080"].routes[0].handle[0]).toMatchObject({ handler: "reverse_proxy" });
        expect(without.apps.http.servers["internal-backend-route"].routes[0].handle[0]).toMatchObject({
            handler: "reverse_proxy",
        });
    });

    it("emits trusted_proxies only when configured and validates entries", () => {
        const without = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                item({ hostnames: ["app.example.com"], tlsMode: "acme" }),
                item({ id: "port-1", ingressMode: "port", hostnames: [], listenPort: 8080 }),
            ],
        });
        for (const server of Object.values(without.apps.http.servers)) {
            expect(server).not.toHaveProperty("trusted_proxies");
        }

        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            trustedProxies: ["10.0.0.0/8", "10.0.0.0/8", "192.168.1.5", "FD00::/8"],
            routes: [
                item({ hostnames: ["app.example.com"], tlsMode: "acme" }),
                item({ id: "port-1", ingressMode: "port", hostnames: [], listenPort: 8080 }),
            ],
        });
        expect(Object.keys(config.apps.http.servers)).toEqual(["http-80", "https-443", "port-8080"]);
        for (const server of Object.values(config.apps.http.servers)) {
            expect(server.trusted_proxies).toEqual({ source: "static", ranges: ["10.0.0.0/8", "192.168.1.5", "fd00::/8"] });
        }
        expect(() => renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [], trustedProxies: ["proxy.home"] })).toThrow(
            /Invalid gateway trusted proxy/,
        );
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [],
                trustedProxies: Array.from({ length: 33 }, (_v, i) => "10.0.0." + (i + 1)),
            }),
        ).toThrow(/Too many gateway trusted proxies/);
    });

    it("renders a custom ACME issuer and can disable route health checks", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["app.example.com"], tlsMode: "acme", healthChecks: false })],
            acme: {
                directory: "https://ca.home:9000/acme/acme/directory",
                trustedRootFile: "/etc/caddy/acme-root.pem",
                disableTlsAlpn: true,
            },
        });
        expect(config.apps.tls).toEqual({
            automation: {
                policies: [
                    {
                        subjects: ["app.example.com"],
                        issuers: [
                            {
                                module: "acme",
                                ca: "https://ca.home:9000/acme/acme/directory",
                                trusted_roots_pem_files: ["/etc/caddy/acme-root.pem"],
                                challenges: { "tls-alpn": { disabled: true } },
                            },
                        ],
                    },
                ],
            },
        });
        expect(findHandler(config, "https-443")).not.toHaveProperty("health_checks");

        const minimal = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["app.example.com"], tlsMode: "acme" })],
            acme: { directory: "https://ca.internal/acme", trustedRootFile: null, disableTlsAlpn: false },
        });
        expect(minimal.apps.tls?.automation?.policies[0].issuers).toEqual([{ module: "acme", ca: "https://ca.internal/acme" }]);
        expect(findHandler(minimal, "https-443")).toHaveProperty("health_checks");
    });

    it("renders one HTTP server per dedicated port route", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                item({ ingressMode: "port", hostnames: [], listenPort: 8081, tlsMode: "none" }, ["10.0.0.9:3000"]),
                item({ id: "route-2", ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "none" }),
            ],
        });
        expect(Object.keys(config.apps.http.servers)).toEqual(["port-8080", "port-8081"]);
        expect(config.apps.http.servers["port-8080"].routes[0].match).toBeUndefined();
        expect(findHandler(config, "port-8080")).toMatchObject({ handler: "reverse_proxy" });
    });

    it("ignores disabled routes and keeps an empty server map", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ enabled: false, hostnames: ["ignored.example.com"] })],
        });
        expect(config.apps.http.servers).toEqual({});
        expect(config.apps.tls).toBeUndefined();
    });

    it("rejects unsupported, duplicate and colliding ingress", () => {
        const base = { httpPort: 80, httpsPort: 443 };
        expect(() =>
            renderGatewayConfig({
                ...base,
                routes: [item({ hostnames: ["a.example.com"] }), item({ id: "route-2", hostnames: ["A.example.com"] })],
            }),
        ).toThrow(/Duplicate gateway hostname/);
        expect(() => renderGatewayConfig({ ...base, routes: [item({ hostnames: [] })] })).toThrow(/no hostname/);
        expect(() =>
            renderGatewayConfig({
                ...base,
                routes: [
                    item({ ingressMode: "port", hostnames: [], listenPort: 8080 }),
                    item({ id: "r2", ingressMode: "port", hostnames: [], listenPort: 8080 }),
                ],
            }),
        ).toThrow(/Duplicate gateway listen port/);
        expect(() => renderGatewayConfig({ ...base, routes: [item({ ingressMode: "port", hostnames: [], listenPort: 80 })] })).toThrow(
            /collides with the shared listener/,
        );
        expect(() => renderGatewayConfig({ ...base, routes: [item({ ingressMode: "port", hostnames: [], listenPort: null })] })).toThrow(
            /no listen port/,
        );
        expect(() => renderGatewayConfig({ ...base, routes: [item({ tlsMode: "static" })] })).not.toThrow();
        expect(() =>
            renderGatewayConfig({ ...base, routes: [item({ ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "static" })] }),
        ).toThrow(/not supported for port routes/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 8080,
                httpsPort: 8443,
                routes: [item({ tlsMode: "acme" })],
            }),
        ).toThrow(/port 80 \(HTTP-01\) or port 443 with TLS-ALPN/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 8080,
                httpsPort: 443,
                routes: [item({ tlsMode: "acme" })],
                acme: { directory: "https://ca.internal/acme", trustedRootFile: null, disableTlsAlpn: true },
            }),
        ).toThrow(/port 80 \(HTTP-01\) or port 443 with TLS-ALPN/);
    });

    it("advertises only the ACME challenges whose listener port is bound", () => {
        const tlsAlpnOnly = renderGatewayConfig({
            httpPort: 8080,
            httpsPort: 443,
            routes: [item({ tlsMode: "acme" })],
            acme: { directory: "https://ca.internal/acme", trustedRootFile: null, disableTlsAlpn: false },
        });
        expect(tlsAlpnOnly.apps.tls?.automation?.policies[0].issuers).toEqual([
            {
                module: "acme",
                ca: "https://ca.internal/acme",
                challenges: { http: { disabled: true } },
            },
        ]);
        expect(tlsAlpnOnly.apps.http.servers["https-443"]).toBeDefined();

        const httpOnly = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 8443,
            routes: [item({ tlsMode: "acme" })],
        });
        expect(httpOnly.apps.tls?.automation?.policies[0].issuers).toEqual([
            { module: "acme", challenges: { "tls-alpn": { disabled: true } } },
        ]);
        expect(httpOnly.apps.http.servers["https-8443"]).toBeDefined();
    });

    it("is deterministic regardless of route input order", () => {
        const routes = [
            item({ id: "z", hostnames: ["z.example.com"] }, ["10.0.0.2:3000", "10.0.0.1:3000"]),
            item({ id: "a", hostnames: ["a.example.com"] }),
            item({ id: "p", ingressMode: "port", hostnames: [], listenPort: 8090 }),
        ];
        const first = renderGatewayConfigJson({ httpPort: 80, httpsPort: 443, routes });
        const second = renderGatewayConfigJson({ httpPort: 80, httpsPort: 443, routes: routes.toReversed() });
        expect(first).toBe(second);
    });

    it("keeps backend routes out of public listeners and TLS automation", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ role: "backend", hostnames: ["dsh.example.com"], tlsMode: "acme" })],
        });
        expect(config.apps.http.servers).toEqual({});
        expect(config.apps.tls).toBeUndefined();
    });

    it.skipIf(!caddySupportsSchema)("is accepted by Caddy 2.11+", () => {
        validateWithCaddy(
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                trustedProxies: ["10.0.0.0/8", "fd00::/8"],
                routes: [
                    item({ hostnames: ["app.example.com"], tlsMode: "acme", algorithm: "round_robin" }),
                    item({ id: "plain", hostnames: ["plain.example.com"], tlsMode: "none" }),
                    item({ id: "port", ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "external" }, []),
                ],
            }),
        );
        validateWithCaddy(
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                hstsEnabled: false,
                routes: [item({ hostnames: ["app.example.com"], tlsMode: "acme" })],
            }),
        );
        validateWithCaddy(
            renderGatewayConfig({
                httpPort: 8080,
                httpsPort: 443,
                routes: [item({ hostnames: ["app.example.com"], tlsMode: "acme" })],
                acme: { directory: "https://ca.internal/acme", trustedRootFile: null, disableTlsAlpn: false },
            }),
        );
        validateWithCaddy(renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [] }));
        validateWithCaddy(
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [item({ role: "backend", hostnames: ["dsh.example.com"], tlsMode: "acme" })],
            }),
        );
    });

    it("renders entry routes through the impila_peer transport with weighted upstreams", () => {
        const h = entryHarness();
        const entry: GatewayConfigEntry = {
            localWeight: 2,
            peers: [
                { nodeId: "node-peer", weight: 3 },
                { nodeId: "node-zero", weight: 0 },
            ],
        };
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [{ ...item({ id: "entry-1", hostnames: ["shared.example.com"] }, ["10.0.0.5:3000"]), entry }],
            impila: h.impila,
        });
        const handler = findHandler(config, "http-80");
        expect(handler).toMatchObject({
            handler: "reverse_proxy",
            upstreams: [{ dial: "impila/local:0" }, { dial: "impila/node-peer:0" }],
            transport: { protocol: "impila_peer", route: "entry-1" },
            load_balancing: { selection_policy: { policy: "weighted_round_robin", weights: [2, 3] } },
            health_checks: {
                active: {
                    uri: "/",
                    interval: 5_000_000_000,
                    timeout: 2_000_000_000,
                    fails: 2,
                    passes: 2,
                    follow_redirects: true,
                    headers: { Host: ["shared.example.com"] },
                },
                passive: {
                    fail_duration: 30_000_000_000,
                    max_fails: 2,
                    unhealthy_status: [502, 503, 504],
                },
            },
        });
        expect(config.apps.http.servers["internal-entry-1"]).toEqual({
            listen: ["127.0.0.1:21000"],
            automatic_https: { disable: true },
            routes: [
                {
                    handle: [
                        {
                            handler: "reverse_proxy",
                            upstreams: [{ dial: "10.0.0.5:3000" }],
                            load_balancing: { selection_policy: { policy: "least_conn" } },
                            health_checks: {
                                active: {
                                    uri: "/",
                                    interval: 5_000_000_000,
                                    timeout: 2_000_000_000,
                                    fails: 2,
                                    passes: 2,
                                    follow_redirects: true,
                                    headers: { Host: ["shared.example.com"] },
                                },
                                passive: {
                                    fail_duration: 30_000_000_000,
                                    max_fails: 2,
                                    unhealthy_status: [502, 503, 504],
                                },
                            },
                        },
                    ],
                    terminal: true,
                },
            ],
        });
        expect(config.apps.impila).toEqual({
            schema_version: 1,
            node_id: "node-local",
            credential: h.localCredential,
            keys: { ed_private_key: h.gatewayKeys.edPrivateKey, x_private_key: h.gatewayKeys.xPrivateKey },
            data: { udp_listen: ":8443", ws_listen: ":8444" },
            peers: [
                {
                    node_id: "node-peer",
                    identity_ed_public_key: h.peerIdentity.edPublicKey,
                    credential: h.peerCredential,
                    udp_host: "192.168.68.121",
                    udp_port: 8443,
                    ws_url: "ws://192.168.68.121:8444/peer-data",
                },
            ],
            routes: [{ id: "entry-1", listen: "127.0.0.1:21000", peers: ["node-peer", "node-zero"] }],
            limits: { ...GATEWAY_DATA_DEFAULT_LIMITS },
        });
    });

    it("omits the impila app and internal servers when no entry route exists", () => {
        const h = entryHarness();
        const withoutContext = renderGatewayConfigJson({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["app.example.com"] })],
        });
        const withContext = renderGatewayConfigJson({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["app.example.com"] })],
            impila: h.impila,
        });
        expect(withContext).toBe(withoutContext);
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ id: "disabled-entry", hostnames: ["off.example.com"] }, ["10.0.0.5:3000"])],
            impila: h.impila,
        });
        expect(config.apps.impila).toBeUndefined();
    });

    it("filters gateway peers by capability and valid credential, and builds wss URLs", () => {
        const h = entryHarness();
        const httpsPeer = generateNodeKeys();
        const httpsCredential = signedCredential("node-https", httpsPeer.edPrivateKey);
        const invalidPeer = generateNodeKeys();
        const impila: GatewayConfigImpila = {
            ...h.impila,
            peers: [
                ...h.impila.peers,
                {
                    nodeId: "node-https",
                    url: "https://node.example:5001/base",
                    edPublicKey: httpsPeer.edPublicKey,
                    capabilities: [PEER_CAPABILITY_GATEWAY_DATA],
                    descriptor: { credential: httpsCredential, udpPort: 9443, wsPort: 9444 },
                },
                {
                    nodeId: "node-other-cap",
                    url: "http://other.example:5001",
                    edPublicKey: httpsPeer.edPublicKey,
                    capabilities: [PEER_CAPABILITY_GATEWAY],
                    descriptor: { credential: httpsCredential, udpPort: 9443, wsPort: 9444 },
                },
                {
                    nodeId: "node-bad-credential",
                    url: "http://bad.example:5001",
                    edPublicKey: invalidPeer.edPublicKey,
                    capabilities: [PEER_CAPABILITY_GATEWAY_DATA],
                    descriptor: { credential: httpsCredential, udpPort: 9443, wsPort: 9444 },
                },
                {
                    nodeId: "node-missing-descriptor",
                    url: "http://missing.example:5001",
                    edPublicKey: invalidPeer.edPublicKey,
                    capabilities: [PEER_CAPABILITY_GATEWAY_DATA],
                    descriptor: null,
                },
                {
                    nodeId: "node-no-url",
                    url: null,
                    edPublicKey: httpsPeer.edPublicKey,
                    capabilities: [PEER_CAPABILITY_GATEWAY_DATA],
                    descriptor: { credential: httpsCredential, udpPort: 9443, wsPort: 9444 },
                },
            ],
        };
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                {
                    ...item({ id: "entry-1", hostnames: ["shared.example.com"] }, ["10.0.0.5:3000"]),
                    entry: { localWeight: 1, peers: [{ nodeId: "node-peer", weight: 1 }] },
                },
            ],
            impila,
        });
        expect(config.apps.impila?.peers.map((peer) => peer.node_id)).toEqual(["node-https", "node-peer"]);
        expect(config.apps.impila?.peers[0]).toMatchObject({
            udp_host: "node.example",
            udp_port: 9443,
            ws_url: "wss://node.example:9444/peer-data",
        });
    });

    it("renders a static 503 when every entry weight is zero and validates entry input", () => {
        const h = entryHarness();
        const entry = { localWeight: 0, peers: [{ nodeId: "node-peer", weight: 0 }] };
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [{ ...item({ id: "entry-1", hostnames: ["shared.example.com"] }), entry }],
            impila: h.impila,
        });
        expect(findHandler(config, "http-80")).toEqual({ handler: "static_response", status_code: 503 });
        expect(config.apps.http.servers["internal-entry-1"]).toBeDefined();
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [{ ...item({ id: "entry-1", hostnames: ["shared.example.com"] }), entry }],
            }),
        ).toThrow(/require the Impila gateway data plane configuration/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [
                    {
                        ...item({ id: "entry-1", hostnames: ["shared.example.com"] }),
                        entry: { localWeight: -1, peers: [] },
                    },
                ],
                impila: h.impila,
            }),
        ).toThrow(/non-negative integer/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [
                    {
                        ...item({ id: "entry-1", hostnames: ["shared.example.com"] }),
                        entry: {
                            localWeight: 1,
                            peers: [
                                { nodeId: "p", weight: 1 },
                                { nodeId: "p", weight: 2 },
                            ],
                        },
                    },
                ],
                impila: h.impila,
            }),
        ).toThrow(/Duplicate gateway entry peer/);
    });

    it("assigns internal ports in sorted entry route id order", () => {
        const h = entryHarness();
        const entry: GatewayConfigEntry = { localWeight: 1, peers: [] };
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                { ...item({ id: "entry-b", hostnames: ["b.example.com"] }), entry },
                { ...item({ id: "entry-a", hostnames: ["a.example.com"] }), entry },
            ],
            impila: h.impila,
        });
        expect(config.apps.http.servers["internal-entry-a"]?.listen).toEqual(["127.0.0.1:21000"]);
        expect(config.apps.http.servers["internal-entry-b"]?.listen).toEqual(["127.0.0.1:21001"]);
        expect(config.apps.impila?.routes).toEqual([
            { id: "entry-a", listen: "127.0.0.1:21000", peers: [] },
            { id: "entry-b", listen: "127.0.0.1:21001", peers: [] },
        ]);
        expect(findHandler(config, "http-80")).toMatchObject({ transport: { protocol: "impila_peer", route: "entry-a" } });
        // local weight 0 omits the local upstream
        const remoteOnly = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                {
                    ...item({ id: "entry-c", hostnames: ["c.example.com"] }),
                    entry: { localWeight: 0, peers: [{ nodeId: "node-peer", weight: 5 }] },
                },
            ],
            impila: h.impila,
        });
        expect(findHandler(remoteOnly, "http-80")).toMatchObject({
            upstreams: [{ dial: "impila/node-peer:0" }],
            load_balancing: { selection_policy: { policy: "weighted_round_robin", weights: [5] } },
        });
    });

    it("renders a static 503 for local routes with no upstreams", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ hostnames: ["empty.example.com"] }, [])],
        });
        expect(findHandler(config, "http-80")).toEqual({ handler: "static_response", status_code: 503 });
        expect(config.apps.impila).toBeUndefined();
    });
});

describe("renderGatewayConfig certificate store and static TLS", () => {
    const storage = {
        apiUrl: "http://host.docker.internal:5001/api/internal/gateway/certstore",
        token: "token-123",
    };

    it("emits the impila_certstore global storage and disables the rw_test self check", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [],
            storage,
        });
        expect(config.storage).toEqual({
            module: "impila_certstore",
            api_url: storage.apiUrl,
            token: "token-123",
            cache_dir: "/data/certmagic",
            request_timeout_ms: 10000,
            lock_ttl_ms: 60000,
        });
        expect(config.apps.tls).toEqual({ disable_storage_check: true, disable_storage_clean: true });

        const without = renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [] });
        expect(without.storage).toBeUndefined();
        expect(without.apps.tls).toBeUndefined();

        const custom = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [],
            storage: { ...storage, cacheDir: "/cache", requestTimeoutMs: 1234, lockTtlMs: 4321 },
        });
        expect(custom.storage).toMatchObject({ cache_dir: "/cache", request_timeout_ms: 1234, lock_ttl_ms: 4321 });
        expect(() => renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [], storage: { apiUrl: "", token: "x" } })).toThrow(
            /API URL and token/,
        );
        expect(() => renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [], storage: { apiUrl: "http://x", token: "" } })).toThrow(
            /API URL and token/,
        );
    });

    it("renders static certificate load_files next to ACME automation", () => {
        const config = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [
                item({ id: "static-1", hostnames: ["static.example.com"], tlsMode: "static", tlsCertRef: "static-1" }),
                item({ id: "acme-1", hostnames: ["acme.example.com"], tlsMode: "acme" }),
            ],
            storage,
        });
        expect(config.apps.tls?.certificates?.load_files).toEqual([
            { certificate: "/etc/caddy/static/static-1.crt", key: "/etc/caddy/static/static-1.key" },
        ]);
        expect(config.apps.tls?.automation?.policies[0].subjects).toEqual(["acme.example.com"]);
        expect(config.apps.tls?.disable_storage_check).toBe(true);
        expect(config.apps.tls?.disable_storage_clean).toBe(true);
        expect(config.apps.http.servers["https-443"].routes.map((entry) => entry.match?.[0]?.host?.[0]).sort()).toEqual([
            "acme.example.com",
            "static.example.com",
        ]);
        const redirect = config.apps.http.servers["http-80"].routes.find((entry) => entry.handle[0].handler === "static_response");
        expect(redirect?.handle[0]).toMatchObject({
            status_code: 308,
            headers: { Location: ["https://{http.request.host}{http.request.uri}"] },
        });

        const onlyStatic = renderGatewayConfig({
            httpPort: 80,
            httpsPort: 443,
            routes: [item({ id: "static-2", hostnames: ["only.example.com"], tlsMode: "static" })],
        });
        expect(onlyStatic.apps.tls?.automation).toBeUndefined();
        expect(onlyStatic.apps.tls?.certificates?.load_files).toEqual([
            { certificate: "/etc/caddy/static/static-2.crt", key: "/etc/caddy/static/static-2.key" },
        ]);
    });

    it("rejects invalid static certificate references and file ids", () => {
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [item({ id: "static-1", tlsMode: "static", tlsCertRef: "other" })],
            }),
        ).toThrow(/must match the route id/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [item({ id: "bad/id", tlsMode: "static" })],
            }),
        ).toThrow(/valid static certificate file name/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [
                    item({ id: "static-1", tlsMode: "static" }),
                    item({ id: "static-2", tlsMode: "static", hostnames: ["b.example.com"], tlsCertRef: "x" }),
                ],
            }),
        ).toThrow(/must match the route id/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [item({ ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "static" })],
            }),
        ).toThrow(/not supported for port routes/);
    });
});
