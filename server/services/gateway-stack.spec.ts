import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
    GATEWAY_ACME_ROOT_FILE,
    GATEWAY_COMPOSE_SERVICE,
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_DEFAULT_PORT_POOL_SIZE,
    GATEWAY_KIND,
    GATEWAY_STACK_NAME,
    defaultGatewaySettings,
} from "../../common/gateway";
import type { CommandResult } from "./commands";
import {
    allocateGatewayPorts,
    GATEWAY_VALIDATION_LABEL,
    GatewayStack,
    parseGatewayDataPlaneStatus,
    parseGatewayInflightStatus,
    renderGatewayCompose,
    renderGatewayComposeDocument,
    type GatewayCommandRunner,
} from "./gateway-stack";
import { readManagedStackMarker } from "./managed-stack";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, ...overrides };
}

function makeDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-gateway-stack-"));
    tempDirs.push(dir);
    return dir;
}

function settingsWith(overrides: Partial<ReturnType<typeof defaultGatewaySettings>> = {}) {
    return { ...defaultGatewaySettings(), httpPort: 80, httpsPort: 443, portPool: [8080, 8081], ...overrides };
}

describe("allocateGatewayPorts", () => {
    it("prefers 80 and 443 and allocates a pool in the configured range", () => {
        const ports = allocateGatewayPorts({ occupied: new Set() });
        expect(ports.httpPort).toBe(80);
        expect(ports.httpsPort).toBe(443);
        expect(ports.portPool).toHaveLength(GATEWAY_DEFAULT_PORT_POOL_SIZE);
        expect(ports.portPool[0]).toBe(8000);
    });

    it("avoids occupied ports and falls back from 80/443", () => {
        const ports = allocateGatewayPorts({ occupied: new Set([80, 443, 8000]) });
        expect(ports.httpPort).toBe(8001);
        expect(ports.httpsPort).toBe(8002);
        expect(ports.portPool.slice(0, 3)).toEqual([8003, 8004, 8005]);
    });

    it("keeps assigned ports, includes required route ports and fills the pool", () => {
        const ports = allocateGatewayPorts({
            occupied: new Set([9000]),
            httpPort: 8080,
            httpsPort: 8443,
            portPool: [8080, 8100],
            requiredPoolPorts: [8101],
            poolSize: 4,
            rangeMin: 8100,
            rangeMax: 8200,
        });
        expect(ports.httpPort).toBe(8080);
        expect(ports.httpsPort).toBe(8443);
        expect(ports.portPool).toEqual([8100, 8101, 8102, 8103]);
    });

    it("rejects occupied assigned or required ports and exhausted ranges", () => {
        expect(() => allocateGatewayPorts({ occupied: new Set([80]), httpPort: 80 })).toThrow(/already in use/);
        expect(() =>
            allocateGatewayPorts({ occupied: new Set([9000]), httpPort: 8080, httpsPort: 8443, requiredPoolPorts: [9000], poolSize: 1 }),
        ).toThrow(/already in use/);
        expect(() => allocateGatewayPorts({ occupied: new Set([9000]), poolSize: 1, rangeMin: 9000, rangeMax: 9000 })).toThrow(
            /No free host port/,
        );
    });

    it("allocates data plane ports after the pool and keeps stored ones", () => {
        const fresh = allocateGatewayPorts({ occupied: new Set(), portPool: [8000, 8001], poolSize: 2 });
        expect(fresh.dataUdpPort).toBe(8002);
        expect(fresh.dataWsPort).toBe(8003);
        const kept = allocateGatewayPorts({
            occupied: new Set([9000]),
            httpPort: 80,
            httpsPort: 443,
            portPool: [8000, 8001],
            poolSize: 2,
            dataUdpPort: 7000,
            dataWsPort: 7001,
        });
        expect(kept.dataUdpPort).toBe(7000);
        expect(kept.dataWsPort).toBe(7001);
        // A partially stored pair still avoids the stored port when allocating the other.
        const partial = allocateGatewayPorts({
            occupied: new Set(),
            httpPort: 80,
            httpsPort: 443,
            portPool: [8000, 8001],
            poolSize: 2,
            dataWsPort: 8002,
        });
        expect(partial.dataWsPort).toBe(8002);
        expect(partial.dataUdpPort).toBe(8003);
        expect(() =>
            allocateGatewayPorts({ occupied: new Set(), portPool: [8000], poolSize: 1, dataUdpPort: 8000, dataWsPort: 8001 }),
        ).toThrow(/data UDP port 8000 is already in use/);
        expect(() =>
            allocateGatewayPorts({ occupied: new Set(), portPool: [8000], poolSize: 1, dataUdpPort: 8001, dataWsPort: 8001 }),
        ).toThrow(/data WebSocket port 8001 is already in use/);
    });
});

