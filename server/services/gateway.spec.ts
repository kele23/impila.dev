import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PortInventoryEntry } from "../../common/ports";
import {
    GATEWAY_ANNOUNCE_EVENT,
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_STACK_NAME,
    GATEWAY_UPSTREAM_IMAGE,
    type GatewayAnnouncementSnapshot,
    type GatewayDataPlaneStatus,
    type GatewayRouteAnnouncement,
    type GatewayTarget,
} from "../../common/gateway";
import { Database } from "../db/database";
import {
    CertLockRepository,
    CertStoreRepository,
    GatewayRouteRepository,
    NodeIdentityRepository,
    PeerRepository,
} from "../db/repositories";
import { generateNodeKeys, issueGatewayCredential, verifyGatewayCredential } from "../peer/crypto";
import { NodeIdentityService } from "./node-identity";
import { PeerService, PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA, type PeerStatus } from "./peers";
import { ValidationError } from "../util";
import type { CommandResult } from "./commands";
import { GatewayService, type GatewayPeerTransport, type GatewayServiceOptions } from "./gateway";
import { CertStoreService } from "./cert-store";
import type { GatewayConfigEntry } from "./gateway-config";
import { getGatewaySettings } from "./gateway-settings";
import {
    renderGatewayCompose,
    type GatewayComposeOptions,
    type GatewayConfigValidation,
    type GatewayContainerInfo,
    type GatewayRuntime,
    type GatewayStaticCertificateFile,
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
    acmeRoot: string | null = null;
    compose: string | null = null;
    container: GatewayContainerInfo | null = null;
    networks = new Set<string>(["impila-gateway_default"]);
    validation: GatewayConfigValidation = { ok: true, output: "" };
    counters = new Map<string, GatewayUpstreamCounters>();
    probeHealth: "healthy" | "unhealthy" | "unknown" = "healthy";
    probeDelayMs = 0;
    probes: string[] = [];
    calls: string[] = [];
    composeUpError: Error | null = null;
    reloadError: Error | null = null;
    dataPlane: GatewayDataPlaneStatus | null = null;
    dataPlaneError: Error | null = null;
    inflight: Map<string, number> | null = null;
    inflightError: Error | null = null;
    lastImage: string | null = null;
    staticFiles = new Map<string, { certificatePem: string; privateKeyPem: string }>();
    staticWrites = 0;
    staticPrunes = 0;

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
    writeAcmeRoot(content: string | null): boolean {
        const normalized = content && content.trim().length > 0 ? content.trimEnd() + "\n" : null;
        if (this.acmeRoot === normalized) {
            return false;
        }
        this.calls.push("writeAcmeRoot");
        this.acmeRoot = normalized;
        return true;
    }
    readCompose(): string | null {
        return this.compose;
    }
    writeCompose(
        settings: {
            image: string;
            httpPort: number | null;
            httpsPort: number | null;
            portPool: number[];
            dnsServers?: string[];
            dataUdpPort?: number | null;
            dataWsPort?: number | null;
        },
        version: string,
        options?: GatewayComposeOptions,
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
            dnsServers: settings.dnsServers,
            dataUdpPort: settings.dataUdpPort ?? null,
            dataWsPort: settings.dataWsPort ?? null,
            ...(options?.extraHosts ? { extraHosts: options.extraHosts } : {}),
        });
        const changed = this.compose !== content;
        this.compose = content;
        this.lastImage = settings.image;
        this.stackPresent = true;
        return changed;
    }
    writeStaticCertificates(files: readonly GatewayStaticCertificateFile[]): boolean {
        let changed = false;
        for (const file of files) {
            const previous = this.staticFiles.get(file.routeId);
            const next = { certificatePem: file.certificatePem, privateKeyPem: file.privateKeyPem };
            if (!previous || previous.certificatePem !== next.certificatePem || previous.privateKeyPem !== next.privateKeyPem) {
                this.staticFiles.set(file.routeId, next);
                changed = true;
                this.staticWrites += 1;
            }
        }
        return changed;
    }
    pruneStaticCertificates(activeRouteIds: readonly string[]): void {
        const active = new Set(activeRouteIds);
        for (const routeId of Array.from(this.staticFiles.keys())) {
            if (!active.has(routeId)) {
                this.staticFiles.delete(routeId);
                this.staticPrunes += 1;
            }
        }
    }
    readStaticCertificates(): readonly GatewayStaticCertificateFile[] {
        return Array.from(this.staticFiles.entries()).map(([routeId, value]) => ({ routeId, ...value }));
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
        this.container = { id: "gw", state: "running", running: true, image: this.lastImage ?? GATEWAY_DEFAULT_IMAGE };
        this.networks = new Set(["impila-gateway_default"]);
    }
    async composeStop(): Promise<void> {
        this.calls.push("composeStop");
        if (this.container) {
            this.container = { ...this.container, state: "exited", running: false };
        }
    }
    removeCompose(): void {
        this.calls.push("removeCompose");
        this.compose = null;
        this.stackPresent = false;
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
    async queryDataPlaneStatus(): Promise<GatewayDataPlaneStatus | null> {
        if (this.dataPlaneError) {
            throw this.dataPlaneError;
        }
        return this.dataPlane;
    }
    async queryInflight(): Promise<Map<string, number> | null> {
        if (this.inflightError) {
            throw this.inflightError;
        }
        return this.inflight;
    }
    async probe(ip: string, port: number, healthPath: string): Promise<"healthy" | "unhealthy" | "unknown"> {
        this.probes.push(`${ip}:${port}${healthPath}`);
        if (this.probeDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.probeDelayMs));
        }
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

function entryForAllRoutes() {
    return { localWeight: 1, peers: [] };
}

function makeCert(hostnames: string[], days = 30): { certificatePem: string; privateKeyPem: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-gateway-cert-"));
    tempDirs.push(dir);
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-subj",
            "/CN=" + hostnames[0],
            "-days",
            String(days),
            "-addext",
            "subjectAltName=" + hostnames.map((host) => "DNS:" + host).join(","),
        ],
        { stdio: "pipe" },
    );
    return { certificatePem: readFileSync(certPath, "utf8"), privateKeyPem: readFileSync(keyPath, "utf8") };
}

function createHarness(
    options: {
        inventory?: PortInventorySnapshot;
        identity?: NodeIdentityService;
        peers?: PeerService;
        peerManager?: GatewayPeerTransport;
        eventDebounceMs?: number;
        now?: () => number;
        entryInfo?: (route: Parameters<NonNullable<GatewayServiceOptions["entryInfo"]>>[0]) => GatewayConfigEntry | undefined;
        onLocalGatewayInfoChange?: () => void;
    } = {},
) {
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
    const identity = options.identity ?? new NodeIdentityService(new NodeIdentityRepository(db));
    const peerService = options.peers ?? new PeerService(new PeerRepository(db));
    const certStore = new CertStoreService({
        storeRepo: new CertStoreRepository(db),
        lockRepo: new CertLockRepository(db),
        dataDir: root,
        nodeId: () => identity.getLocalInfo().nodeId,
    });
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
        eventDebounceMs: options.eventDebounceMs ?? 500,
        probeCacheTtlMs: 0,
        now: options.now,
        identity,
        peers: peerService,
        peerManager: options.peerManager,
        certStore,
        entryInfo: options.entryInfo,
        onLocalGatewayInfoChange: options.onLocalGatewayInfoChange,
    });
    return { root, stacksDir, appDir, db, repo, settingsFake, runtime, state, service, stackService, identity, peerService, certStore };
}

function webDiscovery(): RouteTargetSelection {
    return { targets: [target("10.0.0.5:3000", "app_default")], networks: ["app_default"] };
}

