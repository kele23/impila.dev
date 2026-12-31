import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findIngressConflicts, type PortBinding, type PortInventoryEntry } from "../../common/ports";
import { RUNNING, UNKNOWN } from "../../common/util-common";
import { Database } from "../db/database";
import { PortInventoryCacheRepository, type PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { runCommand } from "./commands";
import { collectHostListeners } from "./host-listeners";
import {
    applyPortRemapToBindings,
    describeActiveConflicts,
    extractComposePortBindings,
    findStackPortConflicts,
    getLocalPortInventory,
    getNodePortInventory,
    getOpsPorts,
    PORT_INVENTORY_PERSIST_MAX_NODES,
    PORT_INVENTORY_PERSIST_TTL_MS,
    previewMoveStackPorts,
    validatePortRemap,
} from "./port-inventory";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));
vi.mock("./host-listeners", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./host-listeners")>();
    return { ...actual, collectHostListeners: vi.fn() };
});

const runCommandMock = vi.mocked(runCommand);
const collectHostListenersMock = vi.mocked(collectHostListeners);
const tempDirs: string[] = [];

beforeEach(() => {
    runCommandMock.mockReset();
    collectHostListenersMock.mockReset();
    collectHostListenersMock.mockResolvedValue({ listeners: [], failed: false });
});

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
    delete process.env.IMPILA_TEST_PROCESS_PORT;
    delete process.env.IMPILA_TEST_PRIORITY;
});

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-ports-"));
    tempDirs.push(dir);
    return dir;
}

function peerRow(nodeId: string, name: string, scopes: string[] = ["read", "write", "admin"], capabilities: string[] = []): PeerRow {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id: 1,
        node_id: nodeId,
        name,
        url: "http://" + nodeId + ":5001",
        addresses: "[]",
        ed_public_key: "ed",
        x_public_key: "x",
        scopes: JSON.stringify(scopes),
        remote_version: null,
        remote_name: name,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(capabilities),
        gateway_data: null,
        created_at: now,
        updated_at: now,
    };
}

interface FakeStack {
    name: string;
    path: string;
    status: number;
    isManagedByDockge: boolean;
    getComposeOptions: () => string[];
}

function makeStack(name: string, stackPath: string, status = UNKNOWN): FakeStack {
    return {
        name,
        path: stackPath,
        status,
        isManagedByDockge: true,
        getComposeOptions: () => ["compose", "config", "--format", "json"],
    };
}

type PeerHandler = (nodeId: string, event: string, args: unknown[]) => Promise<Record<string, unknown>>;

const unexpectedPeerHandler: PeerHandler = async () => ({ ok: false, msg: "unexpected event" });

function makeHarness(
    options: {
        stacksDir?: string;
        stacks?: FakeStack[];
        peers?: PeerRow[];
        statuses?: Record<string, string>;
        gatewayRoutes?: unknown[];
        portInventoryCache?: PortInventoryCacheRepository;
    } = {},
) {
    const stacksDir = options.stacksDir ?? "/virtual/stacks";
    const stacks = new Map<string, FakeStack>();
    for (const stack of options.stacks ?? []) {
        stacks.set(stack.name, stack);
    }
    const rows = new Map<string, PeerRow>();
    for (const row of options.peers ?? []) {
        rows.set(row.node_id, row);
    }
    const statuses = new Map<string, string>(Object.entries(options.statuses ?? {}));
    const events: Array<{ nodeId: string; event: string; args: unknown[] }> = [];
    let peerHandler: PeerHandler = unexpectedPeerHandler;
    const runtime = {
        config: { stacksDir },
        nodeIdentity: {
            getLocalInfo: () => ({ nodeId: "node-a", name: "Node A", url: null, fingerprint: "fp" }),
        },
        stackService: {
            getStackList: vi.fn(async () => stacks),
        },
        peers: {
            get: (nodeId: string) => rows.get(nodeId),
            list: () => Array.from(rows.values()),
        },
        peerManager: {
            hasPeer: (nodeId: string) => rows.has(nodeId),
            getStatus: (nodeId: string) => statuses.get(nodeId) ?? "offline",
            call: vi.fn((nodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
                events.push({ nodeId, event, args });
                void peerHandler(nodeId, event, args).then((reply) => onReply([reply]));
            }),
        },
        gatewayRoutes: {
            list: () => options.gatewayRoutes ?? [],
        },
        portInventoryCache: options.portInventoryCache,
        authz: {
            requireStackAccess: vi.fn(),
            getStackTags: vi.fn(() => ["media"]),
            requireStackCreate: vi.fn(),
            findActiveUser: vi.fn((userId: number) => ({ id: userId, username: "user", role: "user" })),
            canViewStack: vi.fn((_user: unknown, _endpoint: string, _stackName: string) => true),
        },
    };
    return {
        runtime,
        typed: runtime as unknown as Runtime,
        stacksDir,
        stacks,
        rows,
        statuses,
        events,
        setPeerHandler(handler: PeerHandler) {
            peerHandler = handler;
        },
    };
}

function composeResult(config: unknown) {
    return { stdout: JSON.stringify(config), stderr: "", code: 0, signal: null };
}

function failedResult(stderr = "docker unavailable") {
    return { stdout: "", stderr, code: 1, signal: null };
}

function psResult(containers: Array<{ project: string; service: string; ports: string; state?: string; workingDir?: string } | string>) {
    const lines = containers.map((container) =>
        typeof container === "string"
            ? container
            : JSON.stringify({
                  Labels:
                      "com.docker.compose.project=" +
                      container.project +
                      ",com.docker.compose.service=" +
                      container.service +
                      (container.workingDir ? ",com.docker.compose.project.working_dir=" + container.workingDir : ""),
                  Ports: container.ports,
                  State: container.state ?? "running",
              }),
    );
    return { stdout: lines.join("\n"), stderr: "", code: 0, signal: null };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

function inventoryEntry(stackName: string, hostPort: string, running: boolean, service = "app"): PortInventoryEntry {
    const [startText, endText] = hostPort.split("-");
    return {
        stackName,
        service,
        protocol: "tcp",
        hostIp: null,
        hostStart: Number(startText),
        hostEnd: Number(endText ?? startText),
        hostPort,
        running,
    };
}

describe("getLocalPortInventory", () => {
    it("derives bindings and running state from docker compose config", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const api = makeStack("api", "/virtual/stacks/api", UNKNOWN);
        const harness = makeHarness({ stacks: [web, api] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            expect(args[0]).toBe("compose");
            if (options?.cwd === web.path) {
                return composeResult({
                    services: {
                        app: {
                            expose: ["9999"],
                            ports: [
                                { target: 80, published: "8080", protocol: "tcp", host_ip: "127.0.0.1" },
                                "9090:90/udp",
                                { target: 3000 },
                            ],
                        },
                        worker: { ports: ["80"] },
                    },
                });
            }
            if (options?.cwd === api.path) {
                return composeResult({ services: { db: { ports: [{ target: 5432, published: "5432" }] } } });
            }
            return failedResult("unexpected cwd");
        });

        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.nodeId).toBe("node-a");
        expect(snapshot.warnings).toEqual([]);
        expect(snapshot.entries).toEqual([
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: "127.0.0.1",
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
                containerStart: 80,
                containerEnd: 80,
                running: true,
            },
            {
                stackName: "web",
                service: "app",
                protocol: "udp",
                hostIp: null,
                hostStart: 9090,
                hostEnd: 9090,
                hostPort: "9090",
                containerStart: 90,
                containerEnd: 90,
                running: true,
            },
            {
                stackName: "api",
                service: "db",
                protocol: "tcp",
                hostIp: null,
                hostStart: 5432,
                hostEnd: 5432,
                hostPort: "5432",
                containerStart: 5432,
                containerEnd: 5432,
                running: false,
            },
        ]);
        expect(runCommandMock).toHaveBeenCalledTimes(3);
    });

    it("falls back to the compose YAML with env expansion and warns on unresolved or malformed entries", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(webDir, { recursive: true });
        fs.writeFileSync(path.join(stacksDir, "global.env"), "GLOBAL_PORT=7000\nSHARED=7100\n");
        fs.writeFileSync(path.join(webDir, ".env"), "STACK_PORT=7200\nSHARED=7201\n");
        fs.writeFileSync(
            path.join(webDir, "compose.yaml"),
            [
                "services:",
                "  web:",
                "    image: nginx",
                "    expose:",
                '      - "9999"',
                "    ports:",
                '      - "${STACK_PORT}:80"',
                '      - "${SHARED}:81"',
                '      - "${GLOBAL_PORT}:82"',
                '      - "${DEFAULTED:-7300}:83"',
                '      - "${IMPILA_TEST_PROCESS_PORT}:84"',
                '      - "${MISSING_PORT}:85"',
                '      - "8080-8082:80-82/tcp"',
                '      - "127.0.0.1:8443:443"',
                '      - "[::1]:9000:9000/udp"',
                '      - "53"',
                '      - "invalid-port"',
                "  long:",
                "    ports:",
                "      - target: 80",
                '        published: "${LONG_PORT}"',
                "",
            ].join("\n"),
        );
        process.env.IMPILA_TEST_PROCESS_PORT = "7400";
        const harness = makeHarness({
            stacksDir,
            stacks: [makeStack("web", webDir, RUNNING)],
        });
        runCommandMock.mockImplementation(async (_file, args) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            return failedResult();
        });

        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => [entry.service, entry.hostPort, entry.protocol, entry.hostIp])).toEqual([
            ["web", "7200", "tcp", null],
            ["web", "7201", "tcp", null],
            ["web", "7000", "tcp", null],
            ["web", "7300", "tcp", null],
            ["web", "7400", "tcp", null],
            ["web", "8080-8082", "tcp", null],
            ["web", "8443", "tcp", "127.0.0.1"],
            ["web", "9000", "udp", "::1"],
        ]);
        expect(snapshot.entries.every((entry) => entry.running === true && entry.stackName === "web")).toBe(true);
        const messages = snapshot.warnings.map((warning) => warning.message).join("\n");
        expect(messages).toMatch(/unresolved variable.*MISSING_PORT/);
        expect(messages).toMatch(/unresolved variable.*LONG_PORT/);
        expect(messages).toMatch(/malformed port mapping.*invalid-port/);
        expect(snapshot.warnings.every((warning) => warning.stackName === "web")).toBe(true);
    });

    it("never fails the node inventory when one stack fails and truncates at 1000 bindings", async () => {
        const broken = makeStack("broken", "/virtual/stacks/broken", UNKNOWN);
        const huge = makeStack("huge", "/virtual/stacks/huge", RUNNING);
        const harness = makeHarness({ stacksDir: "/virtual/stacks", stacks: [broken, huge] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === broken.path) {
                throw new Error("spawn failed");
            }
            if (options?.cwd === huge.path) {
                const ports = Array.from({ length: 1005 }, (_value, index) => ({
                    target: 80,
                    published: String(index + 1),
                }));
                return composeResult({ services: { app: { ports } } });
            }
            return failedResult();
        });

        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toHaveLength(1000);
        expect(snapshot.entries[0]).toMatchObject({ stackName: "huge", hostPort: "1", running: true });
        expect(snapshot.warnings.some((warning) => warning.stackName === "huge" && /truncated at 1000/.test(warning.message))).toBe(true);
        expect(snapshot.warnings.some((warning) => warning.stackName === "broken" && /No compose file found/.test(warning.message))).toBe(
            true,
        );
    });

    it("adds host-process listeners that no running stack owns", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        collectHostListenersMock.mockResolvedValue({
            listeners: [
                { protocol: "tcp", hostIp: null, port: 80 },
                { protocol: "tcp", hostIp: null, port: 8080 },
                { protocol: "udp", hostIp: null, port: 5353 },
            ],
            failed: false,
        });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: [{ target: 80, published: "8080" }] } } });
            }
            return failedResult();
        });

        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => [entry.stackName, entry.service, entry.protocol, entry.hostPort])).toEqual([
            ["web", "app", "tcp", "8080"],
            ["host", "listener", "tcp", "80"],
            ["host", "listener", "udp", "5353"],
        ]);
        expect(snapshot.entries[1]).toMatchObject({ running: true, declared: false, observed: true, hostListener: true });
        expect(snapshot.warnings).toEqual([]);
    });

    it("warns when host listener discovery fails but keeps the stack inventory", async () => {
        const harness = makeHarness();
        collectHostListenersMock.mockResolvedValue({ listeners: [], failed: true });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toEqual([]);
        expect(snapshot.warnings).toEqual([
            { stackName: "", message: "Host listening port discovery failed; host services may be missing from this inventory." },
        ]);
    });
});

