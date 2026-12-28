import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PortBinding, PortInventoryEntry } from "../../common/ports";
import { RUNNING, UNKNOWN } from "../../common/util-common";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { runCommand } from "./commands";
import {
    applyPortRemapToBindings,
    describeActiveConflicts,
    extractComposePortBindings,
    findStackPortConflicts,
    getLocalPortInventory,
    getNodePortInventory,
    getOpsPorts,
    previewMoveStackPorts,
    validatePortRemap,
} from "./port-inventory";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));

const runCommandMock = vi.mocked(runCommand);
const tempDirs: string[] = [];

beforeEach(() => {
    runCommandMock.mockReset();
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

function makeHarness(options: { stacksDir?: string; stacks?: FakeStack[]; peers?: PeerRow[]; statuses?: Record<string, string> } = {}) {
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
        expect(runCommandMock).toHaveBeenCalledTimes(2);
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
        runCommandMock.mockResolvedValue(failedResult());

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
        runCommandMock.mockImplementation(async (_file, _args, options) => {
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
        expect(nodes[2].entries).toEqual([]);
        expect(nodes[3].entries).toEqual([]);
        expect(nodes.filter((node) => node.nodeId !== "peer-old" && node.nodeId !== "peer-off")).toBeTruthy();
        expect(harness.events.map((event) => event.nodeId + ":" + event.event)).toEqual([
            "peer-good:nodePorts",
            "peer-err:nodePorts",
            "peer-denied:nodePorts",
        ]);

        expect(await getNodePortInventory(harness.typed, "")).toMatchObject({ status: "local", entries: [] });
        expect(await getNodePortInventory(harness.typed, "peer-off")).toEqual({ status: "offline", entries: [], warnings: [] });
        expect(await getNodePortInventory(harness.typed, "unknown")).toEqual({ status: "offline", entries: [], warnings: [] });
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
        expect(oldTarget).toEqual({ supported: false, conflicts: [], sourceWarnings: [], targetWarnings: [] });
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
        const fromStackEnv = await getLocalPortInventory(harness.typed);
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
