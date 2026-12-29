import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PortInventoryEntry } from "../../common/ports";
import { GATEWAY_STACK_NAME, type GatewayTarget } from "../../common/gateway";
import { Database } from "../db/database";
import { GatewayRouteRepository } from "../db/repositories";
import { ValidationError } from "../util";
import type { CommandResult } from "./commands";
import { GatewayService } from "./gateway";
import { getGatewaySettings } from "./gateway-settings";
import {
    renderGatewayCompose,
    type GatewayConfigValidation,
    type GatewayContainerInfo,
    type GatewayRuntime,
    type GatewayUpstreamCounters,
} from "./gateway-stack";
import type { DiscoverRouteTargetsInput, RouteTargetSelection } from "./gateway-targets";
import type { PortInventorySnapshot } from "./port-inventory";
import type { SettingsService } from "./settings";
import type { StackService } from "./stacks";

const tempDirs: string[] = [];
const databases: Database[] = [];

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    while (tempDirs.length) {
        rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

class FakeSettings {
    store = new Map<string, unknown>();
    async get(key: string) {
        return this.store.get(key);
    }
    async set(key: string, value: unknown) {
        this.store.set(key, value);
    }
}

class FakeRuntime implements GatewayRuntime {
    readonly stackDir: string;
    stackPresent = false;
    config: string | null = null;
    compose: string | null = null;
    container: GatewayContainerInfo | null = null;
    networks = new Set<string>(["impila-gateway_default"]);
    validation: GatewayConfigValidation = { ok: true, output: "" };
    counters = new Map<string, GatewayUpstreamCounters>();
    probeHealth: "healthy" | "unhealthy" | "unknown" = "healthy";
    probes: string[] = [];
    calls: string[] = [];
    composeUpError: Error | null = null;
    reloadError: Error | null = null;

    constructor(stackDir: string) {
        this.stackDir = stackDir;
    }

    hasStack(): boolean {
        return this.stackPresent;
    }
    readConfig(): string | null {
        return this.config;
    }
    writeConfig(content: string): boolean {
        this.calls.push("writeConfig");
        if (this.config === content) {
            return false;
        }
        this.config = content;
        return true;
    }
    readCompose(): string | null {
        return this.compose;
    }
    writeCompose(
        settings: { image: string; httpPort: number | null; httpsPort: number | null; portPool: number[] },
        version: string,
    ): boolean {
        this.calls.push("writeCompose");
        if (settings.httpPort === null || settings.httpsPort === null) {
            throw new Error("ports missing");
        }
        const content = renderGatewayCompose({
            image: settings.image,
            version,
            httpPort: settings.httpPort,
            httpsPort: settings.httpsPort,
            portPool: settings.portPool,
        });
        const changed = this.compose !== content;
        this.compose = content;
        this.stackPresent = true;
        return changed;
    }
    async getContainer(): Promise<GatewayContainerInfo | null> {
        return this.container;
    }
    async getContainerNetworks(_id: string): Promise<string[]> {
        return Array.from(this.networks).sort();
    }
    async composeUp(): Promise<void> {
        this.calls.push("composeUp");
        if (this.composeUpError) {
            throw this.composeUpError;
        }
        this.container = { id: "gw", state: "running", running: true, image: "caddy:2.11.9-alpine" };
        this.networks = new Set(["impila-gateway_default"]);
    }
    async validateConfig(running: boolean): Promise<GatewayConfigValidation> {
        this.calls.push(`validate:${running}`);
        return this.validation;
    }
    async reload(): Promise<void> {
        this.calls.push("reload");
        if (this.reloadError) {
            throw this.reloadError;
        }
    }
    async connectNetwork(_id: string, network: string): Promise<void> {
        this.calls.push(`connect:${network}`);
        this.networks.add(network);
    }
    async disconnectNetwork(_id: string, network: string): Promise<CommandResult> {
        this.calls.push(`disconnect:${network}`);
        this.networks.delete(network);
        return { stdout: "", stderr: "", code: 0, signal: null };
    }
    async queryUpstreams(): Promise<Map<string, GatewayUpstreamCounters>> {
        return this.counters;
    }
    async probe(ip: string, port: number, healthPath: string): Promise<"healthy" | "unhealthy" | "unknown"> {
        this.probes.push(`${ip}:${port}${healthPath}`);
        return this.probeHealth;
    }
}

function snapshot(overrides: Partial<PortInventorySnapshot> = {}): PortInventorySnapshot {
    return { nodeId: "node", entries: [], warnings: [], ingress: [], ...overrides };
}

function portEntry(stackName: string, port: number, service = "web"): PortInventoryEntry {
    return {
        stackName,
        service,
        protocol: "tcp",
        hostIp: null,
        hostStart: port,
        hostEnd: port,
        hostPort: String(port),
        running: true,
    };
}

function target(address: string, network: string): GatewayTarget {
    const index = address.lastIndexOf(":");
    const ip = address.slice(0, index);
    const port = Number(address.slice(index + 1));
    return {
        containerId: "container-" + address,
        containerName: "container-" + address,
        network,
        ip,
        port,
        address,
        health: "unknown",
        requests: null,
        fails: null,
    };
}

const COMPOSE_YAML = [
    "services:",
    "  web:",
    "    image: nginx",
    "    ports:",
    "      - '8080:3000'",
    "  api:",
    "    image: nginx",
    "    expose:",
    "      - '4000'",
    "",
].join("\n");

const ROUTE_DEFAULTS = {
    stack: "app",
    service: "web",
    targetPort: 3000,
    ingressMode: "hostname" as const,
    hostnames: ["app.example.com"],
    tlsMode: "none" as const,
    healthPath: "/health",
    healthIntervalMs: 5000,
    healthTimeoutMs: 2000,
    algorithm: "least_conn" as const,
};

function createHarness(options: { inventory?: PortInventorySnapshot } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "impila-gateway-service-"));
    tempDirs.push(root);
    const stacksDir = path.join(root, "stacks");
    const appDir = path.join(stacksDir, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(path.join(appDir, "compose.yaml"), COMPOSE_YAML);
    const dbDir = path.join(root, "db");
    mkdirSync(dbDir);
    const db = new Database(dbDir);
    db.open();
    databases.push(db);
    const repo = new GatewayRouteRepository(db);
    const settingsFake = new FakeSettings();
    const runtime = new FakeRuntime(path.join(stacksDir, GATEWAY_STACK_NAME));
    const state = {
        inventory: options.inventory ?? snapshot(),
        discovery: new Map<string, RouteTargetSelection>(),
        discoverCalls: [] as DiscoverRouteTargetsInput[],
    };
    const stack = {
        composeYAML: COMPOSE_YAML,
        fullPath: appDir,
        path: appDir,
        managedKind: null,
        isManagedByDockge: true,
    };
    const stackService = {
        getStack: async (name: string) => {
            if (name !== "app") {
                throw new Error("Stack not found");
            }
            return stack;
        },
    } as unknown as StackService;
    const service = new GatewayService({
        stacksDir,
        version: "1.2.3",
        repo,
        settings: settingsFake as unknown as SettingsService,
        stackService,
        inventory: async () => state.inventory,
        runtime,
        discover: async (input) => {
            state.discoverCalls.push(input);
            return state.discovery.get(input.service) ?? { targets: [], networks: [] };
        },
        watchEvents: false,
        probeCacheTtlMs: 0,
    });
    return { root, stacksDir, appDir, db, repo, settingsFake, runtime, state, service, stackService };
}