describe("renderGatewayCompose", () => {
    it("renders the managed gateway service with ports, mounts and labels", () => {
        const doc = yaml.parse(
            renderGatewayCompose({ image: "caddy:2.11.9-alpine", version: "1.2.3", httpPort: 80, httpsPort: 443, portPool: [8080, 8081] }),
        ) as Record<string, any>;
        expect(doc.name).toBe(GATEWAY_STACK_NAME);
        const service = doc.services[GATEWAY_COMPOSE_SERVICE];
        expect(service.image).toBe("caddy:2.11.9-alpine");
        expect(service.ports).toEqual(["80:80", "443:443", "8080:8080", "8081:8081"]);
        expect(service.command).toEqual(["caddy", "run", "--config", "/etc/caddy/caddy.json"]);
        expect(service.labels).toEqual({
            "impila.managed": "true",
            "impila.kind": GATEWAY_KIND,
            "impila.version": "1.2.3",
        });
        expect(service.volumes).toEqual([
            { type: "bind", source: "./caddy", target: "/etc/caddy", read_only: true },
            { type: "bind", source: "./data", target: "/data" },
            { type: "bind", source: "./config", target: "/config" },
        ]);
        expect(renderGatewayComposeDocument({ image: "x", version: "1", httpPort: 80, httpsPort: 443, portPool: [80] })).toBeTruthy();
    });

    it("adds DNS resolvers when configured", () => {
        const doc = yaml.parse(
            renderGatewayCompose({
                image: "caddy:2.11.9-alpine",
                version: "1.2.3",
                httpPort: 80,
                httpsPort: 443,
                portPool: [8080],
                dnsServers: ["192.168.68.127", "fd00::53"],
            }),
        ) as Record<string, any>;
        expect(doc.services[GATEWAY_COMPOSE_SERVICE].dns).toEqual(["192.168.68.127", "fd00::53"]);
    });

    it("publishes the data plane ports with their protocols", () => {
        const doc = yaml.parse(
            renderGatewayCompose({
                image: "ghcr.io/kele23/impila-gateway:latest",
                version: "1.2.3",
                httpPort: 80,
                httpsPort: 443,
                portPool: [8080],
                dataUdpPort: 8081,
                dataWsPort: 8082,
            }),
        ) as Record<string, any>;
        expect(doc.services[GATEWAY_COMPOSE_SERVICE].ports).toEqual(["80:80", "443:443", "8080:8080", "8081:8081/udp", "8082:8082/tcp"]);
    });

    it("adds host-gateway extra_hosts when requested", () => {
        const doc = yaml.parse(
            renderGatewayCompose({
                image: "ghcr.io/kele23/impila-gateway:latest",
                version: "1.2.3",
                httpPort: 80,
                httpsPort: 443,
                portPool: [8080],
                extraHosts: ["host.docker.internal:host-gateway"],
            }),
        ) as Record<string, any>;
        expect(doc.services[GATEWAY_COMPOSE_SERVICE].extra_hosts).toEqual(["host.docker.internal:host-gateway"]);
        const plain = yaml.parse(
            renderGatewayCompose({ image: "caddy:2.11.9-alpine", version: "1.0.0", httpPort: 80, httpsPort: 443, portPool: [8080] }),
        ) as Record<string, any>;
        expect(plain.services[GATEWAY_COMPOSE_SERVICE].extra_hosts).toBeUndefined();
    });
});