describe("live port discovery and ingress inventory", () => {
    it("marks matching declared bindings observed and appends deduped live-only bindings", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([
                    {
                        project: "web",
                        service: "app",
                        ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:8081->81/tcp, 127.0.0.1:8083->83/tcp, 0.0.0.0:9999->99/tcp, [::]:9999->99/tcp",
                    },
                    { project: "web", service: "sidecar", ports: "0.0.0.0:8888->88/tcp" },
                    { project: "other", service: "api", ports: "0.0.0.0:7777->77/tcp" },
                ]);
            }
            if (options?.cwd === web.path) {
                return composeResult({
                    services: {
                        app: {
                            ports: [
                                { target: 80, published: "8080", protocol: "tcp" },
                                { target: 81, published: "8081", protocol: "tcp", host_ip: "127.0.0.1" },
                                { target: 82, published: "8082", protocol: "tcp" },
                                { target: 83, published: "8083", protocol: "tcp" },
                            ],
                        },
                    },
                });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toEqual([
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
                containerStart: 80,
                containerEnd: 80,
                running: true,
                observed: true,
            },
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: "127.0.0.1",
                hostStart: 8081,
                hostEnd: 8081,
                hostPort: "8081",
                containerStart: 81,
                containerEnd: 81,
                running: true,
                observed: true,
            },
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8082,
                hostEnd: 8082,
                hostPort: "8082",
                containerStart: 82,
                containerEnd: 82,
                running: true,
            },
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8083,
                hostEnd: 8083,
                hostPort: "8083",
                containerStart: 83,
                containerEnd: 83,
                running: true,
                observed: true,
            },
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 9999,
                hostEnd: 9999,
                hostPort: "9999",
                running: true,
                declared: false,
                observed: true,
            },
            {
                stackName: "web",
                service: "sidecar",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8888,
                hostEnd: 8888,
                hostPort: "8888",
                running: true,
                declared: false,
                observed: true,
            },
        ]);
        expect(snapshot.entries[2]).not.toHaveProperty("observed");
    });

    it("keeps declared plus live-only entries within the 1000 entry cap", async () => {
        const huge = makeStack("huge", "/virtual/stacks/huge", RUNNING);
        const harness = makeHarness({ stacksDir: "/virtual/stacks", stacks: [huge] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([{ project: "huge", service: "app", ports: "0.0.0.0:20000->20000/tcp" }]);
            }
            if (options?.cwd === huge.path) {
                const ports = Array.from({ length: 1000 }, (_value, index) => ({
                    target: index + 1,
                    published: String(index + 1),
                    protocol: "tcp",
                }));
                return composeResult({ services: { app: { ports } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toHaveLength(1000);
        expect(snapshot.entries.some((entry) => entry.declared === false)).toBe(false);
        expect(snapshot.warnings.some((warning) => /truncated at 1000/.test(warning.message))).toBe(true);
    });

    it("includes ingress hostnames from resolved compose labels with stack state", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === web.path) {
                return composeResult({
                    services: {
                        app: {
                            ports: ["8080:80"],
                            labels: {
                                "traefik.http.routers.app.rule": "Host(`app.example.com`)",
                                caddy: "app.example.com, www.example.com",
                            },
                        },
                    },
                });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "traefik",
                running: true,
                nodeId: "node-a",
            },
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "caddy",
                running: true,
                nodeId: "node-a",
            },
            {
                stackName: "web",
                service: "app",
                host: "www.example.com",
                source: "caddy",
                running: true,
                nodeId: "node-a",
            },
        ]);
    });

    it("extracts static fallback ingress labels with env expansion", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(webDir, { recursive: true });
        fs.writeFileSync(path.join(webDir, ".env"), "APP_HOST=app.example.com\n");
        fs.writeFileSync(
            path.join(webDir, "compose.yaml"),
            [
                "services:",
                "  app:",
                "    ports:",
                '      - "8080:80"',
                "    labels:",
                "      traefik.http.routers.app.rule: 'Host(`${APP_HOST}`)'",
                "      caddy: '${APP_HOST}'",
                "",
            ].join("\n"),
        );
        const harness = makeHarness({ stacksDir, stacks: [makeStack("web", webDir, UNKNOWN)] });
        runCommandMock.mockResolvedValue(failedResult());
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(snapshot.ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "traefik",
                running: false,
                nodeId: "node-a",
            },
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "caddy",
                running: false,
                nodeId: "node-a",
            },
        ]);
    });

    it("adds public gateway route hostnames alongside compose ingress", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({
            stacks: [web],
            gatewayRoutes: [
                {
                    id: "route-local",
                    enabled: 1,
                    kind: "stack",
                    role: "local",
                    stack: "web",
                    service: "app",
                    ingress_mode: "hostname",
                    hostnames: '["app.example.com"]',
                },
                {
                    id: "route-entry",
                    enabled: 0,
                    kind: "stack",
                    role: "entry",
                    stack: "remote",
                    service: "api",
                    ingress_mode: "hostname",
                    hostnames: '["remote.example.com"]',
                },
                {
                    id: "route-upstream",
                    enabled: 1,
                    kind: "endpoint",
                    role: "local",
                    stack: "",
                    service: "nas",
                    ingress_mode: "hostname",
                    hostnames: '["nas.example.com"]',
                },
                {
                    id: "route-backend",
                    enabled: true,
                    kind: "stack",
                    role: "backend",
                    stack: "web",
                    service: "app",
                    ingress_mode: "hostname",
                    hostnames: '["app.example.com"]',
                },
                {
                    id: "route-port",
                    enabled: true,
                    kind: "stack",
                    role: "local",
                    stack: "web",
                    service: "app",
                    ingress_mode: "port",
                    hostnames: "[]",
                },
            ],
        });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { labels: { caddy: "app.example.com" } } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "caddy",
                running: true,
                nodeId: "node-a",
            },
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                running: true,
                gatewayRouteId: "route-local",
                gatewayRouteRole: "local",
                gatewayRouteKind: "stack",
                nodeId: "node-a",
            },
            {
                stackName: "remote",
                service: "api",
                host: "remote.example.com",
                source: "gateway",
                running: false,
                gatewayRouteId: "route-entry",
                gatewayRouteRole: "entry",
                gatewayRouteKind: "stack",
                nodeId: "node-a",
            },
            {
                stackName: "(gateway)",
                service: "nas",
                host: "nas.example.com",
                source: "gateway",
                running: true,
                gatewayRouteId: "route-upstream",
                gatewayRouteRole: "local",
                gatewayRouteKind: "endpoint",
                nodeId: "node-a",
            },
        ]);
        // Same-stack compose and gateway declarations are separate rows but never conflict.
        expect(findIngressConflicts(snapshot.ingress, snapshot.ingress)).toEqual([]);
    });

    it("still reports gateway ingress without stack discovery and tolerates gateway storage failures", async () => {
        const route = {
            id: "route-local",
            enabled: true,
            kind: "stack",
            role: "local",
            stack: "web",
            service: "app",
            ingress_mode: "hostname",
            hostnames: '["app.example.com"]',
        };
        const noStacks = makeHarness({ gatewayRoutes: [route] });
        (noStacks.runtime.stackService as unknown as { getStackList?: unknown }).getStackList = undefined;
        const first = await getLocalPortInventory(noStacks.typed);
        expect(first.ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                running: true,
                gatewayRouteId: "route-local",
                gatewayRouteRole: "local",
                gatewayRouteKind: "stack",
                nodeId: "node-a",
            },
        ]);
        const broken = makeHarness();
        (broken.runtime.gatewayRoutes as unknown as { list: () => unknown }).list = () => {
            throw new Error("gateway storage unavailable");
        };
        const second = await getLocalPortInventory(broken.typed);
        expect(second.ingress).toEqual([]);
    });
});