function webDiscovery(): RouteTargetSelection {
    return { targets: [target("10.0.0.5:3000", "app_default")], networks: ["app_default"] };
}

function apiDiscovery(): RouteTargetSelection {
    return { targets: [target("10.0.0.6:4000", "app_default")], networks: ["app_default"] };
}

describe("GatewayService", () => {
    it("creates the managed gateway and route on the first save and reports live status", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.counters.set("10.0.0.5:3000", { requests: 7, fails: 1 });
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        expect(route).toMatchObject({
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname",
            hostnames: ["app.example.com"],
            listenPort: null,
            healthPath: "/health",
            algorithm: "least_conn",
            tlsMode: "none",
            enabled: true,
        });
        expect(route.id).toBeTruthy();
        expect(h.repo.list()).toHaveLength(1);
        expect(h.runtime.stackPresent).toBe(true);
        expect(h.runtime.calls).toEqual(["writeConfig", "validate:false", "writeCompose", "composeUp", "connect:app_default"]);
        const settings = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(settings.httpPort).toBe(80);
        expect(settings.httpsPort).toBe(443);
        expect(settings.portPool).toHaveLength(8);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["http-80"].routes[0].match).toEqual([{ host: ["app.example.com"] }]);
        expect(config.apps.http.servers["http-80"].routes[0].handle[0].upstreams).toEqual([{ dial: "10.0.0.5:3000" }]);
        expect(h.runtime.networks.has("app_default")).toBe(true);

        const status = await h.service.getStatus("app");
        expect(status.enabled).toBe(true);
        expect(status.gateway).toMatchObject({
            name: GATEWAY_STACK_NAME,
            present: true,
            running: true,
            httpPort: 80,
            httpsPort: 443,
        });
        expect(status.services).toEqual([
            { service: "api", containerPorts: [4000] },
            { service: "web", containerPorts: [3000] },
        ]);
        expect(status.routes).toHaveLength(1);
        expect(status.routes[0].applied).toBe(true);
        expect(status.routes[0].targets).toHaveLength(1);
        expect(status.routes[0].targets[0]).toMatchObject({
            address: "10.0.0.5:3000",
            health: "healthy",
            requests: 7,
            fails: 1,
        });
        expect(status.routes[0].error).toBeNull();
        expect(h.runtime.probes).toEqual(["10.0.0.5:3000/health"]);
        expect(status.error).toBeNull();
    });

    it("applies defaults for omitted optional fields on create", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute({
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname",
            hostnames: ["app.example.com"],
        });
        expect(route).toMatchObject({
            healthPath: "/",
            healthIntervalMs: 5000,
            healthTimeoutMs: 2000,
            algorithm: "least_conn",
            tlsMode: "none",
            enabled: true,
        });
    });

    it("rejects invalid routes without touching the gateway", async () => {
        const h = createHarness({ inventory: snapshot({ entries: [portEntry("other", 80), portEntry("other", 443)] }) });
        const cases: Array<[Record<string, unknown>, RegExp]> = [
            [{ ...ROUTE_DEFAULTS, hostnames: [] }, /At least one hostname/],
            [{ ...ROUTE_DEFAULTS, hostnames: ["bad host"] }, /Invalid hostname/],
            [{ ...ROUTE_DEFAULTS, targetPort: 0 }, /targetPort must be an integer/],
            [{ ...ROUTE_DEFAULTS, service: "nope" }, /not found in stack/],
            [{ ...ROUTE_DEFAULTS, stack: GATEWAY_STACK_NAME }, /managed gateway stack cannot be balanced/],
            [{ ...ROUTE_DEFAULTS, stack: "missing" }, /Stack not found/],
            [{ ...ROUTE_DEFAULTS, tlsMode: "acme" }, /ports 80 and 443/],
            [{ ...ROUTE_DEFAULTS, tlsMode: "static" }, /not supported yet/],
            [{ ...ROUTE_DEFAULTS, ingressMode: "port", hostnames: [], tlsMode: "acme" }, /Port ingress supports only/],
            [{ ...ROUTE_DEFAULTS, healthPath: "health" }, /healthPath/],
            [{ ...ROUTE_DEFAULTS, healthTimeoutMs: 9000 }, /must not exceed/],
        ];
        for (const [input, pattern] of cases) {
            await expect(h.service.saveRoute(input)).rejects.toThrow(pattern);
        }
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.stackPresent).toBe(false);
        expect(h.runtime.calls).toEqual([]);
    });

    it("enforces hostname conflicts with gateway routes and existing ingress labels", async () => {
        const h = createHarness({
            inventory: snapshot({
                ingress: [{ stackName: "other", service: "proxy", host: "taken.example.com", source: "traefik", running: true }],
            }),
        });
        await h.service.saveRoute(ROUTE_DEFAULTS);
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000 })).rejects.toThrow(
            /already used by app\/web/,
        );
        await expect(
            h.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000, hostnames: ["taken.example.com"] }),
        ).rejects.toThrow(/already used by other\/proxy/);
        expect(h.repo.list()).toHaveLength(1);
    });

    it("skips host-occupied pool ports when allocating port routes automatically", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const hostRoute = await h.service.saveRoute(ROUTE_DEFAULTS);
        const settings = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(settings.portPool).toContain(8000);
        h.state.inventory = snapshot({ entries: [portEntry("other", 8000, "proxy")] });
        const portRoute = await h.service.saveRoute({ ...ROUTE_DEFAULTS, id: hostRoute.id, ingressMode: "port", hostnames: [] });
        expect(portRoute.listenPort).toBe(8001);
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, id: hostRoute.id, ingressMode: "port", listenPort: 8000 })).rejects.toThrow(
            /already used by other\/proxy/,
        );
    });

    it("updates routes on a running gateway without recreating it and allocates port routes", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.state.discovery.set("api", apiDiscovery());
        const web = await h.service.saveRoute(ROUTE_DEFAULTS);
        h.runtime.calls.length = 0;

        const portWeb = await h.service.saveRoute({ ...ROUTE_DEFAULTS, id: web.id, ingressMode: "port", hostnames: [] });
        expect(portWeb.listenPort).toBe(8000);
        expect(portWeb.hostnames).toEqual([]);
        expect(h.runtime.calls).toContain("validate:true");
        expect(h.runtime.calls).toContain("reload");
        expect(h.runtime.calls).not.toContain("composeUp");
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(Object.keys(config.apps.http.servers)).toEqual(["port-8000"]);
        expect(config.apps.http.servers["port-8000"].routes[0].handle[0].upstreams[0].dial).toBe("10.0.0.5:3000");

        const api = await h.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000, ingressMode: "port", hostnames: [] });
        expect(api.listenPort).toBe(8001);
        await expect(
            h.service.saveRoute({ ...ROUTE_DEFAULTS, id: api.id, service: "api", targetPort: 4000, ingressMode: "port", listenPort: 8000 }),
        ).rejects.toThrow(/already used by another gateway route/);
        await expect(
            h.service.saveRoute({ ...ROUTE_DEFAULTS, id: api.id, service: "api", targetPort: 4000, ingressMode: "port", listenPort: 9000 }),
        ).rejects.toThrow(/not part of the managed gateway port pool/);

        const hostApi = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            id: api.id,
            service: "api",
            targetPort: 4000,
            ingressMode: "hostname",
            hostnames: ["api.example.com"],
        });
        expect(hostApi.listenPort).toBeNull();
        const hostConfig = JSON.parse(h.runtime.config ?? "{}");
        expect(Object.keys(hostConfig.apps.http.servers)).toEqual(["http-80", "port-8000"]);

        await h.service.saveRoute({ id: web.id, enabled: false });
        let status = await h.service.getStatus("app");
        expect(status.routes.find((route) => route.id === web.id)?.applied).toBe(false);
        expect(status.routes.find((route) => route.id === api.id)?.applied).toBe(true);

        await h.service.saveRoute({ id: api.id, enabled: false });
        const emptyConfig = JSON.parse(h.runtime.config ?? "{}");
        expect(emptyConfig.apps.http.servers).toEqual({});
        expect(h.runtime.networks.has("app_default")).toBe(false);
        expect(h.runtime.calls).toContain("disconnect:app_default");
        status = await h.service.getStatus("app");
        expect(status.routes.every((route) => !route.applied)).toBe(true);
    });

    it("restores the previous config when Caddy rejects a new one and retries after reload failures", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.validation = { ok: false, output: "invalid caddy config" };
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(/Caddy rejected/);
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.stackPresent).toBe(false);
        expect(h.runtime.calls).toEqual(["writeConfig", "validate:false"]);

        h.runtime.validation = { ok: true, output: "" };
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        h.runtime.calls.length = 0;
        h.runtime.reloadError = new Error("reload failed");
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, id: route.id, hostnames: ["new.example.com"] })).rejects.toThrow(
            /reload failed/,
        );
        expect(h.repo.findById(route.id)?.hostnames).toBe(JSON.stringify(["app.example.com"]));
        expect(h.runtime.config).toContain("new.example.com");
        h.runtime.reloadError = null;
        await h.service.reconcile();
        expect(h.runtime.config).toContain("app.example.com");
        expect(h.runtime.config).not.toContain("new.example.com");
        expect(h.runtime.calls).toContain("reload");
    });

    it("deletes routes, stops the watcher and prunes routes of deleted stacks", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        h.runtime.calls.length = 0;
        await h.service.deleteRoute(route.id);
        expect(h.repo.list()).toEqual([]);
        expect(JSON.parse(h.runtime.config ?? "{}").apps.http.servers).toEqual({});
        expect(h.runtime.networks.has("app_default")).toBe(false);
        expect(h.runtime.calls).toContain("reload");
        await expect(h.service.deleteRoute(route.id)).rejects.toThrow(ValidationError);

        const second = await h.service.saveRoute(ROUTE_DEFAULTS);
        rmSync(h.appDir, { recursive: true, force: true });
        await h.service.reconcile();
        expect(h.repo.list()).toEqual([]);
        expect(JSON.parse(h.runtime.config ?? "{}").apps.http.servers).toEqual({});
        expect(second.id).toBeTruthy();
    });

    it("honours the disabled gateway setting and still allows route deletion", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        h.settingsFake.store.set("gateway", { enabled: false });
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, id: route.id, enabled: false })).rejects.toThrow(/disabled/);
        const status = await h.service.getStatus("app");
        expect(status.enabled).toBe(false);
        expect(status.routes[0].applied).toBe(false);
        h.runtime.calls.length = 0;
        await h.service.deleteRoute(route.id);
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.calls).toEqual([]);
    });
});
