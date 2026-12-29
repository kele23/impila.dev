import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    type GatewayRoute,
} from "../../common/gateway";
import { renderGatewayConfig, renderGatewayConfigJson, type GatewayConfigRoute } from "./gateway-config";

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
    const handler = server.routes[routeIndex]?.handle[0];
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
        expect(minimal.apps.tls?.automation.policies[0].issuers).toEqual([{ module: "acme", ca: "https://ca.internal/acme" }]);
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
        expect(() => renderGatewayConfig({ ...base, routes: [item({ tlsMode: "static" })] })).toThrow(/not supported/);
        expect(() =>
            renderGatewayConfig({
                httpPort: 8080,
                httpsPort: 8443,
                routes: [item({ tlsMode: "acme" })],
            }),
        ).toThrow(/ports 80 and 443/);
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

    it.skipIf(!caddySupportsSchema)("is accepted by Caddy 2.11+", () => {
        validateWithCaddy(
            renderGatewayConfig({
                httpPort: 80,
                httpsPort: 443,
                routes: [
                    item({ hostnames: ["app.example.com"], tlsMode: "acme", algorithm: "round_robin" }),
                    item({ id: "plain", hostnames: ["plain.example.com"], tlsMode: "none" }),
                    item({ id: "port", ingressMode: "port", hostnames: [], listenPort: 8080, tlsMode: "external" }, []),
                ],
            }),
        );
        validateWithCaddy(renderGatewayConfig({ httpPort: 80, httpsPort: 443, routes: [] }));
    });
});