function makeCountingHarness() {
    const web = makeStack("web", "/virtual/stacks/web", RUNNING);
    const harness = makeHarness({ stacks: [web] });
    let composeCalls = 0;
    let config: unknown = { services: { app: { ports: [{ target: 80, published: "8080", protocol: "tcp" }] } } };
    runCommandMock.mockImplementation(async (_file, args, options) => {
        if (args[0] === "ps") {
            return { stdout: "", stderr: "", code: 0, signal: null };
        }
        if (options?.cwd === web.path) {
            composeCalls += 1;
            return composeResult(config);
        }
        return failedResult();
    });
    return {
        harness,
        getComposeCalls: () => composeCalls,
        setConfig: (next: unknown) => {
            config = next;
        },
    };
}

describe("port inventory cache", () => {
    it("caches the local snapshot for the TTL and recomputes after it expires", async () => {
        vi.useFakeTimers();
        try {
            const { harness, getComposeCalls } = makeCountingHarness();
            const first = await getLocalPortInventory(harness.typed);
            expect(first.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(getComposeCalls()).toBe(1);
            await vi.advanceTimersByTimeAsync(4000);
            const second = await getLocalPortInventory(harness.typed);
            expect(second.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(getComposeCalls()).toBe(1);
            await vi.advanceTimersByTimeAsync(2000);
            const third = await getLocalPortInventory(harness.typed);
            expect(third.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(getComposeCalls()).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("bypasses and refreshes the cache with fresh: true", async () => {
        const { harness, getComposeCalls, setConfig } = makeCountingHarness();
        const first = await getLocalPortInventory(harness.typed);
        expect(first.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        setConfig({ services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } } });
        const cached = await getLocalPortInventory(harness.typed);
        expect(cached.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(getComposeCalls()).toBe(1);
        const fresh = await getLocalPortInventory(harness.typed, { fresh: true });
        expect(fresh.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
        expect(getComposeCalls()).toBe(2);
        const afterRefresh = await getLocalPortInventory(harness.typed);
        expect(afterRefresh.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
        expect(getComposeCalls()).toBe(2);
    });

    it("dedupes concurrent local reads into a single computation", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        const gate = deferred<ReturnType<typeof composeResult>>();
        let composeCalls = 0;
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === web.path) {
                composeCalls += 1;
                return gate.promise;
            }
            return failedResult();
        });
        const first = getLocalPortInventory(harness.typed);
        const second = getLocalPortInventory(harness.typed);
        await vi.waitFor(() => expect(composeCalls).toBe(1));
        gate.resolve(composeResult({ services: { app: { ports: [{ target: 80, published: "8080" }] } } }));
        const [one, two] = await Promise.all([first, second]);
        expect(one.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(two.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(composeCalls).toBe(1);
    });

    it("caches peer snapshots for the TTL, refreshes on fresh: true and sends the fresh arg", async () => {
        vi.useFakeTimers();
        try {
            const harness = makeHarness({
                peers: [peerRow("peer-a", "A", undefined, ["port-inventory-v1"])],
                statuses: { "peer-a": "online" },
            });
            let calls = 0;
            harness.setPeerHandler(async (_nodeId, event) => {
                if (event !== "nodePorts") {
                    return { ok: false, msg: "unexpected event" };
                }
                calls += 1;
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-a",
                        entries: [inventoryEntry("web", calls === 1 ? "8080" : "9090", true)],
                        warnings: [],
                        ingress: [],
                    },
                };
            });
            const first = await getNodePortInventory(harness.typed, "peer-a");
            expect(first.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(calls).toBe(1);
            expect(harness.events[0].args).toEqual([]);
            await vi.advanceTimersByTimeAsync(4000);
            const cached = await getNodePortInventory(harness.typed, "peer-a");
            expect(cached.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(calls).toBe(1);
            const fresh = await getNodePortInventory(harness.typed, "peer-a", { fresh: true });
            expect(fresh.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
            expect(calls).toBe(2);
            expect(harness.events[1].args).toEqual([{ fresh: true }]);
            const afterFresh = await getNodePortInventory(harness.typed, "peer-a");
            expect(afterFresh.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
            expect(calls).toBe(2);
            await vi.advanceTimersByTimeAsync(6000);
            await getNodePortInventory(harness.typed, "peer-a");
            expect(calls).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it("dedupes concurrent peer reads into a single peer call", async () => {
        const harness = makeHarness({
            peers: [peerRow("peer-a", "A", undefined, ["port-inventory-v1"])],
            statuses: { "peer-a": "online" },
        });
        const gate = deferred<Record<string, unknown>>();
        let calls = 0;
        harness.setPeerHandler(async () => {
            calls += 1;
            return gate.promise;
        });
        const first = getNodePortInventory(harness.typed, "peer-a");
        const second = getNodePortInventory(harness.typed, "peer-a");
        await vi.waitFor(() => expect(calls).toBe(1));
        gate.resolve({
            ok: true,
            ports: { nodeId: "peer-a", entries: [inventoryEntry("web", "8080", true)], warnings: [], ingress: [] },
        });
        const [one, two] = await Promise.all([first, second]);
        expect(one.status).toBe("online");
        expect(two.entries).toHaveLength(1);
        expect(calls).toBe(1);
    });

    it("does not cache failed, unsupported or offline peer statuses", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-flaky", "Flaky", ["read", "write", "admin"], ["port-inventory-v1"]),
                peerRow("peer-off", "Off", ["read", "write", "admin"], ["port-inventory-v1"]),
                peerRow("peer-old", "Old", ["read", "write", "admin"], []),
            ],
            statuses: { "peer-flaky": "online", "peer-old": "online" },
        });
        let flakyCalls = 0;
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-flaky") {
                flakyCalls += 1;
                if (flakyCalls === 1) {
                    return { ok: false, msg: "boom" };
                }
                return { ok: true, ports: { entries: [], warnings: [], ingress: [] } };
            }
            if (nodeId === "peer-off") {
                return { ok: true, ports: { entries: [], warnings: [], ingress: [] } };
            }
            return { ok: false, msg: "unexpected" };
        });
        expect((await getNodePortInventory(harness.typed, "peer-flaky")).status).toBe("unreachable");
        expect((await getNodePortInventory(harness.typed, "peer-flaky")).status).toBe("online");
        expect((await getNodePortInventory(harness.typed, "peer-flaky")).status).toBe("online");
        expect(flakyCalls).toBe(2);

        expect((await getNodePortInventory(harness.typed, "peer-off")).status).toBe("offline");
        harness.statuses.set("peer-off", "online");
        expect((await getNodePortInventory(harness.typed, "peer-off")).status).toBe("online");

        expect((await getNodePortInventory(harness.typed, "peer-old")).status).toBe("unsupported");
        const oldRow = harness.rows.get("peer-old");
        if (oldRow) {
            oldRow.capabilities = JSON.stringify(["port-inventory-v1"]);
        }
        harness.setPeerHandler(async () => ({ ok: true, ports: { entries: [], warnings: [], ingress: [] } }));
        expect((await getNodePortInventory(harness.typed, "peer-old")).status).toBe("online");
    });

    it("shares cached peer reads across getOpsPorts calls", async () => {
        const harness = makeHarness({
            peers: [peerRow("peer-a", "A", undefined, ["port-inventory-v1"])],
            statuses: { "peer-a": "online" },
        });
        let calls = 0;
        harness.setPeerHandler(async () => {
            calls += 1;
            return { ok: true, ports: { entries: [], warnings: [], ingress: [] } };
        });
        const first = await getOpsPorts(harness.typed);
        const second = await getOpsPorts(harness.typed);
        expect(calls).toBe(1);
        expect(first[1].status).toBe("online");
        expect(second[1].status).toBe("online");
    });
});

describe("getOpsPorts and node inventory fan-out", () => {
    it("reports local, online, offline, unsupported and unreachable peers with sanitized entries", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-good", "Good", ["read", "write", "admin"], ["port-inventory-v1"]),
                peerRow("peer-old", "Old", ["read", "write", "admin"], ["move-v2"]),
                peerRow("peer-off", "Off", ["read", "write", "admin"], ["port-inventory-v1"]),
                peerRow("peer-err", "Err", ["read", "write", "admin"], ["port-inventory-v1"]),
                peerRow("peer-denied", "Denied", ["read", "write", "admin"], ["port-inventory-v1"]),
            ],
            statuses: {
                "peer-good": "online",
                "peer-old": "online",
                "peer-off": "offline",
                "peer-err": "online",
                "peer-denied": "online",
            },
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-good") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-good",
                        entries: [
                            inventoryEntry("web", "8080", true),
                            { bad: true },
                            { stackName: "api", service: "db", protocol: "tcp", hostIp: 5, hostPort: "5432", running: false },
                            {
                                stackName: "api",
                                service: "cache",
                                protocol: "tcp",
                                hostIp: null,
                                hostPort: "6379",
                                running: "yes",
                            },
                        ],
                        warnings: [{ stackName: "web", message: "unresolved" }, { message: 5 }],
                    },
                };
            }
            if (nodeId === "peer-err") {
                return { ok: false, msg: "boom" };
            }
            if (nodeId === "peer-denied") {
                return { ok: false, msg: "Event not allowed over peer tunnel: nodePorts" };
            }
            return { ok: false, msg: "unexpected" };
        });

        const nodes = await getOpsPorts(harness.typed);
        expect(nodes.map((node) => [node.nodeId, node.name, node.status])).toEqual([
            ["node-a", "Node A", "local"],
            ["peer-good", "Good", "online"],
            ["peer-old", "Old", "unsupported"],
            ["peer-off", "Off", "offline"],
            ["peer-err", "Err", "unreachable"],
            ["peer-denied", "Denied", "unreachable"],
        ]);
        expect(nodes[0].entries).toEqual([]);
        expect(nodes[1].entries).toEqual([inventoryEntry("web", "8080", true)]);
        expect(nodes[1].warnings).toEqual([{ stackName: "web", message: "unresolved" }]);
        expect(nodes[1].ingress).toEqual([]);
        expect(nodes[2].entries).toEqual([]);
        expect(nodes[3].entries).toEqual([]);
        expect(nodes.filter((node) => node.nodeId !== "peer-old" && node.nodeId !== "peer-off")).toBeTruthy();
        expect(harness.events.map((event) => event.nodeId + ":" + event.event)).toEqual([
            "peer-good:nodePorts",
            "peer-err:nodePorts",
            "peer-denied:nodePorts",
        ]);

        expect(await getNodePortInventory(harness.typed, "")).toMatchObject({ status: "local", entries: [] });
        expect(await getNodePortInventory(harness.typed, "peer-off")).toEqual({
            status: "offline",
            entries: [],
            warnings: [],
            ingress: [],
        });
        expect(await getNodePortInventory(harness.typed, "unknown")).toEqual({
            status: "offline",
            entries: [],
            warnings: [],
            ingress: [],
        });
        expect(await getNodePortInventory(harness.typed, "peer-good")).toMatchObject({ status: "online" });
    });
});