function routeHandlerOf(config: Record<string, any>, serverName: string, routeIndex = 0): Record<string, any> {
    const handlers = (config.apps?.http?.servers?.[serverName]?.routes?.[routeIndex]?.handle ?? []) as Array<Record<string, any>>;
    return (
        handlers.find((entry) => entry.handler !== "impila_inflight" && entry.handler !== "headers") ?? handlers[handlers.length - 1] ?? {}
    );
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
            tlsMode: "acme",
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
            [{ ...ROUTE_DEFAULTS, tlsMode: "acme" }, /port 80 \(HTTP-01\) or port 443 with TLS-ALPN/],
            [{ ...ROUTE_DEFAULTS, tlsMode: "static" }, /staticCertificate is required/],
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
                ingress: [
                    { stackName: "other", service: "proxy", host: "taken.example.com", source: "traefik", running: true },
                    {
                        stackName: "app",
                        service: "web",
                        host: "app.example.com",
                        source: "gateway",
                        running: true,
                        gatewayRouteId: "route-old",
                        gatewayRouteRole: "local",
                        gatewayRouteKind: "stack",
                    },
                ],
            }),
        });
        const saved = await h.service.saveRoute(ROUTE_DEFAULTS);
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, id: saved.id, tlsMode: "none" })).resolves.toMatchObject({
            id: saved.id,
        });
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000 })).rejects.toThrow(
            /already used by app\/web/,
        );
        await expect(
            h.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000, hostnames: ["taken.example.com"] }),
        ).rejects.toThrow(/already used by other\/proxy/);
        expect(h.repo.list()).toHaveLength(1);
    });

    it("matches wildcard ingress labels with single-label hostname semantics", async () => {
        const wildcard = createHarness({
            inventory: snapshot({
                ingress: [{ stackName: "other", service: "proxy", host: "*.wild.example.com", source: "traefik", running: true }],
            }),
        });
        wildcard.state.discovery.set("web", webDiscovery());
        await expect(wildcard.service.saveRoute({ ...ROUTE_DEFAULTS, hostnames: ["*.wild.example.com"] })).rejects.toThrow(
            /Invalid hostname/,
        );
        await expect(wildcard.service.saveRoute({ ...ROUTE_DEFAULTS, hostnames: ["foo.wild.example.com"] })).rejects.toThrow(
            /Hostname "foo\.wild\.example\.com" is already used by other\/proxy/,
        );
        // Apex and deeper names are not matched by a single-label wildcard.
        await expect(wildcard.service.saveRoute({ ...ROUTE_DEFAULTS, hostnames: ["wild.example.com"] })).resolves.toMatchObject({
            hostnames: ["wild.example.com"],
        });
        await expect(
            wildcard.service.saveRoute({ ...ROUTE_DEFAULTS, service: "api", targetPort: 4000, hostnames: ["a.b.wild.example.com"] }),
        ).resolves.toMatchObject({ hostnames: ["a.b.wild.example.com"] });
    });

    it("avoids non-Docker host listeners when allocating gateway ports", async () => {
        const entries = [80, 443].map((port) => ({
            ...portEntry("host", port, "listener"),
            declared: false,
            observed: true,
            hostListener: true,
        }));
        const h = createHarness({ inventory: snapshot({ entries }) });
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute({ ...ROUTE_DEFAULTS, tlsMode: "none" });
        expect(route.id).toBeTruthy();
        const settings = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(settings.httpPort).toBe(8000);
        expect(settings.httpsPort).toBe(8001);
        expect(settings.portPool.slice(0, 2)).toEqual([8002, 8003]);
        expect(settings.dataUdpPort).toBe(8010);
        expect(settings.dataWsPort).toBe(8011);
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

    it("creates endpoint routes with explicit upstreams and reports them in the node-wide overview", async () => {
        const h = createHarness();
        const route = await h.service.saveRoute({
            kind: "endpoint",
            name: "dsh",
            ingressMode: "hostname",
            hostnames: ["dsh.home", "dsh.home.arpa"],
            upstreams: ["192.168.68.121:6324", "192.168.68.121:6325"],
            tlsMode: "none",
            healthChecks: false,
        });
        expect(route).toMatchObject({
            kind: "endpoint",
            stack: "",
            service: "dsh",
            targetPort: 0,
            upstreams: ["192.168.68.121:6324", "192.168.68.121:6325"],
            healthChecks: false,
            enabled: true,
        });
        expect(h.state.discoverCalls).toHaveLength(0);
        expect(h.runtime.stackPresent).toBe(true);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(Object.keys(config.apps.http.servers)).toEqual(["http-80"]);
        const handler = config.apps.http.servers["http-80"].routes[0].handle[0];
        expect(handler.upstreams).toEqual([{ dial: "192.168.68.121:6324" }, { dial: "192.168.68.121:6325" }]);
        expect(handler.health_checks).toBeUndefined();

        expect((await h.service.getStatus("app")).routes).toEqual([]);
        let overview = await h.service.getOverview();
        expect(overview.routes).toHaveLength(1);
        expect(overview.routes[0]).toMatchObject({ kind: "endpoint", applied: true });
        expect(overview.routes[0].targets.map((entry) => entry.address)).toEqual(["192.168.68.121:6324", "192.168.68.121:6325"]);
        expect(overview.routes[0].targets.every((entry) => entry.health === "unknown")).toBe(true);
        expect(h.runtime.probes).toEqual([]);

        await h.service.saveRoute({ id: route.id, healthChecks: true, healthPath: "/health" });
        overview = await h.service.getOverview();
        expect(overview.routes[0].targets.every((entry) => entry.health === "healthy")).toBe(true);
        expect(h.runtime.probes).toEqual(["192.168.68.121:6324/health", "192.168.68.121:6325/health"]);

        // Endpoint routes do not depend on a stack directory and are not pruned with it.
        rmSync(h.appDir, { recursive: true, force: true });
        await h.service.reconcile();
        expect(h.repo.list()).toHaveLength(1);
    });

    it("validates endpoint routes, supports partial updates and kind-scoped deletion", async () => {
        const h = createHarness();
        const base = {
            kind: "endpoint" as const,
            name: "dsh",
            ingressMode: "hostname" as const,
            hostnames: ["dsh.home"],
            upstreams: ["192.168.68.121:6324"],
            tlsMode: "none" as const,
        };
        await expect(h.service.saveRoute({ ...base, upstreams: ["bad"] })).rejects.toThrow(/Invalid upstream address/);
        await expect(h.service.saveRoute({ ...base, upstreams: [] })).rejects.toThrow(/At least one upstream/);
        await expect(h.service.saveRoute({ ...base, upstreams: "192.168.68.121:6324" })).rejects.toThrow(/must be an array/);
        await expect(h.service.saveRoute({ ...base, targetPort: 80 })).rejects.toThrow(/targetPort is not used/);
        await expect(h.service.saveRoute({ ...base, stack: "app" })).rejects.toThrow(/do not belong to a stack/);
        await expect(
            h.service.saveRoute({ ...base, upstreams: Array.from({ length: 33 }, (_v, i) => "10.0.0.1:" + (9000 + i)) }),
        ).rejects.toThrow(/At most 32 upstreams/);
        expect(h.runtime.stackPresent).toBe(false);

        const created = await h.service.saveRoute(base);
        await expect(h.service.saveRoute({ ...base })).rejects.toThrow(/already exists/);
        await expect(h.service.saveRoute({ id: created.id, name: "other" })).rejects.toThrow(/name of an endpoint route cannot be changed/);
        await expect(h.service.saveRoute({ id: created.id, kind: "stack" })).rejects.toThrow(/kind of a gateway route cannot be changed/);

        const updated = await h.service.saveRoute({ id: created.id, enabled: false });
        expect(updated).toMatchObject({ enabled: false, upstreams: ["192.168.68.121:6324"], service: "dsh" });
        expect(await h.service.saveRoute({ id: created.id, upstreams: ["[fd00::5]:8080"] })).toMatchObject({
            upstreams: ["[fd00::5]:8080"],
        });

        await expect(h.service.deleteRoute(created.id, undefined, "stack")).rejects.toThrow(ValidationError);
        await h.service.deleteRoute(created.id, undefined, "endpoint");
        expect(h.repo.list()).toEqual([]);
    });

    it("applies custom ACME and DNS settings, renders the issuer and rolls back rejected settings", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
        const saved = await h.service.saveSettings({
            acmeDirectory: "https://ca.home:9000/acme/acme/directory",
            acmeTrustedRootPem: pem,
            acmeDisableTlsAlpn: true,
            dnsServers: ["192.168.68.127"],
            hstsEnabled: false,
            trustedProxies: ["10.0.0.0/8", "192.168.68.10"],
        });
        expect(saved).toMatchObject({
            acmeDirectory: "https://ca.home:9000/acme/acme/directory",
            acmeDisableTlsAlpn: true,
            dnsServers: ["192.168.68.127"],
            hstsEnabled: false,
            trustedProxies: ["10.0.0.0/8", "192.168.68.10"],
        });
        expect(h.runtime.stackPresent).toBe(false);

        await h.service.saveRoute({ ...ROUTE_DEFAULTS, tlsMode: "acme" });
        expect(h.runtime.acmeRoot).toBe(pem + "\n");
        const config = JSON.parse(h.runtime.config ?? "{}");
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
            disable_storage_check: true,
            disable_storage_clean: true,
        });
        expect(config.apps.http.servers["https-443"].automatic_https).toBeUndefined();
        expect(config.apps.http.servers["https-443"].trusted_proxies).toEqual({
            source: "static",
            ranges: ["10.0.0.0/8", "192.168.68.10"],
        });
        expect(config.apps.http.servers["https-443"].routes[0].handle).toHaveLength(1);
        expect(config.apps.http.servers["https-443"].routes[0].handle[0]).toMatchObject({ handler: "reverse_proxy" });
        expect(h.runtime.compose).toContain("dns:");
        expect(h.runtime.compose).toContain("192.168.68.127");

        await expect(h.service.saveSettings({ acmeDirectory: null })).rejects.toThrow(/requires acmeDirectory/);
        await expect(h.service.saveSettings({ dnsServers: ["not-an-ip"] })).rejects.toThrow(/valid IP addresses/);
        await expect(h.service.saveSettings({ trustedProxies: ["proxy.home"] })).rejects.toThrow(/valid IP addresses or CIDRs/);
        await expect(h.service.saveSettings({ hstsEnabled: "yes" })).rejects.toThrow(/hstsEnabled must be a boolean/);
        await expect(h.service.saveSettings({ unknown: true })).rejects.toThrow(/Unknown gateway setting/);

        h.runtime.validation = { ok: false, output: "rejected by caddy" };
        await expect(h.service.saveSettings({ acmeDirectory: "https://other.example/acme", dnsServers: ["10.0.0.53"] })).rejects.toThrow(
            /Caddy rejected/,
        );
        const persisted = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(persisted.acmeDirectory).toBe("https://ca.home:9000/acme/acme/directory");
        expect(persisted.dnsServers).toEqual(["192.168.68.127"]);
    });

    it("emits HSTS on HTTPS routes by default and omits trusted proxies when empty", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        await h.service.saveRoute({ ...ROUTE_DEFAULTS, tlsMode: "acme" });
        let config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["https-443"].routes[0].handle[0]).toEqual({
            handler: "headers",
            response: { set: { "Strict-Transport-Security": ["max-age=31536000"] } },
        });
        expect(config.apps.http.servers["https-443"].routes[0].handle[1]).toMatchObject({ handler: "reverse_proxy" });
        expect(config.apps.http.servers["https-443"].trusted_proxies).toBeUndefined();

        await h.service.saveSettings({ hstsEnabled: false, trustedProxies: ["10.0.0.0/8"] });
        config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["https-443"].routes[0].handle).toHaveLength(1);
        expect(config.apps.http.servers["https-443"].routes[0].handle[0]).toMatchObject({ handler: "reverse_proxy" });
        expect(config.apps.http.servers["https-443"].trusted_proxies).toEqual({ source: "static", ranges: ["10.0.0.0/8"] });
    });

    it("stops and restarts the gateway when the enabled setting changes", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        await h.service.saveRoute(ROUTE_DEFAULTS);
        expect(h.runtime.container?.running).toBe(true);

        await h.service.saveSettings({ enabled: false });
        expect(h.runtime.calls).toContain("composeStop");
        expect(h.runtime.container?.running).toBe(false);
        expect((await h.service.getOverview()).settings.enabled).toBe(false);

        h.runtime.calls.length = 0;
        await h.service.saveSettings({ enabled: true });
        expect(h.runtime.calls).toContain("composeUp");
        expect(h.runtime.container?.running).toBe(true);
    });

    it("renders the impila app for entry routes and polls the data plane status", async () => {
        let descriptorNotifications = 0;
        const h = createHarness({
            entryInfo: () => ({ localWeight: 1, peers: [{ nodeId: "node-peer", weight: 2 }] }),
            onLocalGatewayInfoChange: () => {
                descriptorNotifications += 1;
            },
        });
        h.state.discovery.set("web", webDiscovery());
        const peerIdentity = generateNodeKeys();
        const peerGateway = generateNodeKeys();
        const now = Date.now();
        const peerCredential = issueGatewayCredential({
            nodeId: "node-peer",
            gatewayEdPublicKey: peerGateway.edPublicKey,
            gatewayXPublicKey: peerGateway.xPublicKey,
            identityEdPrivateKey: peerIdentity.edPrivateKey,
            notBefore: new Date(now - 60_000).toISOString(),
            expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
        });
        new PeerRepository(h.db).insert({
            nodeId: "node-peer",
            name: "Peer",
            url: "http://192.168.68.121:5001",
            edPublicKey: peerIdentity.edPublicKey,
            xPublicKey: peerIdentity.xPublicKey,
            scopes: "[]",
            capabilities: JSON.stringify([PEER_CAPABILITY_GATEWAY_DATA]),
            gatewayData: JSON.stringify({ credential: peerCredential, udpPort: 8443, wsPort: 8444 }),
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
        });

        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        const settings = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(settings.dataUdpPort).toBe(8008);
        expect(settings.dataWsPort).toBe(8009);
        expect(h.runtime.compose).toContain("8008:8008/udp");
        expect(h.runtime.compose).toContain("8009:8009/tcp");
        expect(descriptorNotifications).toBeGreaterThan(0);

        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["internal-" + route.id]).toBeDefined();
        expect(routeHandlerOf(config, "http-80")).toMatchObject({
            transport: { protocol: "impila_peer", route: route.id },
            load_balancing: { selection_policy: { policy: "weighted_round_robin", weights: [1, 2] } },
        });
        const impila = config.apps.impila;
        expect(impila.schema_version).toBe(1);
        const localRow = h.identity.getIdentity();
        expect(impila.node_id).toBe(localRow.node_id);
        expect(impila.keys.ed_private_key).toBe(localRow.gateway_ed_private_key);
        expect(impila.keys.x_private_key).toBe(localRow.gateway_x_private_key);
        expect(impila.data).toEqual({ udp_listen: ":8008", ws_listen: ":8009" });
        expect(verifyGatewayCredential(impila.credential, localRow.ed_public_key, { expectedNodeId: localRow.node_id }).ok).toBe(true);
        expect(impila.peers).toEqual([
            {
                node_id: "node-peer",
                identity_ed_public_key: peerIdentity.edPublicKey,
                credential: peerCredential,
                udp_host: "192.168.68.121",
                udp_port: 8443,
                ws_url: "ws://192.168.68.121:8444/peer-data",
            },
        ]);
        expect(impila.routes).toEqual([{ id: route.id, listen: "127.0.0.1:21000", peers: ["node-peer"] }]);

        const dataPlane: GatewayDataPlaneStatus = {
            nodeId: localRow.node_id,
            version: "0.1.0",
            ready: true,
            peers: [{ nodeId: "node-peer", mode: "quic", state: "connected", activeStreams: 2, lastError: null }],
            routes: [{ id: route.id, activeStreams: 3 }],
            activeStreams: 5,
        };
        h.runtime.dataPlane = dataPlane;
        expect((await h.service.getStatus("app")).dataPlane).toEqual(dataPlane);
        expect((await h.service.getOverview()).dataPlane).toEqual(dataPlane);

        // Status polling failures are ignored without breaking the status response.
        h.runtime.dataPlaneError = new Error("boom");
        const degraded = await h.service.getStatus("app");
        expect(degraded.dataPlane).toBeNull();
        expect(degraded.routes).toHaveLength(1);
        h.runtime.dataPlaneError = null;
        h.runtime.dataPlane = null;
        expect((await h.service.getStatus("app")).dataPlane).toBeNull();
    });

    it("does not poll the data plane status for the upstream Caddy image", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        await h.service.saveSettings({ image: "caddy:2.11.9-alpine" });
        await h.service.saveRoute(ROUTE_DEFAULTS);
        h.runtime.dataPlane = {
            nodeId: "node",
            version: "0.1.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        expect((await h.service.getStatus("app")).dataPlane).toBeNull();
        expect((await h.service.getOverview()).dataPlane).toBeNull();
    });

    it("surfaces gateway module schema and version mismatches in status and reconcile", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        h.runtime.dataPlane = {
            schemaVersion: 2,
            nodeId: "node",
            version: "0.2.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };

        const overview = await h.service.getOverview();
        expect(overview.dataPlane).toBeNull();
        expect(overview.error).toMatch(/Gateway module config schema version 2 is not compatible/);
        expect(overview.error).toContain(GATEWAY_DEFAULT_IMAGE);
        expect((await h.service.getStatus("app")).error).toMatch(/schema version 2/);
        h.runtime.calls.length = 0;
        await expect(h.service.reconcile()).rejects.toThrow(/Gateway module config schema version 2 is not compatible/);
        // The compatibility check runs before reconcile writes or reloads config.
        expect(h.runtime.calls).not.toContain("writeConfig");
        expect(h.runtime.calls).not.toContain("reload");

        h.runtime.dataPlane = {
            schemaVersion: 1,
            nodeId: "node",
            version: "0.0.9",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        await expect(h.service.reconcile()).rejects.toThrow(
            /Gateway module version 0\.0\.9 is older than the minimum supported version 0\.1\.0/,
        );
        h.runtime.calls.length = 0;
        await expect(h.service.saveRoute({ ...ROUTE_DEFAULTS, id: route.id, hostnames: ["changed.example.com"] })).rejects.toThrow(
            /older than the minimum supported version 0\.1\.0/,
        );
        expect(h.runtime.calls).not.toContain("writeConfig");
        expect(h.runtime.calls).not.toContain("reload");
        h.runtime.calls.length = 0;
        await expect(h.service.saveSettings({ hstsEnabled: false })).rejects.toThrow(/older than the minimum supported version 0\.1\.0/);
        expect(h.runtime.calls).not.toContain("writeConfig");
        expect(h.runtime.calls).not.toContain("reload");

        h.runtime.dataPlane = {
            schemaVersionError: '"2"',
            nodeId: "node",
            version: "0.1.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        expect((await h.service.getOverview()).error).toMatch(/schema version "2" is not compatible/);
        expect((await h.service.getStatus("app")).error).toMatch(/schema version "2" is not compatible/);
        await expect(h.service.reconcile()).rejects.toThrow(/schema version "2" is not compatible/);

        // Older gateway images that do not expose the status endpoint stay usable.
        h.runtime.dataPlane = null;
        await expect(h.service.reconcile()).resolves.toBeUndefined();
    });

    it("fails the startup compatibility check for an incompatible running gateway", async () => {
        const h = createHarness();
        h.runtime.stackPresent = true;
        h.runtime.container = { id: "gw", state: "running", running: true, image: GATEWAY_DEFAULT_IMAGE };
        h.runtime.dataPlane = {
            schemaVersion: 2,
            nodeId: "node",
            version: "0.2.0",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        await h.service.start();
        const overview = await h.service.getOverview();
        expect(overview.error).toMatch(/Gateway module config schema version 2 is not compatible/);
    });

    it("reports schema validation rejection and validates an upgraded image before replacing the container", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.validation = { ok: false, output: "schema_version: unsupported version 1 (want 2)" };
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(
            /Gateway module config schema mismatch.*Set the gateway image to ghcr\.io\/kele23\/impila-gateway:latest/,
        );
        expect(h.runtime.calls).toContain("validate:false");
        expect(h.runtime.stackPresent).toBe(false);

        h.runtime.validation = { ok: true, output: "" };
        await h.service.saveRoute(ROUTE_DEFAULTS);
        expect(h.runtime.container?.image).toBe(GATEWAY_DEFAULT_IMAGE);
        h.runtime.container = {
            ...(h.runtime.container as NonNullable<typeof h.runtime.container>),
            image: "ghcr.io/kele23/impila-gateway:1.4.0",
        };
        h.runtime.calls.length = 0;
        h.runtime.validation = { ok: false, output: "schema_version: unsupported version 1 (want 2)" };
        await expect(h.service.saveSettings({ image: "ghcr.io/kele23/impila-gateway:9.9.9" })).rejects.toThrow(/schema mismatch/);
        // The old running container understands the old schema, so the target image is validated instead.
        expect(h.runtime.calls).toContain("validate:false");
        expect(h.runtime.calls).not.toContain("composeUp");
    });

    it("reports image pull and validation runner failures accurately", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.validation = { ok: false, kind: "image-unavailable", output: "manifest unknown" };
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(/Could not pull the gateway image .*manifest unknown/);
        expect(h.runtime.stackPresent).toBe(false);

        h.runtime.validation = { ok: false, kind: "runtime-error", output: "docker daemon timed out" };
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(
            /Could not validate the gateway configuration with image .*docker daemon timed out/,
        );
        expect(h.runtime.stackPresent).toBe(false);
    });

    it("rolls back the previous gateway image and settings when a replacement module is incompatible", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const root1 = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
        const root2 = "-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----";
        await h.service.saveSettings({ acmeDirectory: "https://ca.home/acme", acmeTrustedRootPem: root1 });
        const cert = makeCert(["app.example.com"]);
        const route = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            tlsMode: "static",
            staticCertificate: { certificatePem: cert.certificatePem, privateKeyPem: cert.privateKeyPem },
        });
        h.runtime.staticFiles.set("legacy-route", {
            certificatePem: cert.certificatePem,
            privateKeyPem: cert.privateKeyPem,
        });
        const previousImage = (await getGatewaySettings(h.settingsFake as unknown as SettingsService)).image;
        h.runtime.dataPlane = {
            schemaVersion: 1,
            nodeId: "node",
            version: "0.0.9",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        h.runtime.calls.length = 0;
        await expect(h.service.saveSettings({ image: "ghcr.io/kele23/impila-gateway:old", acmeTrustedRootPem: root2 })).rejects.toThrow(
            /older than the minimum supported version 0\.1\.0/,
        );
        const restored = await getGatewaySettings(h.settingsFake as unknown as SettingsService);
        expect(restored.image).toBe(previousImage);
        expect(restored.acmeTrustedRootPem).toBe(root1 + "\n");
        expect(h.runtime.container?.image).toBe(previousImage);
        expect(h.runtime.readCompose()).toContain(previousImage);
        expect(h.runtime.acmeRoot).toBe(root1 + "\n");
        expect(h.runtime.staticFiles.has("legacy-route")).toBe(true);
        expect(h.runtime.staticFiles.has(route.id)).toBe(true);
        expect(h.runtime.calls.filter((call) => call === "validate:false")).toHaveLength(1);
        expect(h.runtime.calls.filter((call) => call === "composeUp")).toHaveLength(2);
    });

    it("cleans up compose state when a fresh gateway replacement is incompatible", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        await h.service.saveSettings({ image: "ghcr.io/kele23/impila-gateway:old" });
        h.runtime.dataPlane = {
            schemaVersion: 1,
            nodeId: "node",
            version: "0.0.9",
            ready: true,
            peers: [],
            routes: [],
            activeStreams: 0,
        };
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(/older than the minimum supported version 0\.1\.0/);
        expect(h.runtime.stackPresent).toBe(false);
        expect(h.runtime.compose).toBeNull();
        expect(h.runtime.container?.running).toBe(false);
    });

    it("guards entry routes behind the custom gateway image", async () => {
        const h = createHarness({ entryInfo: entryForAllRoutes });
        h.state.discovery.set("web", webDiscovery());
        await h.service.saveSettings({ image: "caddy:2.11.9-alpine" });
        await expect(h.service.saveRoute(ROUTE_DEFAULTS)).rejects.toThrow(/require the Impila gateway image/);
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.stackPresent).toBe(false);

        const custom = createHarness({ entryInfo: entryForAllRoutes });
        custom.state.discovery.set("web", webDiscovery());
        await custom.service.saveRoute(ROUTE_DEFAULTS);
        await expect(custom.service.saveSettings({ image: "caddy:2.11.9-alpine" })).rejects.toThrow(/keep the custom gateway image/);
        expect((await getGatewaySettings(custom.settingsFake as unknown as SettingsService)).image).toBe(GATEWAY_DEFAULT_IMAGE);

        // Non-entry routes keep working with the upstream image.
        const plain = createHarness();
        plain.state.discovery.set("web", webDiscovery());
        await plain.service.saveSettings({ image: "caddy:2.11.9-alpine" });
        await expect(plain.service.saveRoute(ROUTE_DEFAULTS)).resolves.toMatchObject({ stack: "app" });
    });
});