describe("parseGatewayDataPlaneStatus", () => {
    it("maps snake_case status JSON to the shared contract", () => {
        const status = parseGatewayDataPlaneStatus({
            schema_version: 1,
            version: "0.1.0",
            node_id: "node-a",
            ready: true,
            peers: [{ node_id: "node-b", mode: "quic", state: "connected", active_streams: 2, last_error: null }],
            routes: [{ id: "route-1", active_streams: 4 }],
            active_streams: 6,
        });
        expect(status).toEqual({
            schemaVersion: 1,
            nodeId: "node-a",
            version: "0.1.0",
            ready: true,
            peers: [{ nodeId: "node-b", mode: "quic", state: "connected", activeStreams: 2, lastError: null }],
            routes: [{ id: "route-1", activeStreams: 4 }],
            activeStreams: 6,
        });
        expect(parseGatewayDataPlaneStatus({ node_id: "node-a", version: "1", ready: false, active_streams: 0 })).toEqual({
            schemaVersion: 1,
            nodeId: "node-a",
            version: "1",
            ready: false,
            peers: [],
            routes: [],
            activeStreams: 0,
        });
    });

    it("returns null for malformed payloads", () => {
        expect(parseGatewayDataPlaneStatus(null)).toBeNull();
        expect(parseGatewayDataPlaneStatus("nope")).toBeNull();
        expect(parseGatewayDataPlaneStatus({ node_id: "a", version: "1", ready: true, active_streams: "x" })).toBeNull();
        expect(
            parseGatewayDataPlaneStatus({
                node_id: "a",
                version: "1",
                ready: true,
                active_streams: 0,
                peers: [{ node_id: 1 }],
            }),
        ).toBeNull();
        expect(
            parseGatewayDataPlaneStatus({
                node_id: "a",
                version: "1",
                ready: true,
                active_streams: 0,
                routes: [{ id: "r", active_streams: "bad" }],
            }),
        ).toBeNull();
    });

    it("keeps a reported schema mismatch for the compatibility check", () => {
        expect(
            parseGatewayDataPlaneStatus({ schema_version: 2, node_id: "a", version: "0.2.0", ready: true, active_streams: 0 }),
        ).toMatchObject({ schemaVersion: 2, nodeId: "a", version: "0.2.0" });
        expect(
            parseGatewayDataPlaneStatus({ schema_version: "2", node_id: "a", version: "0.2.0", ready: true, active_streams: 0 }),
        ).toEqual({
            schemaVersionError: '"2"',
            nodeId: "a",
            version: "0.2.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        });
        expect(
            parseGatewayDataPlaneStatus({ schema_version: 1.5, node_id: "a", version: "0.2.0", ready: true, active_streams: 0 }),
        ).toMatchObject({ schemaVersionError: "1.5" });
    });
});

describe("parseGatewayInflightStatus", () => {
    it("maps active request counters per route and rejects malformed payloads", () => {
        expect(
            parseGatewayInflightStatus({
                routes: [
                    { id: "b", active: 2 },
                    { id: "a", active: 1 },
                ],
                active: 3,
            }),
        ).toEqual(
            new Map([
                ["b", 2],
                ["a", 1],
            ]),
        );
        expect(parseGatewayInflightStatus({ routes: [], active: 0 })).toEqual(new Map());
        const malformed: unknown[] = [
            null,
            [],
            {},
            { routes: [], active: -1 },
            { routes: [], active: "0" },
            { routes: [{ id: "a", active: 1 }], active: 2 },
            {
                routes: [
                    { id: "a", active: 1 },
                    { id: "a", active: 0 },
                ],
                active: 1,
            },
            { routes: [{ id: "", active: 1 }], active: 1 },
            { routes: [{ id: "a", active: 1.5 }], active: 1 },
            { routes: [{ id: "a", active: -1 }], active: 0 },
        ];
        for (const payload of malformed) {
            expect(parseGatewayInflightStatus(payload)).toBeNull();
        }
    });
});

describe("GatewayStack", () => {
    it("writes the stack marker, compose and config idempotently", () => {
        const stacksDir = makeDir();
        const stack = new GatewayStack(stacksDir);
        expect(stack.hasStack()).toBe(false);
        const settings = settingsWith();
        expect(stack.writeCompose(settings, "2.0.0")).toBe(true);
        expect(stack.writeCompose(settings, "2.0.0")).toBe(false);
        expect(stack.hasStack()).toBe(true);
        expect(readManagedStackMarker(stack.stackDir)).toMatchObject({ managed: true, kind: "gateway", version: "2.0.0" });
        expect(stack.readCompose()).toContain(GATEWAY_DEFAULT_IMAGE);
        expect(stack.readConfig()).toBeNull();
        expect(stack.writeConfig("{}\n")).toBe(true);
        expect(stack.writeConfig("{}\n")).toBe(false);
        expect(stack.readConfig()).toBe("{}\n");
        expect(readFileSync(path.join(stack.stackDir, "caddy", "caddy.json"), "utf8")).toBe("{}\n");
        const root = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
        expect(stack.writeAcmeRoot(root)).toBe(true);
        expect(stack.writeAcmeRoot(root)).toBe(false);
        expect(readFileSync(path.join(stack.stackDir, "caddy", GATEWAY_ACME_ROOT_FILE), "utf8")).toBe(root);
        expect(stack.writeAcmeRoot(null)).toBe(true);
        expect(stack.writeAcmeRoot(null)).toBe(false);
    });

    it("runs compose, validates, reloads and inspects the container", async () => {
        const stacksDir = makeDir();
        const calls: Array<{ file: string; args: string[]; cwd?: string }> = [];
        const runner: GatewayCommandRunner = async (file, args, options) => {
            calls.push({ file, args, cwd: options?.cwd });
            if (args[0] === "ps") {
                return result({
                    stdout:
                        JSON.stringify({ ID: "old", State: "exited", Image: "caddy:old" }) +
                        "\n" +
                        JSON.stringify({ ID: "gw", State: "running", Image: "caddy:2.11.9-alpine" }) +
                        "\n",
                });
            }
            if (args[0] === "inspect") {
                return result({ stdout: JSON.stringify({ bridge: {}, app_default: {} }) });
            }
            if (args.some((arg) => arg.includes("reverse_proxy/upstreams"))) {
                return result({ stdout: JSON.stringify([{ address: "10.0.0.5:3000", num_requests: 4, fails: 1 }]) });
            }
            if (args.some((arg) => arg.includes("/impila/status"))) {
                return result({
                    stdout: JSON.stringify({
                        schema_version: 1,
                        version: "0.1.0",
                        node_id: "node-a",
                        ready: true,
                        peers: [],
                        routes: [],
                        active_streams: 0,
                    }),
                });
            }
            if (args.some((arg) => arg.includes("/impila/inflight"))) {
                return result({ stdout: JSON.stringify({ routes: [{ id: "route-1", active: 2 }], active: 2 }) });
            }
            return result();
        };
        const stack = new GatewayStack(stacksDir, runner);
        const settings = settingsWith();
        stack.writeCompose(settings, "2.0.0");
        stack.writeConfig("{}\n");
        await stack.composeUp();
        const container = await stack.getContainer();
        expect(container).toEqual({ id: "gw", state: "running", running: true, image: "caddy:2.11.9-alpine" });
        expect(await stack.getContainerNetworks("gw")).toEqual(["app_default", "bridge"]);
        expect(await stack.validateConfig(true, settings.image)).toEqual({ ok: true, kind: "ok", output: "" });
        expect(await stack.validateConfig(false, settings.image)).toEqual({ ok: true, kind: "ok", output: "" });
        await stack.reload();
        expect(await stack.queryUpstreams()).toEqual(new Map([["10.0.0.5:3000", { requests: 4, fails: 1 }]]));
        expect(await stack.queryDataPlaneStatus()).toEqual({
            schemaVersion: 1,
            nodeId: "node-a",
            version: "0.1.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        });
        expect(await stack.queryInflight()).toEqual(new Map([["route-1", 2]]));
        expect(calls.some((call) => call.args.some((arg) => arg.includes("/impila/inflight")))).toBe(true);
        expect(calls.map((call) => call.args[0])).toContain("ps");
        expect(calls.some((call) => call.args[0] === "compose" && call.args.includes("up"))).toBe(true);
        expect(calls.some((call) => call.args[0] === "compose" && call.args.includes("reload"))).toBe(true);
        const createCall = calls.find((call) => call.args[0] === "create");
        expect(createCall?.args).toContain("--label");
        expect(createCall?.args).toContain(`${GATEWAY_VALIDATION_LABEL}=true`);
        const validationName = createCall?.args[createCall.args.indexOf("--name") + 1];
        expect(validationName).toBeTruthy();
        expect(calls.some((call) => call.args[0] === "start" && call.args.includes(validationName as string))).toBe(true);
        expect(
            calls.some((call) => call.args[0] === "rm" && call.args.includes("-f") && call.args.includes(validationName as string)),
        ).toBe(true);
        expect(calls.some((call) => call.args[0] === "run")).toBe(false);
        expect(calls.some((call) => call.args.some((arg) => arg.includes("/impila/status")))).toBe(true);
    });

    it("pulls a missing image before validating and classifies pull failures separately", async () => {
        const stacksDir = makeDir();
        const calls: string[][] = [];
        const runner: GatewayCommandRunner = async (_file, args) => {
            calls.push(args);
            if (args[0] === "image") {
                return result({ code: 1, stderr: "No such image" });
            }
            if (args[0] === "pull") {
                return result({ code: 1, stderr: "manifest unknown" });
            }
            return result();
        };
        const stack = new GatewayStack(stacksDir, runner);
        stack.writeConfig("{}\n");
        expect(await stack.validateConfig(false, "ghcr.io/kele23/impila-gateway:missing")).toEqual({
            ok: false,
            kind: "image-unavailable",
            output: "manifest unknown",
        });
        expect(calls.some((args) => args[0] === "create")).toBe(false);

        calls.length = 0;
        const successfulRunner: GatewayCommandRunner = async (_file, args) => {
            calls.push(args);
            if (args[0] === "image") {
                return result({ code: 1 });
            }
            return result();
        };
        const pulled = new GatewayStack(makeDir(), successfulRunner);
        pulled.writeConfig("{}\n");
        expect(await pulled.validateConfig(false, "ghcr.io/kele23/impila-gateway:present")).toEqual({
            ok: true,
            kind: "ok",
            output: "",
        });
        expect(calls.some((args) => args[0] === "pull")).toBe(true);
        expect(calls.some((args) => args[0] === "create")).toBe(true);
    });

    it("classifies config rejection vs timeouts and always removes the validation container", async () => {
        const stacksDir = makeDir();
        const calls: string[][] = [];
        let startResult: CommandResult = result({ code: 1, stderr: "invalid config" });
        const runner: GatewayCommandRunner = async (_file, args) => {
            calls.push(args);
            if (args[0] === "image") {
                return result({ stdout: "[]" });
            }
            if (args[0] === "start") {
                return startResult;
            }
            return result();
        };
        const stack = new GatewayStack(stacksDir, runner);
        stack.writeConfig("{}\n");
        expect(await stack.validateConfig(false, "image:1")).toEqual({
            ok: false,
            kind: "invalid-config",
            output: "invalid config",
        });
        expect(calls.filter((args) => args[0] === "rm").length).toBe(1);

        calls.length = 0;
        startResult = result({ code: null, error: new Error("killed"), timedOut: true });
        expect(await stack.validateConfig(false, "image:1")).toMatchObject({ ok: false, kind: "runtime-error" });
        expect(calls.filter((args) => args[0] === "rm" && args.includes("-f")).length).toBe(1);

        calls.length = 0;
        startResult = result({ code: 1, stderr: "Error response from daemon: failed to create task" });
        expect(await stack.validateConfig(false, "image:1")).toMatchObject({ ok: false, kind: "runtime-error" });
        expect(calls.filter((args) => args[0] === "rm" && args.includes("-f")).length).toBe(1);
    });

    it("reads static certificate files and removes compose/marker state for rollback", () => {
        const stacksDir = makeDir();
        const stack = new GatewayStack(stacksDir, async () => result());
        const files = [{ routeId: "route-1", certificatePem: "CERT\n", privateKeyPem: "KEY\n" }];
        stack.writeStaticCertificates?.(files);
        expect(stack.readStaticCertificates()).toEqual(files);
        stack.writeCompose(settingsWith(), "1");
        expect(stack.hasStack()).toBe(true);
        stack.removeCompose();
        expect(stack.hasStack()).toBe(false);
        expect(stack.readCompose()).toBeNull();
    });

    it("maps curl probes to target health and throws on failed compose up", async () => {
        const stacksDir = makeDir();
        const responses: CommandResult[] = [result(), result({ code: 22 }), result({ code: 7 }), result({ code: 28 }), result({ code: 1 })];
        const runner: GatewayCommandRunner = async () => responses.shift() ?? result();
        const stack = new GatewayStack(stacksDir, runner);
        expect(await stack.probe("10.0.0.5", 3000, "/health", 2000)).toBe("healthy");
        expect(await stack.probe("10.0.0.5", 3000, "/health", 2000)).toBe("unhealthy");
        expect(await stack.probe("10.0.0.5", 3000, "/health", 2000)).toBe("unhealthy");
        expect(await stack.probe("10.0.0.5", 3000, "/health", 2000)).toBe("unhealthy");
        expect(await stack.probe("10.0.0.5", 3000, "/health", 2000)).toBe("unknown");
        const failing = new GatewayStack(stacksDir, async () => result({ code: 1, stderr: "boom" }));
        failing.writeCompose(settingsWith(), "1");
        await expect(failing.composeUp()).rejects.toThrow(/boom/);
    });
});

describe("GatewayStack static certificates and compose options", () => {
    it("writes static certificate files with mode 0600 and prunes inactive ones", () => {
        const stacksDir = mkdtempSync(path.join(tmpdir(), "impila-gateway-static-"));
        tempDirs.push(stacksDir);
        const stack = new GatewayStack(stacksDir, async () => result());
        const files = [{ routeId: "route-1", certificatePem: "CERT\n", privateKeyPem: "KEY\n" }];
        expect(stack.writeStaticCertificates(files)).toBe(true);
        const staticDir = path.join(stacksDir, GATEWAY_STACK_NAME, "caddy", "static");
        const certPath = path.join(staticDir, "route-1.crt");
        const keyPath = path.join(staticDir, "route-1.key");
        expect(readFileSync(certPath, "utf8")).toBe("CERT\n");
        expect(readFileSync(keyPath, "utf8")).toBe("KEY\n");
        if (process.platform !== "win32") {
            expect(statSync(certPath).mode & 0o777).toBe(0o600);
            expect(statSync(keyPath).mode & 0o777).toBe(0o600);
        }
        expect(stack.writeStaticCertificates([{ routeId: "route-1", certificatePem: "CERT", privateKeyPem: "KEY" }])).toBe(false);
        if (process.platform !== "win32") {
            chmodSync(certPath, 0o644);
            expect(stack.writeStaticCertificates([{ routeId: "route-1", certificatePem: "CERT", privateKeyPem: "KEY" }])).toBe(true);
            expect(statSync(certPath).mode & 0o777).toBe(0o600);
        }

        expect(stack.writeStaticCertificates([...files, { routeId: "route-2", certificatePem: "CERT2", privateKeyPem: "KEY2" }])).toBe(
            true,
        );
        expect(existsSync(path.join(staticDir, "route-2.crt"))).toBe(true);
        stack.pruneStaticCertificates(["route-1"]);
        expect(existsSync(path.join(staticDir, "route-1.crt"))).toBe(true);
        expect(existsSync(path.join(staticDir, "route-2.crt"))).toBe(false);
        expect(existsSync(path.join(staticDir, "route-2.key"))).toBe(false);
        expect(() => stack.writeStaticCertificates([{ routeId: "bad/id", certificatePem: "C", privateKeyPem: "K" }])).toThrow(
            /Invalid static certificate route id/,
        );
        stack.pruneStaticCertificates([]);
        expect(existsSync(certPath)).toBe(false);
    });

    it("passes extra_hosts into the rendered compose file", () => {
        const stacksDir = mkdtempSync(path.join(tmpdir(), "impila-gateway-compose-"));
        tempDirs.push(stacksDir);
        const stack = new GatewayStack(stacksDir, async () => result());
        const settings = defaultGatewaySettings();
        settings.httpPort = 80;
        settings.httpsPort = 443;
        settings.portPool = [8080];
        expect(stack.writeCompose(settings, "2.0.0", { extraHosts: ["host.docker.internal:host-gateway"] })).toBe(true);
        const compose = stack.readCompose() ?? "";
        expect(compose).toContain("extra_hosts:");
        expect(compose).toContain("host.docker.internal:host-gateway");
        expect(stack.writeCompose(settings, "2.0.0", { extraHosts: ["host.docker.internal:host-gateway"] })).toBe(false);
    });
});