describe("previewMoveStackPorts", () => {
    it("previews conflicts, suggested ports, authz and warnings without side effects", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(webDir, { recursive: true });
        fs.writeFileSync(
            path.join(webDir, "compose.yaml"),
            [
                "services:",
                "  app:",
                "    ports:",
                '      - "8080-8081:80-81"',
                '      - "9090:90/udp"',
                '      - "${UNRESOLVED_PORT}:91"',
                "",
            ].join("\n"),
        );
        const harness = makeHarness({
            stacksDir,
            stacks: [makeStack("web", webDir, RUNNING)],
            peers: [peerRow("peer-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"])],
            statuses: { "peer-b": "online" },
        });
        runCommandMock.mockResolvedValue(failedResult());
        harness.setPeerHandler(async (_nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-b",
                    entries: [
                        inventoryEntry("busy", "8080", true, "api"),
                        inventoryEntry("old", "8081", false, "legacy"),
                        inventoryEntry("web", "8080", true, "app"),
                    ],
                    warnings: [
                        { stackName: "other", message: "target warning" },
                        { stackName: "web", message: "same-name warning" },
                    ],
                },
            };
        });

        const preview = await previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "peer-b" });
        expect(harness.runtime.authz.requireStackAccess).toHaveBeenCalledWith(7, "", "web", "manage");
        expect(harness.runtime.authz.getStackTags).toHaveBeenCalledWith("", "web");
        expect(harness.runtime.authz.requireStackCreate).toHaveBeenCalledWith(7, "peer-b", ["media"]);
        expect(preview.supported).toBe(true);
        expect(preview.conflicts).toHaveLength(1);
        expect(preview.ingressConflicts).toEqual([]);
        expect(preview.conflicts[0]).toMatchObject({
            service: "app",
            protocol: "tcp",
            hostPort: "8080-8081",
            hostIp: null,
            suggestedPort: "8082-8083",
        });
        expect(preview.conflicts[0].conflicts).toEqual([
            { stackName: "busy", service: "api", hostPort: "8080", hostIp: null, running: true },
            { stackName: "old", service: "legacy", hostPort: "8081", hostIp: null, running: false },
        ]);
        expect(preview.sourceWarnings).toHaveLength(1);
        expect(preview.sourceWarnings[0].stackName).toBe("web");
        expect(preview.sourceWarnings[0].message).toMatch(/unresolved variable/);
        expect(preview.targetWarnings).toEqual([
            { stackName: "other", message: "target warning" },
            { stackName: "web", message: "same-name warning" },
        ]);
        expect(harness.events.map((event) => event.event)).toEqual(["nodePorts"]);
        expect(harness.events[0].args).toEqual([{ fresh: true }]);
    });

    it("reports supported false when a node cannot provide an inventory and validates input", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-old", "Old", ["read", "write", "admin"], []),
                peerRow("peer-off", "Off", ["read", "write", "admin"], ["port-inventory-v1"]),
            ],
            statuses: { "peer-old": "online", "peer-off": "offline" },
        });
        harness.setPeerHandler(async () => ({ ok: false, msg: "should not be called" }));

        const oldTarget = await previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "peer-old" });
        expect(oldTarget).toEqual({
            supported: false,
            conflicts: [],
            ingressConflicts: [],
            sourceWarnings: [],
            targetWarnings: [],
        });
        const offlineTarget = await previewMoveStackPorts(harness.typed, 7, {
            stackName: "web",
            source: "",
            target: "peer-off",
        });
        expect(offlineTarget.supported).toBe(false);
        const unknownTarget = await previewMoveStackPorts(harness.typed, 7, {
            stackName: "web",
            source: "",
            target: "missing",
        });
        expect(unknownTarget.supported).toBe(false);
        expect(harness.events).toHaveLength(0);

        await expect(previewMoveStackPorts(harness.typed, 7, { stackName: "../bad", source: "", target: "peer-old" })).rejects.toThrow(
            /Invalid stack name/,
        );
        await expect(previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: 5, target: "peer-old" })).rejects.toThrow(
            /must be strings/,
        );
        await expect(previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "" })).rejects.toThrow(
            /must be different/,
        );
    });
});