function fakePeerManager(statuses: Record<string, PeerStatus> = {}) {
    const statusMap = new Map<string, PeerStatus>(Object.entries(statuses));
    const calls: Array<{ nodeId: string; event: string; args: unknown[] }> = [];
    const broadcasts: Array<{ event: string; args: unknown[] }> = [];
    const manager: GatewayPeerTransport = {
        call(nodeId, event, args, _onReply, _timeout) {
            calls.push({ nodeId, event, args });
        },
        broadcast(event, args) {
            broadcasts.push({ event, args });
        },
        getStatus(nodeId) {
            return statusMap.get(nodeId) ?? "online";
        },
    };
    return { manager, statusMap, calls, broadcasts };
}

function addGatewayPeer(
    h: ReturnType<typeof createHarness>,
    nodeId: string,
    options: { name?: string; capabilities?: string[]; descriptor?: boolean } = {},
) {
    const identity = generateNodeKeys();
    const gateway = generateNodeKeys();
    const now = Date.now();
    const credential = issueGatewayCredential({
        nodeId,
        gatewayEdPublicKey: gateway.edPublicKey,
        gatewayXPublicKey: gateway.xPublicKey,
        identityEdPrivateKey: identity.edPrivateKey,
        notBefore: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
    });
    const descriptor = { credential, udpPort: 8443, wsPort: 8444 };
    const capabilities = options.capabilities ?? [PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA];
    new PeerRepository(h.db).insert({
        nodeId,
        name: options.name ?? "Peer " + nodeId,
        url: "http://192.168.68.121:5001",
        edPublicKey: identity.edPublicKey,
        xPublicKey: identity.xPublicKey,
        scopes: JSON.stringify(["read", "write", "admin"]),
        capabilities: JSON.stringify(capabilities),
        gatewayData: options.descriptor === false ? null : JSON.stringify(descriptor),
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
    });
    return { identity, descriptor, credential };
}

