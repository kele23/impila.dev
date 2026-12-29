import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
    GATEWAY_ACME_ROOT_FILE,
    GATEWAY_COMPOSE_SERVICE,
    GATEWAY_DEFAULT_PORT_POOL_SIZE,
    GATEWAY_KIND,
    GATEWAY_STACK_NAME,
    defaultGatewaySettings,
} from "../../common/gateway";
import type { CommandResult } from "./commands";
import {
    allocateGatewayPorts,
    GatewayStack,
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
        expect(stack.readCompose()).toContain("caddy:2.11.9-alpine");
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
        expect(await stack.validateConfig(true, settings.image)).toEqual({ ok: true, output: "" });
        expect(await stack.validateConfig(false, settings.image)).toEqual({ ok: true, output: "" });
        await stack.reload();
        expect(await stack.queryUpstreams()).toEqual(new Map([["10.0.0.5:3000", { requests: 4, fails: 1 }]]));
        expect(calls.map((call) => call.args[0])).toContain("ps");
        expect(calls.some((call) => call.args[0] === "compose" && call.args.includes("up"))).toBe(true);
        expect(calls.some((call) => call.args[0] === "compose" && call.args.includes("reload"))).toBe(true);
        expect(calls.some((call) => call.args[0] === "run")).toBe(true);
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