describe("validatePortRemap", () => {
    const bindings: PortBinding[] = [
        { service: "app", protocol: "tcp", hostIp: null, hostStart: 8080, hostEnd: 8081, hostPort: "8080-8081" },
        { service: "dns", protocol: "udp", hostIp: null, hostStart: 53, hostEnd: 53, hostPort: "53" },
    ];

    it("normalizes valid remaps and applies them to source bindings", () => {
        const remaps = validatePortRemap([{ service: "app", protocol: "tcp", hostPort: "8080-8081", newHostPort: "9090-9091" }], bindings, [
            inventoryEntry("old", "9090", false),
        ]);
        expect(remaps).toEqual([
            { service: "app", protocol: "tcp", hostPort: "8080-8081", newHostPort: "9090-9091", newStart: 9090, newEnd: 9091 },
        ]);
        const effective = applyPortRemapToBindings(bindings, remaps);
        expect(effective.map((binding) => binding.hostPort)).toEqual(["9090-9091", "53"]);
        expect(applyPortRemapToBindings(bindings, []).map((binding) => binding.hostPort)).toEqual(["8080-8081", "53"]);
    });

    it("rejects unknown bindings, range changes, active target conflicts and same-stack duplicates", () => {
        expect(() => validatePortRemap([{ service: "app", hostPort: "8081", newHostPort: "9090" }], bindings, [])).toThrow(
            /does not match any port binding/,
        );
        expect(() => validatePortRemap([{ service: "app", hostPort: "8080-8081", newHostPort: "9090" }], bindings, [])).toThrow(
            /same number of ports/,
        );
        expect(() =>
            validatePortRemap([{ service: "app", hostPort: "8080-8081", newHostPort: "9090-9091" }], bindings, [
                inventoryEntry("busy", "9090", true),
            ]),
        ).toThrow(/conflicts with running stack 'busy'/);
        expect(() =>
            validatePortRemap(
                [{ service: "app", hostPort: "8080-8081", newHostPort: "9090-9091" }],
                bindings,
                [inventoryEntry("web", "9090", true)],
                { excludeStack: "web" },
            ),
        ).not.toThrow();
        expect(() =>
            validatePortRemap(
                [{ service: "app", hostPort: "8080", newHostPort: "8081" }],
                [
                    { service: "app", protocol: "tcp", hostIp: null, hostStart: 8080, hostEnd: 8080, hostPort: "8080" },
                    { service: "app", protocol: "tcp", hostIp: null, hostStart: 8081, hostEnd: 8081, hostPort: "8081" },
                ],
                [],
            ),
        ).toThrow(/duplicates another port binding/);
        expect(() =>
            validatePortRemap(
                Array.from({ length: 51 }, (_value, index) => ({
                    service: "app",
                    hostPort: "8080",
                    newHostPort: String(9000 + index),
                })),
                bindings,
                [],
            ),
        ).toThrow(/at most 50 entries/);
    });

    it("applies a remap to every binding of the service with the same protocol and host port", () => {
        const shared: PortBinding[] = [
            { service: "app", protocol: "tcp", hostIp: "127.0.0.1", hostStart: 8080, hostEnd: 8080, hostPort: "8080" },
            { service: "app", protocol: "tcp", hostIp: "::1", hostStart: 8080, hostEnd: 8080, hostPort: "8080" },
            { service: "app", protocol: "udp", hostIp: null, hostStart: 8080, hostEnd: 8080, hostPort: "8080" },
        ];
        const remaps = validatePortRemap([{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }], shared, []);
        expect(applyPortRemapToBindings(shared, remaps).map((binding) => [binding.protocol, binding.hostIp, binding.hostPort])).toEqual([
            ["tcp", "127.0.0.1", "9090"],
            ["tcp", "::1", "9090"],
            ["udp", null, "8080"],
        ]);
        const unrelatedTarget = inventoryEntry("busy", "9090", true);
        unrelatedTarget.hostIp = "192.168.1.2";
        expect(() =>
            validatePortRemap([{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }], shared, [unrelatedTarget]),
        ).not.toThrow();
        const wildcardTarget = inventoryEntry("busy", "9090", true);
        expect(() =>
            validatePortRemap([{ service: "app", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }], shared, [wildcardTarget]),
        ).toThrow(/conflicts with running stack 'busy'/);
    });

    it("honors bind-address wildcard rules for target conflicts", () => {
        const wildcardSource: PortBinding = {
            service: "app",
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        };
        const specificTarget = inventoryEntry("busy", "9090", true);
        specificTarget.hostIp = "127.0.0.1";
        expect(() =>
            validatePortRemap([{ service: "app", hostPort: "8080", newHostPort: "9090" }], [wildcardSource], [specificTarget]),
        ).toThrow(/conflicts with running stack 'busy'/);
        const otherIpTarget = inventoryEntry("busy", "9090", true);
        otherIpTarget.hostIp = "192.168.1.2";
        expect(() =>
            validatePortRemap(
                [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
                [{ ...wildcardSource, hostIp: "127.0.0.1" }],
                [otherIpTarget],
            ),
        ).not.toThrow();
    });
});

describe("compose YAML binding extraction", () => {
    it("extracts literal bindings and warns about unresolved variables", () => {
        const extracted = extractComposePortBindings(
            [
                "services:",
                "  app:",
                "    ports:",
                '      - "8080:80"',
                '      - "${PORT}:81"',
                "      - target: 90",
                '        published: "9090"',
                "",
            ].join("\n"),
            {},
        );
        expect(extracted.bindings.map((binding) => binding.hostPort)).toEqual(["8080", "9090"]);
        expect(extracted.warnings.join("\n")).toMatch(/unresolved variable/);
        expect(() => extractComposePortBindings("services: [\n")).toThrow(/Unable to parse the compose file/);
    });

    it("describes active conflicts with source and target names", () => {
        const message = describeActiveConflicts([
            {
                service: "app",
                protocol: "tcp",
                hostPort: "8080",
                hostIp: null,
                conflicts: [
                    { stackName: "busy", service: "api", hostPort: "8080", hostIp: null, running: true },
                    { stackName: "old", service: "legacy", hostPort: "8080", hostIp: null, running: false },
                ],
            },
        ]);
        expect(message).toContain("service 'app'");
        expect(message).toContain("host port 8080");
        expect(message).toContain("running stack 'busy'");
    });
});
describe("port inventory hardening", () => {
    it("gives the shell environment priority over stack .env and global.env in the static fallback", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(webDir, { recursive: true });
        fs.writeFileSync(path.join(stacksDir, "global.env"), "IMPILA_TEST_PRIORITY=7100\n");
        fs.writeFileSync(path.join(webDir, ".env"), "IMPILA_TEST_PRIORITY=7200\n");
        fs.writeFileSync(path.join(webDir, "compose.yaml"), 'services:\n  app:\n    ports:\n      - "${IMPILA_TEST_PRIORITY}:80"\n');
        process.env.IMPILA_TEST_PRIORITY = "7300";
        const harness = makeHarness({
            stacksDir,
            stacks: [makeStack("web", webDir, RUNNING)],
        });
        runCommandMock.mockResolvedValue(failedResult());

        const fromProcess = await getLocalPortInventory(harness.typed);
        expect(fromProcess.entries.map((entry) => [entry.service, entry.hostPort])).toEqual([["app", "7300"]]);
        delete process.env.IMPILA_TEST_PRIORITY;
        const fromStackEnv = await getLocalPortInventory(harness.typed, { fresh: true });
        expect(fromStackEnv.entries.map((entry) => entry.hostPort)).toEqual(["7200"]);
    });

    it("does not expose host paths in local inventory warnings", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(path.join(webDir, "compose.yaml"), { recursive: true });
        const harness = makeHarness({
            stacksDir,
            stacks: [makeStack("web", webDir, UNKNOWN)],
        });
        runCommandMock.mockResolvedValue(failedResult());

        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toEqual([]);
        expect(snapshot.warnings).toHaveLength(1);
        expect(snapshot.warnings[0].message).toMatch(/Unable to read the compose file/);
        expect(snapshot.warnings[0].message).not.toContain(root);
        expect(snapshot.warnings[0].message).not.toContain(stacksDir);
    });
});

describe("findStackPortConflicts suggestions", () => {
    it("avoids the source stack's other bindings and earlier suggestions", () => {
        const source: PortBinding[] = [
            { service: "a", protocol: "tcp", hostIp: null, hostStart: 8080, hostEnd: 8080, hostPort: "8080" },
            { service: "b", protocol: "tcp", hostIp: null, hostStart: 8081, hostEnd: 8081, hostPort: "8081" },
        ];
        const single = findStackPortConflicts(source, [inventoryEntry("busy", "8080", true, "x")]);
        expect(single).toHaveLength(1);
        expect(single[0].suggestedPort).toBe("8082");

        const both = findStackPortConflicts(source, [
            inventoryEntry("busy", "8080", true, "x"),
            inventoryEntry("busy2", "8081", true, "y"),
        ]);
        expect(both).toHaveLength(2);
        expect(both.map((conflict) => conflict.suggestedPort)).toEqual(["8082", "8083"]);
    });
});

describe("previewMoveStackPorts failure and warning handling", () => {
    it("fails closed when a capability peer cannot return its inventory", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-err", "Err", undefined, ["port-inventory-v1"]),
                peerRow("peer-good", "Good", undefined, ["port-inventory-v1"]),
            ],
            statuses: { "peer-err": "online", "peer-good": "online" },
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event === "nodePorts" && nodeId === "peer-good") {
                return { ok: true, ports: { nodeId: "peer-good", entries: [], warnings: [] } };
            }
            return { ok: false, msg: "Node call timed out" };
        });

        await expect(previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "peer-err" })).rejects.toThrow(
            /Unable to read the port inventory of the target node/,
        );
        await expect(
            previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "peer-err", target: "peer-good" }),
        ).rejects.toThrow(/Unable to read the port inventory of the source node/);
    });

    it("waits for the peer inventory timeout before failing closed", async () => {
        vi.useFakeTimers();
        try {
            const harness = makeHarness({
                peers: [peerRow("slow", "Slow", undefined, ["port-inventory-v1"])],
                statuses: { slow: "online" },
            });
            harness.setPeerHandler(() => new Promise<Record<string, unknown>>(() => {}));
            let settled = false;
            const pending = getNodePortInventory(harness.typed, "slow");
            void pending.then(() => {
                settled = true;
            });
            await vi.advanceTimersByTimeAsync(15_000);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(105_000);
            const inventory = await pending;
            expect(inventory.status).toBe("unreachable");
        } finally {
            vi.useRealTimers();
        }
    });

    it("filters target warnings to stacks the caller can view and redacts host paths", async () => {
        const harness = makeHarness({
            peers: [peerRow("peer-b", "Peer B", undefined, ["port-inventory-v1"])],
            statuses: { "peer-b": "online" },
        });
        harness.runtime.authz.canViewStack.mockImplementation((_user: unknown, endpoint: string, stackName: string) => {
            return endpoint === "peer-b" && stackName === "visible";
        });
        harness.setPeerHandler(async (_nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-b",
                    entries: [],
                    warnings: [
                        { stackName: "visible", message: "missing /home/ops/secret/compose.yaml" },
                        { stackName: "hidden", message: "hidden warning" },
                    ],
                },
            };
        });

        const preview = await previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "peer-b" });
        expect(preview.targetWarnings).toEqual([{ stackName: "visible", message: "missing [path]" }]);
        expect(harness.runtime.authz.canViewStack).toHaveBeenCalledWith(expect.anything(), "peer-b", "visible");
        expect(harness.runtime.authz.canViewStack).toHaveBeenCalledWith(expect.anything(), "peer-b", "hidden");
    });
});