function announcementFor(routeId: string, overrides: Partial<GatewayRouteAnnouncement> = {}, healthyTargets = 1): GatewayRouteAnnouncement {
    return {
        id: routeId,
        kind: "stack",
        role: "local",
        stack: "app",
        service: "web",
        targetPort: 3000,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        tlsMode: "none",
        tlsCertRef: null,
        algorithm: "least_conn",
        healthChecks: true,
        healthPath: "/health",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        enabled: true,
        healthyTargets,
        ...overrides,
    };
}

async function waitForGateway(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error("waitForGateway timed out");
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

describe("GatewayService announcements and join flow", () => {
    it("derives shared entries from peer announcements and reports overview data", async () => {
        const peerManager = fakePeerManager();
        const h = createHarness({ peerManager: peerManager.manager });
        h.state.discovery.set("web", webDiscovery());
        addGatewayPeer(h, "node-peer");
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        const localNodeId = h.identity.getIdentity().node_id;

        // One broadcast when the snapshot changes and one when the local descriptor becomes available.
        expect(peerManager.broadcasts).toHaveLength(2);
        expect(peerManager.broadcasts.every((entry) => entry.event === GATEWAY_ANNOUNCE_EVENT)).toBe(true);
        expect(peerManager.broadcasts[1].args[0]).toEqual(peerManager.broadcasts[0].args[0]);
        const localSnapshot = peerManager.broadcasts[0].args[0] as GatewayAnnouncementSnapshot;
        expect(localSnapshot.endpoint).toBe(localNodeId);
        expect(localSnapshot.routes).toEqual([
            expect.objectContaining({
                id: route.id,
                hostnames: ["app.example.com"],
                healthyTargets: 1,
                enabled: true,
            }),
        ]);
        let config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.impila).toBeUndefined();

        expect(
            h.service.receivePeerAnnouncements("node-peer", {
                routes: [announcementFor(route.id, {}, 2)],
                endpoint: "node-peer",
            }),
        ).toEqual({ accepted: 1, stored: true });
        await h.service.reconcile();
        config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["internal-" + route.id]).toBeDefined();
        expect(routeHandlerOf(config, "http-80")).toMatchObject({
            transport: { protocol: "impila_peer", route: route.id },
            upstreams: [{ dial: "impila/local:0" }, { dial: "impila/node-peer:0" }],
            load_balancing: { selection_policy: { policy: "weighted_round_robin", weights: [1, 2] } },
        });
        expect(config.apps.impila.routes).toEqual([{ id: route.id, listen: "127.0.0.1:21000", peers: ["node-peer"] }]);

        h.runtime.dataPlane = {
            nodeId: localNodeId,
            version: "test",
            ready: true,
            peers: [{ nodeId: "node-peer", mode: "quic", state: "connected", activeStreams: 1, lastError: null }],
            routes: [{ id: route.id, activeStreams: 1 }],
            activeStreams: 1,
        };
        const overview = await h.service.getOverview();
        const overviewRoute = overview.routes.find((item) => item.id === route.id);
        expect(overviewRoute?.participants).toEqual([
            expect.objectContaining({
                nodeId: localNodeId,
                isLocal: true,
                online: true,
                capability: true,
                healthyTargets: 1,
                weight: 1,
                hasLocalRow: true,
            }),
            expect.objectContaining({
                nodeId: "node-peer",
                name: "Peer node-peer",
                isLocal: false,
                online: true,
                capability: true,
                healthyTargets: 2,
                weight: 2,
                hasLocalRow: true,
            }),
        ]);
        expect(overview.remoteRoutes).toEqual([
            expect.objectContaining({
                id: route.id,
                peerNodeId: "node-peer",
                peerName: "Peer node-peer",
                eligible: true,
                conflict: false,
                conflictReason: null,
                hasLocalRow: true,
                joinable: false,
                healthyTargets: 2,
            }),
        ]);
        expect(overview.warnings).toEqual([]);
        expect(overview.dataPlane).toEqual(h.runtime.dataPlane);
        const status = await h.service.getStatus("app");
        expect(status.routes[0].participants).toHaveLength(2);
    });

    it("ignores incompatible ingress, keeps port routes local-only and flags conflicts", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        addGatewayPeer(h, "node-peer");
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(route.id, { hostnames: ["other.example.com"] }, 2)],
            endpoint: "node-peer",
        });
        await h.service.reconcile();
        let config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.impila).toBeUndefined();
        expect(config.apps.http.servers["http-80"].routes[0].handle[0].upstreams).toEqual([{ dial: "10.0.0.5:3000" }]);
        let overview = await h.service.getOverview();
        expect(overview.remoteRoutes[0]).toMatchObject({
            conflict: true,
            joinable: false,
            hasLocalRow: true,
        });
        expect(overview.warnings).toEqual([expect.objectContaining({ code: "route-id-conflict", routeId: route.id })]);
        expect(overview.routes[0].participants[1]).toMatchObject({
            nodeId: "node-peer",
            weight: 0,
            healthyTargets: 2,
            hasLocalRow: true,
        });

        const portHarness = createHarness();
        portHarness.state.discovery.set("web", webDiscovery());
        const portRoute = await portHarness.service.saveRoute({
            ...ROUTE_DEFAULTS,
            ingressMode: "port",
            hostnames: [],
            tlsMode: "none",
            listenPort: null,
        });
        expect(portRoute.listenPort).toBe(8000);
        addGatewayPeer(portHarness, "node-peer");
        portHarness.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(portRoute.id, { ingressMode: "port", hostnames: [], listenPort: 8000 }, 2)],
            endpoint: "node-peer",
        });
        await portHarness.service.reconcile();
        config = JSON.parse(portHarness.runtime.config ?? "{}");
        expect(config.apps.impila).toBeUndefined();
        expect(config.apps.http.servers["port-8000"].routes[0].handle[0]).toMatchObject({
            handler: "reverse_proxy",
            upstreams: [{ dial: "10.0.0.5:3000" }],
        });
        expect(config.apps.http.servers["port-8000"].routes[0].handle[0].transport).toBeUndefined();
        overview = await portHarness.service.getOverview();
        expect(overview.remoteRoutes[0]).toMatchObject({
            conflict: true,
            joinable: false,
            hasLocalRow: true,
            ingressMode: "port",
        });
        expect(overview.warnings).toEqual([expect.objectContaining({ code: "route-id-conflict", routeId: portRoute.id })]);
    });

    it("renders static 503 when every participant weight is zero or a local route has no targets", async () => {
        const shared = createHarness();
        shared.state.discovery.set("web", webDiscovery());
        addGatewayPeer(shared, "node-peer");
        const route = await shared.service.saveRoute(ROUTE_DEFAULTS);
        shared.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(route.id, {}, 0)],
            endpoint: "node-peer",
        });
        shared.state.discovery.set("web", { targets: [], networks: [] });
        await shared.service.reconcile();
        const config = JSON.parse(shared.runtime.config ?? "{}");
        expect(config.apps.impila.routes).toEqual([{ id: route.id, listen: "127.0.0.1:21000", peers: ["node-peer"] }]);
        expect(routeHandlerOf(config, "http-80")).toEqual({
            handler: "static_response",
            status_code: 503,
        });

        const localOnly = createHarness();
        await localOnly.service.saveRoute(ROUTE_DEFAULTS);
        const localConfig = JSON.parse(localOnly.runtime.config ?? "{}");
        expect(localConfig.apps.impila).toBeUndefined();
        expect(localConfig.apps.http.servers["http-80"].routes[0].handle[0]).toEqual({
            handler: "static_response",
            status_code: 503,
        });
    });

    it("gates announcements by capability and guards shared routes behind the Impila image", async () => {
        const gated = createHarness();
        gated.state.discovery.set("web", webDiscovery());
        const gatedRoute = await gated.service.saveRoute(ROUTE_DEFAULTS);
        addGatewayPeer(gated, "node-old", { capabilities: [PEER_CAPABILITY_GATEWAY_DATA] });
        expect(
            gated.service.receivePeerAnnouncements("node-old", {
                routes: [announcementFor(gatedRoute.id, {}, 2)],
                endpoint: "node-old",
            }),
        ).toEqual({ accepted: 0, stored: false, reason: "peer-not-eligible" });
        const gatedOverview = await gated.service.getOverview();
        expect(gatedOverview.remoteRoutes).toEqual([]);
        expect(gatedOverview.warnings).toEqual([expect.objectContaining({ code: "peer-missing-capability", peerNodeId: "node-old" })]);

        const guarded = createHarness();
        guarded.state.discovery.set("web", webDiscovery());
        addGatewayPeer(guarded, "node-peer");
        const route = await guarded.service.saveRoute(ROUTE_DEFAULTS);
        await guarded.service.saveSettings({ image: GATEWAY_UPSTREAM_IMAGE });
        guarded.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(route.id, {}, 2)],
            endpoint: "node-peer",
        });
        await expect(guarded.service.saveSettings({ image: GATEWAY_UPSTREAM_IMAGE })).rejects.toThrow(/keep the custom gateway image/);
        await expect(guarded.service.reconcile()).rejects.toThrow(/require the Impila gateway image/);
        const guardedOverview = await guarded.service.getOverview();
        expect(guardedOverview.error).toContain("Shared gateway routes require the Impila gateway image");
    });

    it("joins an announced hostname route by adopting its id and ingress", async () => {
        const peerManager = fakePeerManager();
        const h = createHarness({ peerManager: peerManager.manager });
        h.state.discovery.set("web", webDiscovery());
        h.state.discovery.set("api", apiDiscovery());
        addGatewayPeer(h, "node-peer");
        const routeId = "shared-route-id";
        const announcement = announcementFor(
            routeId,
            {
                hostnames: ["shared.example.com"],
                healthPath: "/ready",
                algorithm: "round_robin",
                healthChecks: false,
            },
            3,
        );
        expect(h.service.receivePeerAnnouncements("node-peer", { routes: [announcement], endpoint: "node-peer" })).toEqual({
            accepted: 1,
            stored: true,
        });

        await expect(h.service.saveRoute({ joinRouteId: "missing-route", stack: "app", service: "api", targetPort: 4000 })).rejects.toThrow(
            /No online peer announces gateway route missing-route/,
        );
        await expect(
            h.service.saveRoute({
                joinRouteId: routeId,
                kind: "endpoint",
                name: "dsh",
                upstreams: ["10.0.0.5:3000"],
            }),
        ).rejects.toThrow(/Endpoint routes cannot join/);
        await expect(
            h.service.saveRoute({
                joinRouteId: routeId,
                stack: "app",
                service: "api",
                targetPort: 4000,
                hostnames: ["other.example.com"],
            }),
        ).rejects.toThrow(/Joined routes adopt hostnames/);
        await expect(
            h.service.saveRoute({
                joinRouteId: routeId,
                stack: "app",
                service: "api",
                targetPort: 4000,
                algorithm: "least_conn",
            }),
        ).rejects.toThrow(/Joined routes adopt algorithm/);

        const joined = await h.service.saveRoute({
            joinRouteId: routeId,
            stack: "app",
            service: "api",
            targetPort: 4000,
            enabled: true,
        });
        expect(joined).toMatchObject({
            id: routeId,
            stack: "app",
            service: "api",
            targetPort: 4000,
            ingressMode: "hostname",
            hostnames: ["shared.example.com"],
            listenPort: null,
            healthPath: "/ready",
            healthChecks: false,
            algorithm: "round_robin",
            tlsMode: "none",
            enabled: true,
        });
        expect(h.repo.list().map((row) => row.id)).toEqual([routeId]);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(routeHandlerOf(config, "internal-" + routeId).upstreams).toEqual([{ dial: "10.0.0.6:4000" }]);
        expect(routeHandlerOf(config, "http-80")).toMatchObject({
            transport: { protocol: "impila_peer", route: routeId },
            upstreams: [{ dial: "impila/local:0" }, { dial: "impila/node-peer:0" }],
            load_balancing: { selection_policy: { policy: "weighted_round_robin", weights: [1, 3] } },
        });
        expect(config.apps.impila.routes).toEqual([{ id: routeId, listen: "127.0.0.1:21000", peers: ["node-peer"] }]);
        const announced = peerManager.broadcasts[peerManager.broadcasts.length - 1].args[0] as GatewayAnnouncementSnapshot;
        expect(announced.routes).toEqual([expect.objectContaining({ id: routeId, hostnames: ["shared.example.com"], healthyTargets: 1 })]);
        await expect(h.service.saveRoute({ joinRouteId: routeId, stack: "app", service: "web", targetPort: 3000 })).rejects.toThrow(
            /already exists/,
        );
    });

    it("joins a backend announcement as an entry route without a local stack", async () => {
        const peerManager = fakePeerManager();
        const h = createHarness({ peerManager: peerManager.manager });
        addGatewayPeer(h, "node-peer");
        const routeId = "remote-service-route";
        const announcement = announcementFor(
            routeId,
            {
                role: "backend",
                stack: "remote",
                service: "web",
                hostnames: ["dsh.example.com"],
                tlsMode: "none",
            },
            2,
        );
        h.service.receivePeerAnnouncements("node-peer", { routes: [announcement], endpoint: "node-peer" });

        const joined = await h.service.saveRoute({
            joinRouteId: routeId,
            role: "entry",
            stack: "remote",
            service: "web",
            targetPort: 3000,
        });
        expect(joined).toMatchObject({ id: routeId, role: "entry", stack: "remote", service: "web", targetPort: 3000 });
        expect(h.state.discoverCalls).toEqual([]);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(routeHandlerOf(config, "http-80")).toMatchObject({
            transport: { protocol: "impila_peer", route: routeId },
            upstreams: [{ dial: "impila/node-peer:0" }],
        });
        const announced = peerManager.broadcasts[peerManager.broadcasts.length - 1].args[0] as GatewayAnnouncementSnapshot;
        expect(announced.routes).toEqual([
            expect.objectContaining({ id: routeId, role: "entry", hostnames: ["dsh.example.com"], healthyTargets: 0 }),
        ]);
        const overview = await h.service.getOverview();
        expect(overview.routes.find((route) => route.id === routeId)).toMatchObject({
            role: "entry",
            targets: [],
            error: null,
        });

        await expect(h.service.saveRoute({ id: routeId, hostnames: ["other.example.com"] })).rejects.toThrow(/mirror/);
        const disabled = await h.service.saveRoute({ id: routeId, enabled: false });
        expect(disabled.enabled).toBe(false);

        // Backend edits propagate: entry settings mirror the latest backend announcement.
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [{ ...announcement, hostnames: ["new.example.com"] }],
            endpoint: "node-peer",
        });
        await h.service.reconcile();
        expect(h.repo.findById(routeId)?.hostnames).toBe(JSON.stringify(["new.example.com"]));
        expect(h.repo.findById(routeId)?.role).toBe("entry");
        const updatedConfig = JSON.parse(h.runtime.config ?? "{}");
        expect(updatedConfig.apps.http.servers["http-80"]).toBeUndefined();
    });

    it("keeps backend routes internal while exposing their targets to entry peers", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        addGatewayPeer(h, "node-peer");
        const backend = await h.service.saveRoute({
            stack: "app",
            service: "web",
            targetPort: 3000,
            role: "backend",
            ingressMode: "hostname",
            hostnames: ["dsh.example.com"],
            tlsMode: "none",
            healthChecks: false,
        });
        const routeId = backend.id;
        expect(backend.role).toBe("backend");
        const backendOverview = await h.service.getOverview();
        expect(backendOverview.routes.find((route) => route.id === routeId)?.targets[0]?.health).toBe("unknown");
        const initial = JSON.parse(h.runtime.config ?? "{}");
        expect(initial.apps.http.servers["http-80"]).toBeUndefined();
        const entryAnnouncement = announcementFor(
            routeId,
            {
                role: "entry",
                stack: "app",
                service: "web",
                hostnames: ["dsh.example.com"],
                tlsMode: "none",
            },
            0,
        );
        h.service.receivePeerAnnouncements("node-peer", { routes: [entryAnnouncement], endpoint: "node-peer" });
        await h.service.reconcile();
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.http.servers["http-80"]).toBeUndefined();
        expect(routeHandlerOf(config, "internal-" + routeId)).toMatchObject({
            upstreams: [{ dial: "10.0.0.5:3000" }],
        });
        expect(config.apps.impila.routes).toEqual([expect.objectContaining({ id: routeId, peers: ["node-peer"] })]);

        // Updating a backend route keeps its immutable role and internal-only config.
        const updated = await h.service.saveRoute({ id: routeId, algorithm: "round_robin" });
        expect(updated.role).toBe("backend");
        expect(h.repo.findById(routeId)?.role).toBe("backend");
        const updatedConfig = JSON.parse(h.runtime.config ?? "{}");
        expect(updatedConfig.apps.http.servers["http-80"]).toBeUndefined();
        expect(updatedConfig.apps.tls?.automation).toBeUndefined();
        expect(updatedConfig.apps.tls?.certificates).toBeUndefined();
        expect(updatedConfig.apps.http.servers["internal-" + routeId]).toBeDefined();
    });

    it("validates publication roles and joined entry inputs", async () => {
        const h = createHarness();
        addGatewayPeer(h, "node-peer");
        await expect(
            h.service.saveRoute({ stack: "app", service: "web", targetPort: 3000, role: "backend", ingressMode: "port" }),
        ).rejects.toThrow(/Backend routes require hostname ingress/);
        await expect(
            h.service.saveRoute({
                stack: "app",
                service: "web",
                targetPort: 3000,
                role: "backend",
                ingressMode: "hostname",
                hostnames: ["dsh.example.com"],
                tlsMode: "static",
                staticCertificate: { certificatePem: "pem", privateKeyPem: "key" },
            }),
        ).rejects.toThrow(/Static TLS certificates are not supported for backend routes/);
        await expect(
            h.service.saveRoute({ stack: "app", service: "web", targetPort: 3000, role: "entry", hostnames: ["dsh.example.com"] }),
        ).rejects.toThrow(/Entry routes are created by joining/);
        const routeId = "remote-route";
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [
                announcementFor(routeId, {
                    role: "backend",
                    stack: "remote",
                    service: "web",
                    hostnames: ["dsh.example.com"],
                    tlsMode: "none",
                }),
            ],
            endpoint: "node-peer",
        });
        await expect(
            h.service.saveRoute({ joinRouteId: routeId, role: "entry", stack: "other", service: "web", targetPort: 3000 }),
        ).rejects.toThrow(/adopt the stack/);
        await expect(
            h.service.saveRoute({ joinRouteId: routeId, role: "entry", stack: "remote", service: "other", targetPort: 3000 }),
        ).rejects.toThrow(/adopt the service/);
        await expect(
            h.service.saveRoute({ joinRouteId: routeId, role: "entry", stack: "remote", service: "web", targetPort: 4000 }),
        ).rejects.toThrow(/adopt the targetPort/);
        await expect(
            h.service.saveRoute({ joinRouteId: routeId, role: "local", stack: "remote", service: "web", targetPort: 3000 }),
        ).rejects.toThrow(/No online peer announces gateway route/);
    });

    it("rejects join conflicts: disagreeing peers, port announcements, local hostname clashes", async () => {
        const portHarness = createHarness();
        addGatewayPeer(portHarness, "node-peer");
        portHarness.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor("port-route", { ingressMode: "port", hostnames: [], listenPort: 8000 }, 1)],
            endpoint: "node-peer",
        });
        await expect(
            portHarness.service.saveRoute({ joinRouteId: "port-route", stack: "app", service: "web", targetPort: 3000 }),
        ).rejects.toThrow(/Only hostname gateway routes can join/);

        const disagreeing = createHarness();
        addGatewayPeer(disagreeing, "node-b");
        addGatewayPeer(disagreeing, "node-c");
        disagreeing.service.receivePeerAnnouncements("node-b", {
            routes: [announcementFor("route-x", { hostnames: ["a.example.com"] }, 1)],
            endpoint: "node-b",
        });
        disagreeing.service.receivePeerAnnouncements("node-c", {
            routes: [announcementFor("route-x", { hostnames: ["b.example.com"] }, 1)],
            endpoint: "node-c",
        });
        await expect(
            disagreeing.service.saveRoute({ joinRouteId: "route-x", stack: "app", service: "web", targetPort: 3000 }),
        ).rejects.toThrow(/announcements for gateway route route-x disagree/);

        const clashing = createHarness();
        clashing.state.discovery.set("web", webDiscovery());
        addGatewayPeer(clashing, "node-peer");
        await clashing.service.saveRoute(ROUTE_DEFAULTS);
        clashing.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor("route-new", { hostnames: ["app.example.com"] }, 2)],
            endpoint: "node-peer",
        });
        await expect(
            clashing.service.saveRoute({ joinRouteId: "route-new", stack: "app", service: "api", targetPort: 4000 }),
        ).rejects.toThrow(/Hostname "app.example.com" is already used/);
    });

    it("re-announces to peers on ready, clears announcements on offline and reconciles debounced changes", async () => {
        const peerManager = fakePeerManager({ "node-peer": "offline" });
        const h = createHarness({ peerManager: peerManager.manager, eventDebounceMs: 5 });
        h.state.discovery.set("web", webDiscovery());
        addGatewayPeer(h, "node-peer");
        await h.service.start();
        try {
            const route = await h.service.saveRoute(ROUTE_DEFAULTS);
            peerManager.calls.length = 0;
            h.service.handlePeerReady("node-peer");
            expect(
                peerManager.calls.some(
                    (call) =>
                        call.nodeId === "node-peer" &&
                        call.event === GATEWAY_ANNOUNCE_EVENT &&
                        (call.args[0] as GatewayAnnouncementSnapshot).routes[0]?.id === route.id,
                ),
            ).toBe(true);

            peerManager.statusMap.set("node-peer", "online");
            expect(
                h.service.receivePeerAnnouncements("node-peer", {
                    routes: [announcementFor(route.id, {}, 2)],
                    endpoint: "node-peer",
                }).stored,
            ).toBe(true);
            await waitForGateway(() => JSON.stringify(JSON.parse(h.runtime.config ?? "{}").apps?.impila ?? null).includes(route.id));

            h.service.handlePeerOffline("node-peer");
            await waitForGateway(() => JSON.parse(h.runtime.config ?? "{}").apps?.impila === undefined);
            expect((await h.service.getOverview()).remoteRoutes).toEqual([]);

            peerManager.statusMap.set("node-peer", "online");
            h.service.receivePeerAnnouncements("node-peer", {
                routes: [announcementFor(route.id, {}, 2)],
                endpoint: "node-peer",
            });
            await waitForGateway(() => JSON.stringify(JSON.parse(h.runtime.config ?? "{}").apps?.impila ?? null).includes(route.id));
            peerManager.calls.length = 0;
            h.service.handlePeerChanged("node-peer");
            expect(peerManager.calls.some((call) => call.event === GATEWAY_ANNOUNCE_EVENT)).toBe(true);

            peerManager.statusMap.set("node-peer", "offline");
            h.service.handlePeerChanged("node-peer");
            await waitForGateway(() => JSON.parse(h.runtime.config ?? "{}").apps?.impila === undefined);
        } finally {
            await h.service.stop();
        }
    });

    it("stores announcements before a peer descriptor arrives and includes them after handlePeerChanged", async () => {
        const peerManager = fakePeerManager();
        const h = createHarness({ peerManager: peerManager.manager, eventDebounceMs: 5 });
        h.state.discovery.set("web", webDiscovery());
        const peer = addGatewayPeer(h, "node-peer", { descriptor: false });
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        expect(
            h.service.receivePeerAnnouncements("node-peer", {
                routes: [announcementFor(route.id, {}, 2)],
                endpoint: "node-peer",
            }),
        ).toEqual({ accepted: 1, stored: true });

        let overview = await h.service.getOverview();
        expect(overview.remoteRoutes).toEqual([expect.objectContaining({ peerNodeId: "node-peer", eligible: false, joinable: false })]);
        expect(overview.routes[0].participants.find((participant) => participant.nodeId === "node-peer")?.weight).toBe(0);

        new PeerRepository(h.db).update("node-peer", {
            gatewayData: JSON.stringify(peer.descriptor),
            updatedAt: new Date().toISOString(),
        });
        peerManager.calls.length = 0;
        h.service.handlePeerChanged("node-peer");
        expect(peerManager.calls.some((call) => call.nodeId === "node-peer" && call.event === GATEWAY_ANNOUNCE_EVENT)).toBe(true);
        await h.service.reconcile();
        expect(JSON.parse(h.runtime.config ?? "{}").apps?.impila?.routes?.[0]?.id).toBe(route.id);

        overview = await h.service.getOverview();
        expect(overview.remoteRoutes[0]).toMatchObject({ peerNodeId: "node-peer", eligible: true, joinable: false });
        expect(overview.routes[0].participants.find((participant) => participant.nodeId === "node-peer")).toMatchObject({
            weight: 2,
            online: true,
            capability: true,
        });
        expect(overview.warnings).toEqual([]);
    });

    it("re-broadcasts the local snapshot when the descriptor changes even if the snapshot is unchanged", async () => {
        const peerManager = fakePeerManager();
        const h = createHarness({ peerManager: peerManager.manager });
        h.state.discovery.set("web", webDiscovery());
        addGatewayPeer(h, "node-peer");
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        expect(peerManager.broadcasts).toHaveLength(2);
        const broadcastSnapshot = peerManager.broadcasts[1].args[0] as GatewayAnnouncementSnapshot;
        expect(broadcastSnapshot.routes[0]?.id).toBe(route.id);
        expect(peerManager.broadcasts[1].args[0]).toEqual(peerManager.broadcasts[0].args[0]);
        peerManager.broadcasts.length = 0;
        await h.service.reconcile();
        expect(peerManager.broadcasts).toEqual([]);
    });

    it("emits the shared certificate store and host-gateway only for the Impila gateway image", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute({
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname",
            hostnames: ["app.example.com"],
        });
        expect(route.tlsMode).toBe("acme");
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.storage).toEqual({
            module: "impila_certstore",
            api_url: "http://host.docker.internal:5001/api/internal/gateway/certstore",
            token: h.identity.getOrCreateGatewayInternalToken(),
            cache_dir: "/data/certmagic",
            request_timeout_ms: 10000,
            lock_ttl_ms: 60000,
        });
        expect(config.apps.tls.disable_storage_check).toBe(true);
        expect(config.apps.tls.disable_storage_clean).toBe(true);
        expect(h.runtime.compose).toContain("host.docker.internal:host-gateway");

        await h.service.saveSettings({ image: GATEWAY_UPSTREAM_IMAGE });
        const upstreamConfig = JSON.parse(h.runtime.config ?? "{}");
        expect(upstreamConfig.storage).toBeUndefined();
        expect(upstreamConfig.apps.tls.disable_storage_check).toBeUndefined();
        expect(upstreamConfig.apps.tls.disable_storage_clean).toBeUndefined();
        expect(upstreamConfig.apps.tls.automation.policies).toHaveLength(1);
        expect(h.runtime.compose ?? "").not.toContain("host.docker.internal");
    });

    it("saves, validates, switches and deletes static TLS routes with certificate store files", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const cert = makeCert(["app.example.com"]);
        const route = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            tlsMode: "static",
            staticCertificate: { certificatePem: cert.certificatePem, privateKeyPem: cert.privateKeyPem },
        });
        expect(route.tlsMode).toBe("static");
        expect(route.tlsCertRef).toBe(route.id);
        const stored = await h.certStore.loadStaticCertificate(route.id);
        expect(stored?.certificatePem).toContain("BEGIN CERTIFICATE");
        expect(stored?.privateKeyPem).toContain("PRIVATE KEY");
        expect(h.runtime.staticFiles.get(route.id)?.certificatePem).toContain("BEGIN CERTIFICATE");
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps.tls.certificates.load_files).toEqual([
            { certificate: "/etc/caddy/static/" + route.id + ".crt", key: "/etc/caddy/static/" + route.id + ".key" },
        ]);
        expect(config.apps.tls.disable_storage_check).toBe(true);
        expect(config.apps.tls.disable_storage_clean).toBe(true);
        expect(config.apps.http.servers["https-443"].routes[0].match).toEqual([{ host: ["app.example.com"] }]);
        expect(h.runtime.compose).toContain("host.docker.internal:host-gateway");

        const wrongHost = makeCert(["other.example.com"]);
        await expect(
            h.service.saveRoute({
                ...ROUTE_DEFAULTS,
                id: route.id,
                tlsMode: "static",
                staticCertificate: { certificatePem: wrongHost.certificatePem, privateKeyPem: wrongHost.privateKeyPem },
            }),
        ).rejects.toThrow(/does not cover/);
        await expect(
            h.service.saveRoute({
                ...ROUTE_DEFAULTS,
                id: route.id,
                tlsMode: "static",
                staticCertificate: { certificatePem: cert.certificatePem, privateKeyPem: wrongHost.privateKeyPem },
            }),
        ).rejects.toThrow(/does not match/);
        await expect(
            h.service.saveRoute({
                ...ROUTE_DEFAULTS,
                service: "api",
                targetPort: 4000,
                hostnames: ["missing.example.com"],
                tlsMode: "static",
            }),
        ).rejects.toThrow(/staticCertificate is required/);
        await expect(
            h.service.saveRoute({ ...ROUTE_DEFAULTS, id: route.id, ingressMode: "port", hostnames: [], tlsMode: "static" }),
        ).rejects.toThrow(/Port ingress supports only/);
        await expect(
            h.service.saveRoute({
                ...ROUTE_DEFAULTS,
                id: route.id,
                tlsMode: "none",
                staticCertificate: { certificatePem: cert.certificatePem, privateKeyPem: cert.privateKeyPem },
            }),
        ).rejects.toThrow(/requires tlsMode static/);

        const switched = await h.service.saveRoute({ ...ROUTE_DEFAULTS, id: route.id, tlsMode: "acme" });
        expect(switched.tlsMode).toBe("acme");
        expect(switched.tlsCertRef).toBeNull();
        expect(await h.certStore.loadStaticCertificate(route.id)).toBeNull();
        expect(h.runtime.staticFiles.has(route.id)).toBe(false);

        const secondCert = makeCert(["api.example.com"]);
        const second = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            service: "api",
            targetPort: 4000,
            hostnames: ["api.example.com"],
            tlsMode: "static",
            staticCertificate: { certificatePem: secondCert.certificatePem, privateKeyPem: secondCert.privateKeyPem },
        });
        expect(h.runtime.staticFiles.has(second.id)).toBe(true);
        await h.service.deleteRoute(second.id, "app");
        expect(await h.certStore.loadStaticCertificate(second.id)).toBeNull();
        expect(h.runtime.staticFiles.has(second.id)).toBe(false);
    });

    it("reports ACME and static certificate inventory and expiry warnings in the overview", async () => {
        const h = createHarness();
        const cert = makeCert(["app.example.com"]);
        await h.certStore.store("certificates/issuer/app.example.com/app.example.com.crt", Buffer.from(cert.certificatePem));
        await h.certStore.store("certificates/issuer/bad.example.com/bad.example.com.crt", Buffer.from("corrupt"));
        await h.certStore.saveStaticCertificate("route-demo", cert.certificatePem, cert.privateKeyPem);
        const overview = await h.service.getOverview();
        expect(overview.certificates).toHaveLength(2);
        expect(overview.certificates.map((entry) => entry.source).sort()).toEqual(["acme", "static"]);
        const localNodeId = h.identity.getLocalInfo().nodeId;
        for (const entry of overview.certificates) {
            expect(entry.hostnames).toEqual(["app.example.com"]);
            expect(entry.holders).toEqual([localNodeId]);
            expect(entry.shared).toBe(false);
            expect(Number.isFinite(Date.parse(entry.notBefore))).toBe(true);
            expect(Number.isFinite(Date.parse(entry.notAfter))).toBe(true);
        }
        expect(overview.warnings).toEqual([]);

        const short = makeCert(["short.example.com"], 1);
        await h.certStore.store("certificates/issuer/short.example.com/short.example.com.crt", Buffer.from(short.certificatePem));
        const withShort = await h.service.getOverview();
        expect(withShort.certificates).toHaveLength(3);
        // A 1-day certificate only enters the expiring window (20% of lifetime) near its end.
        expect(withShort.warnings).toEqual([]);
    });
});