describe("ops payload enrichment and peer tolerance", () => {
    it("includes node ingress arrays, preserves live flags, sanitizes ingress and tolerates phase-1 peers", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({
            stacks: [web],
            peers: [
                peerRow("peer-new", "New", undefined, ["port-inventory-v1"]),
                peerRow("peer-old", "Old", undefined, ["port-inventory-v1"]),
            ],
            statuses: { "peer-new": "online", "peer-old": "online" },
        });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            if (options?.cwd === web.path) {
                return composeResult({
                    services: {
                        app: {
                            ports: ["8080:80"],
                            labels: { caddy: "local.example.com" },
                        },
                    },
                });
            }
            return failedResult();
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-new") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-new",
                        entries: [
                            {
                                stackName: "web",
                                service: "app",
                                protocol: "tcp",
                                hostIp: null,
                                hostPort: "8080",
                                running: true,
                                declared: false,
                                observed: true,
                            },
                            { stackName: "old", service: "api", protocol: "tcp", hostIp: null, hostPort: "9000", running: false },
                        ],
                        warnings: [],
                        ingress: [
                            { stackName: "web", service: "app", host: "Example.COM.", source: "traefik", running: true },
                            { stackName: "web", service: "app", host: "example.com", source: "traefik", running: true },
                            { stackName: "web", service: "app", host: "example.com", source: "caddy", running: false },
                            { stackName: "web", service: "app", host: "bad host", source: "traefik", running: true },
                            { stackName: "web", service: "app", host: "ok.example.com", source: "nginx", running: true },
                            { stackName: "web", service: "app", host: "x.example.com", source: "traefik", running: "yes" },
                            {
                                stackName: "web",
                                service: "app",
                                host: "given.example.com",
                                source: "traefik",
                                running: true,
                                nodeId: "given-node",
                            },
                            { bad: true },
                        ],
                    },
                };
            }
            return {
                ok: true,
                ports: { nodeId: "peer-old", entries: [inventoryEntry("old", "9000", true)], warnings: [] },
            };
        });
        const nodes = await getOpsPorts(harness.typed);
        expect(nodes.map((node) => [node.nodeId, node.status])).toEqual([
            ["node-a", "local"],
            ["peer-new", "online"],
            ["peer-old", "online"],
        ]);
        expect(nodes[0].ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "local.example.com",
                source: "caddy",
                running: true,
                nodeId: "node-a",
            },
        ]);
        expect(nodes[1].entries).toEqual([
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
                running: true,
                declared: false,
                observed: true,
            },
            {
                stackName: "old",
                service: "api",
                protocol: "tcp",
                hostIp: null,
                hostStart: 9000,
                hostEnd: 9000,
                hostPort: "9000",
                running: false,
            },
        ]);
        expect(nodes[1].ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "example.com",
                source: "traefik",
                running: true,
                nodeId: "peer-new",
            },
            {
                stackName: "web",
                service: "app",
                host: "example.com",
                source: "caddy",
                running: false,
                nodeId: "peer-new",
            },
            {
                stackName: "web",
                service: "app",
                host: "given.example.com",
                source: "traefik",
                running: true,
                nodeId: "given-node",
            },
        ]);
        expect(nodes[2].ingress).toEqual([]);
    });

    it("merges gateway ingress from peers and drops internal or malformed gateway rows", async () => {
        const harness = makeHarness({
            peers: [peerRow("peer-gw", "Gw", undefined, ["port-inventory-v1"])],
            statuses: { "peer-gw": "online" },
        });
        harness.setPeerHandler(async (_nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-gw",
                    entries: [],
                    warnings: [],
                    ingress: [
                        {
                            stackName: "web",
                            service: "app",
                            host: "App.Example.com.",
                            source: "gateway",
                            running: true,
                            gatewayRouteId: "r1",
                            gatewayRouteRole: "entry",
                            gatewayRouteKind: "stack",
                        },
                        {
                            stackName: "web",
                            service: "db",
                            host: "db.example.com",
                            source: "gateway",
                            running: true,
                            gatewayRouteId: "r2",
                            gatewayRouteRole: "backend",
                            gatewayRouteKind: "stack",
                        },
                        {
                            stackName: "web",
                            service: "app",
                            host: "bad.example.com",
                            source: "gateway",
                            running: true,
                            gatewayRouteRole: "nonsense",
                        },
                        { stackName: "web", service: "app", host: "legacy.example.com", source: "caddy", running: true },
                    ],
                },
            };
        });
        const nodes = await getOpsPorts(harness.typed);
        expect(nodes[1].ingress).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                running: true,
                nodeId: "peer-gw",
                gatewayRouteId: "r1",
                gatewayRouteRole: "entry",
                gatewayRouteKind: "stack",
            },
            {
                stackName: "web",
                service: "app",
                host: "legacy.example.com",
                source: "caddy",
                running: true,
                nodeId: "peer-gw",
            },
        ]);
    });
});

describe("previewMoveStackPorts ingress conflicts", () => {
    it("reports ingress conflicts and reads source and target fresh", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-src", "Src", undefined, ["port-inventory-v1"]),
                peerRow("peer-dst", "Dst", undefined, ["port-inventory-v1"]),
            ],
            statuses: { "peer-src": "online", "peer-dst": "online" },
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-src") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-src",
                        entries: [{ stackName: "web", service: "app", protocol: "tcp", hostIp: null, hostPort: "8080", running: true }],
                        warnings: [],
                        ingress: [
                            { stackName: "web", service: "app", host: "app.example.com", source: "traefik", running: true },
                            { stackName: "web", service: "app", host: "unique.example.com", source: "traefik", running: true },
                        ],
                    },
                };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-dst",
                    entries: [],
                    warnings: [],
                    ingress: [
                        { stackName: "other", service: "api", host: "app.example.com", source: "caddy", running: true },
                        { stackName: "web", service: "app", host: "app.example.com", source: "traefik", running: true },
                        { stackName: "old", service: "legacy", host: "app.example.com", source: "caddy", running: false },
                    ],
                },
            };
        });
        const preview = await previewMoveStackPorts(harness.typed, 7, {
            stackName: "web",
            source: "peer-src",
            target: "peer-dst",
        });
        expect(preview.supported).toBe(true);
        expect(preview.conflicts).toEqual([]);
        expect(preview.ingressConflicts).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "traefik",
                conflicts: [
                    {
                        stackName: "other",
                        service: "api",
                        host: "app.example.com",
                        running: true,
                        nodeId: "peer-dst",
                    },
                    {
                        stackName: "web",
                        service: "app",
                        host: "app.example.com",
                        running: true,
                        nodeId: "peer-dst",
                    },
                    {
                        stackName: "old",
                        service: "legacy",
                        host: "app.example.com",
                        running: false,
                        nodeId: "peer-dst",
                    },
                ],
                nodeId: "peer-src",
            },
        ]);
        expect(harness.events.map((event) => [event.nodeId, event.event, event.args])).toEqual([
            ["peer-src", "nodePorts", [{ fresh: true }]],
            ["peer-dst", "nodePorts", [{ fresh: true }]],
        ]);
    });

    it("reports single-label wildcard ingress overlaps in the move preview", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-src", "Src", undefined, ["port-inventory-v1"]),
                peerRow("peer-dst", "Dst", undefined, ["port-inventory-v1"]),
            ],
            statuses: { "peer-src": "online", "peer-dst": "online" },
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-src") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-src",
                        entries: [],
                        warnings: [],
                        ingress: [{ stackName: "web", service: "app", host: "*.example.com", source: "traefik", running: true }],
                    },
                };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-dst",
                    entries: [],
                    warnings: [],
                    ingress: [
                        { stackName: "other", service: "api", host: "api.example.com", source: "caddy", running: false },
                        { stackName: "apex", service: "apex", host: "example.com", source: "traefik", running: true },
                        { stackName: "deep", service: "deep", host: "a.b.example.com", source: "traefik", running: true },
                    ],
                },
            };
        });
        const preview = await previewMoveStackPorts(harness.typed, 7, {
            stackName: "web",
            source: "peer-src",
            target: "peer-dst",
        });
        expect(preview.supported).toBe(true);
        expect(preview.ingressConflicts).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "*.example.com",
                source: "traefik",
                conflicts: [{ stackName: "other", service: "api", host: "api.example.com", running: false, nodeId: "peer-dst" }],
                nodeId: "peer-src",
            },
        ]);
    });

    it("includes gateway route hostnames in ingress conflicts and ignores backend routes", async () => {
        const harness = makeHarness({
            peers: [
                peerRow("peer-src", "Src", undefined, ["port-inventory-v1"]),
                peerRow("peer-dst", "Dst", undefined, ["port-inventory-v1"]),
            ],
            statuses: { "peer-src": "online", "peer-dst": "online" },
        });
        harness.setPeerHandler(async (nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            if (nodeId === "peer-src") {
                return {
                    ok: true,
                    ports: {
                        nodeId: "peer-src",
                        entries: [],
                        warnings: [],
                        ingress: [
                            {
                                stackName: "web",
                                service: "app",
                                host: "app.example.com",
                                source: "gateway",
                                running: true,
                                gatewayRouteId: "route-src",
                                gatewayRouteRole: "entry",
                                gatewayRouteKind: "stack",
                            },
                        ],
                    },
                };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-dst",
                    entries: [],
                    warnings: [],
                    ingress: [
                        {
                            stackName: "other",
                            service: "api",
                            host: "app.example.com",
                            source: "gateway",
                            running: true,
                            gatewayRouteId: "route-dst",
                            gatewayRouteRole: "local",
                            gatewayRouteKind: "stack",
                        },
                        {
                            stackName: "internal",
                            service: "db",
                            host: "app.example.com",
                            source: "gateway",
                            running: true,
                            gatewayRouteId: "route-backend",
                            gatewayRouteRole: "backend",
                            gatewayRouteKind: "stack",
                        },
                        { stackName: "legacy", service: "web", host: "app.example.com", source: "caddy", running: false },
                    ],
                },
            };
        });
        const preview = await previewMoveStackPorts(harness.typed, 7, {
            stackName: "web",
            source: "peer-src",
            target: "peer-dst",
        });
        expect(preview.ingressConflicts).toEqual([
            {
                stackName: "web",
                nodeId: "peer-src",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                conflicts: [
                    { stackName: "other", service: "api", host: "app.example.com", running: true, nodeId: "peer-dst" },
                    { stackName: "legacy", service: "web", host: "app.example.com", running: false, nodeId: "peer-dst" },
                ],
            },
        ]);
    });
});