function moveSpec(overrides: Record<string, unknown> = {}) {
    return {
        id: "route-move",
        role: "local",
        stack: "app",
        service: "web",
        targetPort: 3000,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        healthChecks: true,
        healthPath: "/health",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "none",
        tlsCertRef: null,
        ...overrides,
    };
}

describe("GatewayService gateway-aware move primitives", () => {
    it("retracts routes, updates announcements, restores them and removes retracted rows after a move", async () => {
        const peerManager = fakePeerManager({ "node-peer": "online" });
        const h = createHarness({ peerManager: peerManager.manager });
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        addGatewayPeer(h, "node-peer");
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(route.id, {}, 2)],
            endpoint: "node-peer",
        });
        await h.service.reconcile();
        expect(h.service.getEnabledStackRoutes("app").map((entry) => entry.id)).toEqual([route.id]);

        const suspended = await h.service.suspendStackRoutesForMove("app");
        expect(suspended).toHaveLength(1);
        expect(suspended[0].route).toMatchObject({ id: route.id, enabled: true, stack: "app", service: "web" });
        expect(Boolean(h.repo.findById(route.id)?.enabled)).toBe(false);
        const retracted = JSON.parse(h.runtime.config ?? "{}");
        expect(retracted.apps.http.servers["http-80"]).toBeUndefined();
        const retractBroadcast = peerManager.broadcasts[peerManager.broadcasts.length - 1]?.args[0] as GatewayAnnouncementSnapshot;
        expect(retractBroadcast.routes).toEqual([]);

        await h.service.restoreSuspendedRoutes(suspended);
        expect(Boolean(h.repo.findById(route.id)?.enabled)).toBe(true);
        const restored = JSON.parse(h.runtime.config ?? "{}");
        expect(routeHandlerOf(restored, "http-80")).toMatchObject({ handler: "reverse_proxy" });
        const restoreBroadcast = peerManager.broadcasts[peerManager.broadcasts.length - 1]?.args[0] as GatewayAnnouncementSnapshot;
        expect(restoreBroadcast.routes).toEqual([expect.objectContaining({ id: route.id, healthyTargets: 1 })]);

        await h.service.suspendStackRoutesForMove("app");
        const removed = await h.service.removeStackRoutesAfterMove("app");
        expect(removed).toEqual([route.id]);
        expect(h.repo.list()).toEqual([]);
        const cleaned = JSON.parse(h.runtime.config ?? "{}");
        expect(cleaned.apps.http.servers).toEqual({});
        const cleanupBroadcast = peerManager.broadcasts[peerManager.broadcasts.length - 1]?.args[0] as GatewayAnnouncementSnapshot;
        expect(cleanupBroadcast.routes).toEqual([]);
    });

    it("collects live replica and alternative healthy target facts without desired-state fallback", async () => {
        const h = createHarness();
        h.state.discovery.set("web", {
            targets: [target("10.0.0.5:3000", "app_default"), target("10.0.0.7:3000", "app_default")],
            networks: ["app_default"],
        });
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        addGatewayPeer(h, "node-peer");
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [announcementFor(route.id, {}, 2)],
            endpoint: "node-peer",
        });
        const facts = await h.service.collectMovePlacementFacts("app", ["web", "api"], [route]);
        expect(facts.web).toEqual({ replicas: 2, alternativeHealthyTargets: 2 });
        expect(facts.api).toEqual({ replicas: 0, alternativeHealthyTargets: 0 });
    });

    it("waits for in-flight requests to drain and fails closed on timeout or missing signals", async () => {
        const h = createHarness();
        h.runtime.inflight = new Map([["route-1", 1]]);
        const waiting = h.service.waitForRouteDrain(["route-1"], { timeoutMs: 200, pollMs: 5, quietMs: 5 });
        setTimeout(() => {
            h.runtime.inflight = new Map();
        }, 15);
        const drained = await waiting;
        expect(drained).toMatchObject({ drained: true, timedOut: false, remainingRequests: 0, remainingStreams: 0 });
        expect(drained.waitedMs).toBeGreaterThanOrEqual(5);

        h.runtime.inflight = new Map([["route-1", 2]]);
        const timedOut = await h.service.waitForRouteDrain(["route-1"], { timeoutMs: 20, pollMs: 5, quietMs: 1 });
        expect(timedOut).toMatchObject({ drained: false, timedOut: true, remainingRequests: 2 });
        expect(timedOut.reason).toMatch(/Timed out after 20ms/);

        h.runtime.inflight = null;
        h.runtime.dataPlane = null;
        const unavailable = await h.service.waitForRouteDrain(["route-1"], { timeoutMs: 20, pollMs: 5, quietMs: 1 });
        expect(unavailable).toMatchObject({ drained: false, timedOut: false });
        expect(unavailable.reason).toMatch(/in-flight request status is unavailable/);

        // A responding data-plane status without the in-flight endpoint is not a drain signal.
        h.runtime.dataPlane = {
            nodeId: "node-a",
            version: "test",
            ready: true,
            peers: [],
            routes: [{ id: "route-1", activeStreams: 0 }],
            activeStreams: 0,
        };
        const dataPlaneOnly = await h.service.waitForRouteDrain(["route-1"], { timeoutMs: 20, pollMs: 5, quietMs: 1 });
        expect(dataPlaneOnly).toMatchObject({ drained: false, timedOut: false });
        expect(dataPlaneOnly.reason).toMatch(/in-flight request status is unavailable/);

        // Losing the in-flight signal mid-wait aborts instead of proceeding with zero counts.
        h.runtime.inflight = new Map([["route-1", 1]]);
        const losingSignal = h.service.waitForRouteDrain(["route-1"], { timeoutMs: 150, pollMs: 5, quietMs: 1 });
        setTimeout(() => {
            h.runtime.inflight = null;
        }, 15);
        const lost = await losingSignal;
        expect(lost).toMatchObject({ drained: false, timedOut: false });
        expect(lost.reason).toMatch(/in-flight request status is unavailable/);
        expect(lost.waitedMs).toBeLessThan(150);
    });

    it("reports stack gateway traffic for auto-sleep and fails closed on missing signals", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const route = await h.service.saveRoute(ROUTE_DEFAULTS);
        const dataPlane: GatewayDataPlaneStatus = {
            nodeId: "node-a",
            version: "test",
            ready: true,
            peers: [],
            routes: [{ id: route.id, activeStreams: 2 }],
            activeStreams: 2,
        };
        h.runtime.dataPlane = dataPlane;
        h.runtime.inflight = new Map([[route.id, 3]]);
        h.runtime.counters.set("10.0.0.5:3000", { requests: 9, fails: 0 });
        await expect(h.service.getStackTraffic("app")).resolves.toMatchObject({
            routed: true,
            routes: [route.id],
            activeRequests: 3,
            activeStreams: 2,
            requests: 9,
            available: true,
            reason: null,
        });
        await expect(h.service.getStackTraffic("other")).resolves.toMatchObject({
            routed: false,
            routes: [],
            requests: 0,
            available: true,
        });

        h.runtime.inflight = null;
        const noInflight = await h.service.getStackTraffic("app");
        expect(noInflight).toMatchObject({ available: false });
        expect(noInflight.reason).toMatch(/in-flight request counts are unavailable/);

        h.runtime.inflight = new Map([[route.id, 0]]);
        h.runtime.dataPlane = null;
        const noDataPlane = await h.service.getStackTraffic("app");
        expect(noDataPlane).toMatchObject({ available: false });
        expect(noDataPlane.reason).toMatch(/data-plane stream status is unavailable/);

        h.runtime.dataPlane = dataPlane;
        h.runtime.counters.clear();
        const noCounters = await h.service.getStackTraffic("app");
        expect(noCounters).toMatchObject({ available: false, requests: null });
        expect(noCounters.reason).toMatch(/request counter unavailable/);
    });

    it("deploys a moved route disabled-first and enables it only after the destination health gate", async () => {
        const peerManager = fakePeerManager({ "node-peer": "online" });
        const h = createHarness({ peerManager: peerManager.manager });
        h.state.discovery.set("web", webDiscovery());
        h.runtime.probeHealth = "healthy";
        addGatewayPeer(h, "node-peer");
        h.service.receivePeerAnnouncements("node-peer", {
            routes: [
                announcementFor("route-move", {
                    stack: "app",
                    service: "web",
                    hostnames: ["app.example.com"],
                }),
            ],
            endpoint: "node-peer",
        });
        await h.service.reconcile();
        const result = await h.service.activateMovedRoute("app", { route: moveSpec() });
        expect(result.route).toMatchObject({ id: "route-move", enabled: true, role: "local", stack: "app", service: "web" });
        expect(result.health).toMatchObject({ healthy: true });
        expect(h.repo.list().map((row) => row.id)).toEqual(["route-move"]);
        expect(h.runtime.probes).toEqual(["10.0.0.5:3000/health"]);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(routeHandlerOf(config, "http-80")).toMatchObject({ handler: "reverse_proxy" });
        expect(config.apps.http.servers["http-80"].routes[0].handle[0]).toEqual({
            handler: "impila_inflight",
            route_id: "route-move",
        });
        const announced = peerManager.broadcasts[peerManager.broadcasts.length - 1]?.args[0] as GatewayAnnouncementSnapshot;
        expect(announced.routes).toEqual([expect.objectContaining({ id: "route-move", healthyTargets: 1 })]);
    });

    it("rolls back a moved route when the destination health gate fails", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.probeHealth = "unhealthy";
        await expect(
            h.service.activateMovedRoute("app", { route: moveSpec({ id: "route-fail" }) }, { timeoutMs: 10, pollMs: 3 }),
        ).rejects.toThrow(/Gateway health gate failed for moved route route-fail on stack app/);
        expect(h.repo.list()).toEqual([]);
        const config = JSON.parse(h.runtime.config ?? "{}");
        expect(config.apps?.http?.servers?.["http-80"]).toBeUndefined();
        expect(h.runtime.probes.length).toBeGreaterThan(0);
    });

    it("carries static TLS material on suspend, prunes source files, and keeps the shared cert for the destination", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        h.runtime.probeHealth = "healthy";
        const cert = makeCert(["app.example.com"]);
        const route = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            tlsMode: "static",
            staticCertificate: cert,
        });
        expect(h.runtime.staticFiles.has(route.id)).toBe(true);
        expect(await h.certStore.loadStaticCertificate(route.id)).not.toBeNull();

        const suspended = await h.service.suspendStackRoutesForMove("app");
        expect(suspended).toHaveLength(1);
        expect(suspended[0].staticCertificate).toEqual({
            certificatePem: cert.certificatePem.trim() + "\n",
            privateKeyPem: cert.privateKeyPem.trim() + "\n",
        });

        const removed = await h.service.removeStackRoutesAfterMove("app", { preserveStaticCertificates: true });
        expect(removed).toEqual([route.id]);
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.staticFiles.has(route.id)).toBe(false);
        expect(await h.certStore.loadStaticCertificate(route.id)).not.toBeNull();

        const destination = await h.service.activateMovedRoute("app", {
            route: moveSpec({
                id: route.id,
                tlsMode: "static",
                tlsCertRef: route.id,
                staticCertificate: cert,
            }),
        });
        expect(destination.route).toMatchObject({
            id: route.id,
            enabled: true,
            tlsMode: "static",
            tlsCertRef: route.id,
        });
        expect(h.runtime.staticFiles.has(route.id)).toBe(true);
        expect(await h.certStore.loadStaticCertificate(route.id)).not.toBeNull();
    });

    it("deletes static certificate store entries on ordinary route cleanup", async () => {
        const h = createHarness();
        h.state.discovery.set("web", webDiscovery());
        const cert = makeCert(["app.example.com"]);
        const route = await h.service.saveRoute({
            ...ROUTE_DEFAULTS,
            tlsMode: "static",
            staticCertificate: cert,
        });
        expect(h.runtime.staticFiles.has(route.id)).toBe(true);
        await h.service.removeStackRoutesAfterMove("app");
        expect(h.repo.list()).toEqual([]);
        expect(h.runtime.staticFiles.has(route.id)).toBe(false);
        expect(await h.certStore.loadStaticCertificate(route.id)).toBeNull();
    });

    it("enforces one overall health-gate deadline across sequential target probes", async () => {
        const h = createHarness();
        h.state.discovery.set("web", {
            targets: [
                target("10.0.0.5:3000", "app_default"),
                target("10.0.0.6:3000", "app_default"),
                target("10.0.0.7:3000", "app_default"),
            ],
            networks: ["app_default"],
        });
        h.runtime.probeHealth = "healthy";
        h.runtime.probeDelayMs = 30;
        const started = Date.now();
        await expect(
            h.service.activateMovedRoute("app", { route: moveSpec({ id: "route-slow" }) }, { timeoutMs: 40, pollMs: 5 }),
        ).rejects.toThrow(/Gateway health gate failed/);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(h.runtime.probes.length).toBeLessThan(3);
        expect(h.repo.list()).toEqual([]);
    });

    it("clamps oversized peer health-gate timeout inputs", async () => {
        let now = 1_000_000;
        const h = createHarness({
            now: () => {
                now += 1_000_000;
                return now;
            },
        });
        h.state.discovery.set("web", webDiscovery());
        h.runtime.probeHealth = "unhealthy";
        const started = Date.now();
        await expect(
            h.service.activateMovedRoute("app", {
                route: moveSpec({ id: "route-clamp" }),
                timeoutMs: 10_000_000,
                pollMs: 10_000_000,
            }),
        ).rejects.toThrow(/health gate deadline 30000ms exceeded/);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(h.repo.list()).toEqual([]);
    });

    it("clamps oversized peer health-gate poll intervals", async () => {
        vi.useFakeTimers();
        try {
            const h = createHarness();
            h.state.discovery.set("web", webDiscovery());
            h.runtime.probeHealth = "unhealthy";
            const promise = h.service.activateMovedRoute("app", {
                route: moveSpec({ id: "route-poll" }),
                timeoutMs: 20_000,
                pollMs: 10_000_000,
            });
            const rejection = expect(promise).rejects.toThrow(/Gateway health gate failed/);
            await vi.advanceTimersByTimeAsync(5_000);
            expect(h.runtime.probes.length).toBeGreaterThanOrEqual(2);
            await vi.advanceTimersByTimeAsync(15_000);
            await rejection;
            expect(h.repo.list()).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});