describe("phase 2 review regressions", () => {
    it("resolves quoted env values with inline comments, tabs and export in stack and global env", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const webDir = path.join(stacksDir, "web");
        fs.mkdirSync(webDir, { recursive: true });
        fs.writeFileSync(path.join(stacksDir, "global.env"), 'GLOBAL_QUOTED="8083" # global comment\n');
        fs.writeFileSync(
            path.join(webDir, ".env"),
            [
                'export QUOTED_PORT="8080" # inline comment',
                'TAB_PORT\t=\t"8081"\t# tab comment',
                "PLAIN_PORT=8082 # plain comment",
                "export PLAIN_EXPORT=8084",
                "",
            ].join("\n"),
        );
        fs.writeFileSync(
            path.join(webDir, "compose.yaml"),
            [
                "services:",
                "  app:",
                "    ports:",
                '      - "${QUOTED_PORT}:80"',
                '      - "${TAB_PORT}:81"',
                '      - "${PLAIN_PORT}:82"',
                '      - "${GLOBAL_QUOTED}:83"',
                '      - "${PLAIN_EXPORT}:84"',
                "",
            ].join("\n"),
        );
        const harness = makeHarness({ stacksDir, stacks: [makeStack("web", webDir, UNKNOWN)] });
        runCommandMock.mockImplementation(async (_file, args) => {
            if (args[0] === "ps") {
                return { stdout: "", stderr: "", code: 0, signal: null };
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => entry.hostPort)).toEqual(["8080", "8081", "8082", "8083", "8084"]);
    });

    it("joins live containers through the resolved compose name instead of the stack directory name", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([
                    { project: "custom-proj", service: "app", ports: "0.0.0.0:9090->90/tcp" },
                    { project: "web", service: "app", ports: "0.0.0.0:9091->91/tcp" },
                ]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ name: "custom-proj", services: { app: { ports: ["8080:80"] } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries).toHaveLength(2);
        expect(snapshot.entries[0]).toMatchObject({ stackName: "web", hostPort: "8080", running: true });
        expect(snapshot.entries[0]).not.toHaveProperty("observed");
        expect(snapshot.entries[1]).toMatchObject({
            stackName: "web",
            hostPort: "9090",
            running: true,
            declared: false,
            observed: true,
        });
        expect(snapshot.entries.some((entry) => entry.hostPort === "9091")).toBe(false);
    });

    it("derives the default project name from the stack directory in the static fallback", async () => {
        const root = makeTempDir();
        const stacksDir = path.join(root, "stacks");
        const stackDir = path.join(stacksDir, "My.Web.App");
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(path.join(stackDir, "compose.yaml"), ["services:", "  app:", "    ports:", '      - "8080:80"', ""].join("\n"));
        const harness = makeHarness({ stacksDir, stacks: [makeStack("web", stackDir, RUNNING)] });
        runCommandMock.mockImplementation(async (_file, args) => {
            if (args[0] === "ps") {
                return psResult([
                    { project: "mywebapp", service: "app", ports: "0.0.0.0:8080->80/tcp, 0.0.0.0:9999->99/tcp" },
                    { project: "My.Web.App", service: "app", ports: "0.0.0.0:8888->88/tcp" },
                ]);
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => entry.hostPort)).toEqual(["8080", "9999"]);
        expect(snapshot.entries[0]).toMatchObject({ stackName: "web", hostPort: "8080", observed: true });
        expect(snapshot.entries[1]).toMatchObject({
            stackName: "web",
            hostPort: "9999",
            running: true,
            declared: false,
            observed: true,
        });
    });

    it("joins live containers by working_dir when the project label does not match", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({ stacks: [web] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([
                    {
                        project: "other-proj",
                        service: "app",
                        ports: "0.0.0.0:9095->95/tcp",
                        workingDir: web.path + "/",
                    },
                    { project: "", service: "app", ports: "0.0.0.0:9096->96/tcp", workingDir: web.path },
                ]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: ["8080:80"] } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => [entry.stackName, entry.hostPort, entry.declared])).toEqual([
            ["web", "8080", undefined],
            ["web", "9095", false],
            ["web", "9096", false],
        ]);
    });

    it("maps live containers to multiple managed stacks", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const api = makeStack("api", "/virtual/stacks/api", RUNNING);
        const harness = makeHarness({ stacks: [web, api] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([
                    { project: "proj-api", service: "server", ports: "0.0.0.0:9002->2/tcp" },
                    { project: "proj-web", service: "app", ports: "0.0.0.0:9001->1/tcp" },
                ]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ name: "proj-web", services: { app: { ports: ["8080:80"] } } });
            }
            if (options?.cwd === api.path) {
                return composeResult({ name: "proj-api", services: { server: { ports: ["8090:90"] } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => [entry.stackName, entry.service, entry.hostPort])).toEqual([
            ["web", "app", "8080"],
            ["api", "server", "8090"],
            ["api", "server", "9002"],
            ["web", "app", "9001"],
        ]);
    });

    it("warns once at node level when live discovery fails and a managed stack is running", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const api = makeStack("api", "/virtual/stacks/api", RUNNING);
        const harness = makeHarness({ stacks: [web, api] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return failedResult("docker ps unavailable");
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: ["8080:80"] } } });
            }
            if (options?.cwd === api.path) {
                return composeResult({ services: { app: { ports: ["8090:90"] } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => entry.hostPort)).toEqual(["8080", "8090"]);
        const liveWarnings = snapshot.warnings.filter(
            (warning) => warning.message === "Live container port discovery failed; only declared ports are shown.",
        );
        expect(liveWarnings).toEqual([{ stackName: "", message: "Live container port discovery failed; only declared ports are shown." }]);
    });

    it("does not warn about live discovery when no managed stack is running", async () => {
        const web = makeStack("web", "/virtual/stacks/web", UNKNOWN);
        const harness = makeHarness({ stacks: [web] });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return failedResult("docker ps unavailable");
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: ["8080:80"] } } });
            }
            return failedResult();
        });
        const snapshot = await getLocalPortInventory(harness.typed);
        expect(snapshot.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(snapshot.warnings).toEqual([]);
    });
});

describe("previewMoveStackPorts live-only source bindings", () => {
    it("excludes live-only source bindings from conflicts and keeps live-only targets occupied", async () => {
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        const harness = makeHarness({
            stacks: [web],
            peers: [peerRow("peer-b", "Node B", ["read", "write", "admin"], ["port-inventory-v1"])],
            statuses: { "peer-b": "online" },
        });
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([{ project: "web", service: "app", ports: "0.0.0.0:9999->99/tcp" }]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: ["8080:80", "1234:34"] } } });
            }
            return failedResult();
        });
        harness.setPeerHandler(async (_nodeId, event) => {
            if (event !== "nodePorts") {
                return { ok: false, msg: "unexpected event" };
            }
            return {
                ok: true,
                ports: {
                    nodeId: "peer-b",
                    entries: [
                        inventoryEntry("busy", "8080", true, "api"),
                        {
                            stackName: "live-target",
                            service: "app",
                            protocol: "tcp",
                            hostIp: null,
                            hostPort: "1234",
                            running: true,
                            declared: false,
                            observed: true,
                        },
                        {
                            stackName: "live-target",
                            service: "app",
                            protocol: "tcp",
                            hostIp: null,
                            hostPort: "9999",
                            running: true,
                            declared: false,
                            observed: true,
                        },
                    ],
                    warnings: [],
                    ingress: [],
                },
            };
        });
        const preview = await previewMoveStackPorts(harness.typed, 7, { stackName: "web", source: "", target: "peer-b" });
        expect(preview.supported).toBe(true);
        expect(preview.conflicts.map((conflict) => conflict.hostPort)).toEqual(["8080", "1234"]);
        expect(preview.conflicts[0].conflicts).toEqual([
            { stackName: "busy", service: "api", hostPort: "8080", hostIp: null, running: true },
        ]);
        expect(preview.conflicts[1].conflicts).toEqual([
            { stackName: "live-target", service: "app", hostPort: "1234", hostIp: null, running: true },
        ]);
    });
});

function openInventoryRepo(): { dir: string; db: Database; repo: PortInventoryCacheRepository } {
    const dir = makeTempDir();
    const db = new Database(dir);
    db.open();
    return { dir, db, repo: new PortInventoryCacheRepository(db) };
}

function reopenInventoryRepo(dir: string): { db: Database; repo: PortInventoryCacheRepository } {
    const db = new Database(dir);
    db.open();
    return { db, repo: new PortInventoryCacheRepository(db) };
}

describe("persistent last-known port inventory cache", () => {
    it("persists sanitized snapshots across restarts and serves stale data for an offline peer", async () => {
        const { dir, db, repo } = openInventoryRepo();
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: ["8080:80"] } } });
            }
            return failedResult();
        });
        const first = makeHarness({
            stacks: [web],
            peers: [peerRow("peer-a", "Peer A", undefined, ["port-inventory-v1"])],
            statuses: { "peer-a": "online" },
            portInventoryCache: repo,
        });
        first.setPeerHandler(async () => ({
            ok: true,
            ports: {
                nodeId: "peer-a",
                entries: [
                    {
                        ...inventoryEntry("busy", "8080", true),
                        secret: "top-secret",
                        hostPath: "/srv/private/stack/compose.yaml",
                    },
                ],
                warnings: [{ stackName: "busy", message: "Could not read /srv/private/stack/compose.yaml" }],
                ingress: [{ stackName: "busy", service: "web", host: "App.Example.com.", source: "traefik", running: true }],
            },
        }));
        const live = await getOpsPorts(first.typed);
        expect(live[1]).toMatchObject({ nodeId: "peer-a", status: "online" });
        expect(live[1].stale).toBeUndefined();

        const localRow = repo.get("node-a");
        expect(localRow?.entries).toContain("8080");
        const stored = repo.get("peer-a");
        expect(stored).toBeTruthy();
        expect(stored?.name).toBe("Peer A");
        expect(stored?.entries).not.toContain("top-secret");
        expect(stored?.entries).not.toContain("/srv/private");
        expect(stored?.warnings).not.toContain("/srv/private");
        expect(stored?.warnings).toContain("[path]");
        expect(stored?.ingress).toContain("app.example.com");
        expect(Number.isFinite(Date.parse(stored?.captured_at ?? ""))).toBe(true);
        db.close();

        // New process (fresh Database handle and empty in-memory cache): offline peer still lists last-known data.
        const reopened = reopenInventoryRepo(dir);
        try {
            const second = makeHarness({
                peers: [peerRow("peer-a", "Peer A", undefined, ["port-inventory-v1"])],
                statuses: {},
                portInventoryCache: reopened.repo,
            });
            const nodes = await getOpsPorts(second.typed);
            const peer = nodes.find((node) => node.nodeId === "peer-a");
            expect(peer?.status).toBe("offline");
            expect(peer?.stale).toBe(true);
            expect(peer?.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
            expect(peer?.ingress.map((entry) => entry.host)).toEqual(["app.example.com"]);
            expect(peer?.warnings).toEqual([{ stackName: "busy", message: "Could not read [path]" }]);
            expect(Number.isFinite(Date.parse(peer?.capturedAt ?? ""))).toBe(true);
            expect(peer?.ageMs).toBeGreaterThanOrEqual(0);
        } finally {
            reopened.db.close();
        }
    });

    it("keeps fresh reads authoritative and never uses stale data for conflict checks", async () => {
        const { db, repo } = openInventoryRepo();
        try {
            const first = makeHarness({
                peers: [peerRow("peer-a", "Peer A", undefined, ["port-inventory-v1"])],
                statuses: { "peer-a": "online" },
                portInventoryCache: repo,
            });
            let reply: Record<string, unknown> = {
                ok: true,
                ports: { nodeId: "peer-a", entries: [inventoryEntry("busy", "8080", true)], warnings: [], ingress: [] },
            };
            first.setPeerHandler(async () => reply);
            await getOpsPorts(first.typed);
            expect(repo.get("peer-a")?.entries).toContain("8080");

            // Offline: conflict paths see an empty offline inventory, Ops read-only listing sees stale data.
            first.statuses.set("peer-a", "offline");
            vi.useFakeTimers();
            try {
                vi.setSystemTime(Date.now() + 6_000);
                const offline = await getNodePortInventory(first.typed, "peer-a");
                expect(offline).toEqual({ status: "offline", entries: [], warnings: [], ingress: [] });
                const offlineFresh = await getNodePortInventory(first.typed, "peer-a", { fresh: true });
                expect(offlineFresh.status).toBe("offline");
                expect(offlineFresh.entries).toEqual([]);
                const opsOffline = await getOpsPorts(first.typed);
                const staleNode = opsOffline.find((node) => node.nodeId === "peer-a");
                expect(staleNode?.stale).toBe(true);
                expect(staleNode?.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);

                // A move preview does not authorize conflicts from the stale cache.
                const previewOffline = await previewMoveStackPorts(first.typed, 7, {
                    stackName: "web",
                    source: "",
                    target: "peer-a",
                });
                expect(previewOffline).toMatchObject({ supported: false, conflicts: [], ingressConflicts: [] });
            } finally {
                vi.useRealTimers();
            }

            // Capability advertised but inventory unreadable: fail closed for conflicts, stale for Ops only.
            first.statuses.set("peer-a", "online");
            reply = { ok: false, msg: "Node call timed out" };
            await expect(previewMoveStackPorts(first.typed, 7, { stackName: "web", source: "", target: "peer-a" })).rejects.toThrow(
                /Unable to read the port inventory of the target node/,
            );
            const unreachable = await getNodePortInventory(first.typed, "peer-a", { fresh: true });
            expect(unreachable).toEqual({ status: "unreachable", entries: [], warnings: [], ingress: [] });
            const opsUnreachable = await getOpsPorts(first.typed);
            const staleUnreachable = opsUnreachable.find((node) => node.nodeId === "peer-a");
            expect(staleUnreachable?.status).toBe("unreachable");
            expect(staleUnreachable?.stale).toBe(true);
            expect(staleUnreachable?.entries).toHaveLength(1);

            // A fresh online read in a new process wins over the persisted last-known snapshot.
            const next = makeHarness({
                peers: [peerRow("peer-a", "Peer A", undefined, ["port-inventory-v1"])],
                statuses: { "peer-a": "online" },
                portInventoryCache: repo,
            });
            next.setPeerHandler(async () => ({
                ok: true,
                ports: { nodeId: "peer-a", entries: [inventoryEntry("busy", "9090", true)], warnings: [], ingress: [] },
            }));
            const freshNodes = await getOpsPorts(next.typed);
            const freshPeer = freshNodes.find((node) => node.nodeId === "peer-a");
            expect(freshPeer?.stale).toBeUndefined();
            expect(freshPeer?.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
            expect(repo.get("peer-a")?.entries).toContain("9090");
        } finally {
            db.close();
        }
    });

    it("expires, prunes and skips corrupt persisted rows", async () => {
        const { db, repo } = openInventoryRepo();
        try {
            const first = makeHarness({
                peers: [
                    peerRow("peer-old", "Old", undefined, ["port-inventory-v1"]),
                    peerRow("peer-expired", "Expired", undefined, ["port-inventory-v1"]),
                    peerRow("peer-corrupt", "Corrupt", undefined, ["port-inventory-v1"]),
                ],
                statuses: { "peer-old": "online", "peer-expired": "online", "peer-corrupt": "online" },
                portInventoryCache: repo,
            });
            first.setPeerHandler(async (nodeId) => ({
                ok: true,
                ports: { nodeId, entries: [inventoryEntry("busy", "8080", true)], warnings: [], ingress: [] },
            }));
            await getOpsPorts(first.typed);

            const expired = new Date(Date.now() - PORT_INVENTORY_PERSIST_TTL_MS - 1000).toISOString();
            db.run("UPDATE port_inventory_cache SET captured_at = ? WHERE node_id = ?", [expired, "peer-old"]);
            db.run("UPDATE port_inventory_cache SET entries = ? WHERE node_id = ?", ["not json", "peer-corrupt"]);

            const second = makeHarness({
                peers: [
                    peerRow("peer-old", "Old", undefined, ["port-inventory-v1"]),
                    peerRow("peer-expired", "Expired", undefined, ["port-inventory-v1"]),
                    peerRow("peer-corrupt", "Corrupt", undefined, ["port-inventory-v1"]),
                ],
                portInventoryCache: repo,
            });
            const nodes = await getOpsPorts(second.typed);
            const expiredNode = nodes.find((node) => node.nodeId === "peer-old");
            const corruptNode = nodes.find((node) => node.nodeId === "peer-corrupt");
            const freshNode = nodes.find((node) => node.nodeId === "peer-expired");
            expect(expiredNode?.stale).toBeUndefined();
            expect(expiredNode?.entries).toEqual([]);
            expect(corruptNode?.stale).toBeUndefined();
            expect(corruptNode?.entries).toEqual([]);
            expect(freshNode?.stale).toBe(true);
            expect(repo.get("peer-old")).toBeUndefined();
            expect(repo.get("peer-corrupt")).toBeUndefined();
            expect(repo.get("peer-expired")).toBeTruthy();
            expect(repo.count()).toBeLessThanOrEqual(PORT_INVENTORY_PERSIST_MAX_NODES);
        } finally {
            db.close();
        }
    });

    it("recomputes local inventory after a restart instead of serving the persisted copy", async () => {
        const { dir, db, repo } = openInventoryRepo();
        const web = makeStack("web", "/virtual/stacks/web", RUNNING);
        let port = "8080";
        runCommandMock.mockImplementation(async (_file, args, options) => {
            if (args[0] === "ps") {
                return psResult([]);
            }
            if (options?.cwd === web.path) {
                return composeResult({ services: { app: { ports: [port + ":80"] } } });
            }
            return failedResult();
        });
        const first = makeHarness({ stacks: [web], portInventoryCache: repo });
        const live = await getLocalPortInventory(first.typed);
        expect(live.entries.map((entry) => entry.hostPort)).toEqual(["8080"]);
        expect(repo.get("node-a")?.entries).toContain("8080");
        db.close();

        port = "9090";
        const reopened = reopenInventoryRepo(dir);
        try {
            const second = makeHarness({ stacks: [web], portInventoryCache: reopened.repo });
            const fresh = await getLocalPortInventory(second.typed);
            expect(fresh.entries.map((entry) => entry.hostPort)).toEqual(["9090"]);
            expect(reopened.repo.get("node-a")?.entries).toContain("9090");
        } finally {
            reopened.db.close();
        }
    });
});
