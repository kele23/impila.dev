import { EventEmitter } from "node:events";
import fs, { promises as fsAsync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "../../common/log-rotation";
import { setActiveLogRotationConfig } from "./log-rotation-override";
import { runCommand, type CommandResult } from "./commands";
import * as snapshotStore from "./snapshot-store";
import { SNAPSHOT_STORE_EVENTS, SnapshotError, validateSnapshotId, type SnapshotManifest, type SnapshotPart } from "./snapshot-types";
import {
    createStackSnapshot,
    deleteStackSnapshot,
    listSnapshotTargets,
    listStackSnapshots,
    restoreSnapshotInPlace,
    restoreStackSnapshot,
    restoreStagedSnapshot,
} from "./snapshots";
import { acquireStackLocks } from "./stack-locks";
import type { TerminalSink } from "./terminals";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>();
    return { ...actual, spawn: vi.fn() };
});
vi.mock("./snapshot-store", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./snapshot-store")>();
    return {
        ...actual,
        getStoreInfo: vi.fn(actual.getStoreInfo),
        beginSnapshot: vi.fn(actual.beginSnapshot),
        writeSnapshotChunk: vi.fn(actual.writeSnapshotChunk),
        finalizeSnapshot: vi.fn(actual.finalizeSnapshot),
        abortSnapshot: vi.fn(actual.abortSnapshot),
        deleteSnapshot: vi.fn(actual.deleteSnapshot),
        listSnapshots: vi.fn(actual.listSnapshots),
        readSnapshotManifest: vi.fn(actual.readSnapshotManifest),
        readSnapshotChunk: vi.fn(actual.readSnapshotChunk),
    };
});

const runCommandMock = vi.mocked(runCommand);
const spawnMock = vi.mocked(spawn);
const storeMock = snapshotStore as unknown as Record<string, ReturnType<typeof vi.fn>>;
const STORE_FUNCTION_NAMES = [
    "getStoreInfo",
    "beginSnapshot",
    "writeSnapshotChunk",
    "finalizeSnapshot",
    "abortSnapshot",
    "deleteSnapshot",
    "listSnapshots",
    "readSnapshotManifest",
    "readSnapshotChunk",
];

interface FakeStack {
    name: string;
    path: string;
    isManagedByDockge: boolean;
    getOperation: ReturnType<typeof vi.fn>;
    getComposeOptions: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
}

function makeFakeStack(name: string, stackPath: string, overrides: Partial<FakeStack> = {}): FakeStack {
    return {
        name,
        path: stackPath,
        isManagedByDockge: true,
        getOperation: vi.fn(() => undefined),
        getComposeOptions: vi.fn((command: string, ...extra: string[]) => ["compose", command, ...extra]),
        stop: vi.fn(async () => 0),
        start: vi.fn(async () => 0),
        ...overrides,
    };
}

function peerRow(nodeId: string, name: string, scopes = ["read", "write", "admin"]): PeerRow {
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
        capabilities: "[]",
        gateway_data: null,
        created_at: now,
        updated_at: now,
    };
}

const sink = {
    id: "session-1",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
} satisfies TerminalSink;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

type PeerHandler = (nodeId: string, event: string, args: unknown[]) => Promise<Record<string, unknown>>;

const unexpectedPeerHandler: PeerHandler = async () => ({ ok: false, msg: "unexpected event" });

function makeHarness(options: { snapshotHelperImage?: string } = {}) {
    const stacks = new Map<string, FakeStack>();
    const peers = new Map<string, PeerRow>();
    const statuses = new Map<string, string>();
    const peerEvents: Array<{ nodeId: string; event: string; args: unknown[] }> = [];
    let peerHandler: PeerHandler = unexpectedPeerHandler;
    const runtime = {
        config: {
            dataDir: "",
            stacksDir,
            backupDir,
            snapshotHelperImage: options.snapshotHelperImage ?? "helper:test",
        },
        nodeIdentity: {
            getLocalInfo: () => ({ nodeId: "node-a", name: "node-a", url: null, fingerprint: "fp" }),
        },
        packageVersion: "1.2.3",
        settings: { get: vi.fn(async (_key: string): Promise<unknown> => undefined) },
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = stacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
        },
        peers: {
            get: (nodeId: string) => peers.get(nodeId),
            list: () => Array.from(peers.values()),
        },
        peerManager: {
            hasPeer: (nodeId: string) => peers.has(nodeId),
            getStatus: (nodeId: string) => statuses.get(nodeId) ?? "offline",
            call: vi.fn((nodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
                peerEvents.push({ nodeId, event, args });
                void peerHandler(nodeId, event, args).then(
                    (reply) => onReply([reply]),
                    (error) => onReply([{ ok: false, msg: messageOf(error) }]),
                );
            }),
        },
        sendStackList: vi.fn(async () => {}),
        accessControl: { setStackTagsInternal: vi.fn() },
        authz: { getStackTags: vi.fn(() => ["media"]) },
    };
    return {
        runtime,
        typed: runtime as unknown as Runtime,
        stacks,
        peers,
        statuses,
        peerEvents,
        setPeerHandler(handler: PeerHandler) {
            peerHandler = handler;
        },
    };
}

function commandResult(overrides: Partial<CommandResult> = {}): CommandResult {
    return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        timedOut: false,
        ...overrides,
    };
}

interface DockerOptions {
    configs?: Array<{ cwd: string; config: unknown }>;
    psOutput?: string;
    psFailure?: string;
    volumes?: string[];
    volumeInspectFailure?: string;
    imageInspect?: string;
}

function installDocker(options: DockerOptions = {}) {
    const volumes = new Set(options.volumes ?? []);
    const inspectedVolumes: string[] = [];
    const createdVolumes: Array<{ name: string; args: string[] }> = [];
    const removedVolumes: string[] = [];
    const removedContainers: string[] = [];
    runCommandMock.mockImplementation(async (file, args, opts = {}) => {
        if (file !== "docker") {
            return commandResult({ code: 1, stderr: "unexpected executable " + file });
        }
        if (args[0] === "compose" && args.includes("config") && args.includes("json")) {
            const config = options.configs?.find((entry) => path.resolve(entry.cwd) === path.resolve(opts.cwd ?? ""));
            if (!config) {
                return commandResult({ code: 1, stderr: "no config for cwd " + (opts.cwd ?? "") });
            }
            return commandResult({ stdout: JSON.stringify(config.config) });
        }
        if (args[0] === "compose" && args.includes("ps")) {
            if (options.psFailure !== undefined) {
                return commandResult({ code: 1, stderr: options.psFailure });
            }
            return commandResult({ stdout: options.psOutput ?? "" });
        }
        if (args[0] === "volume" && args[1] === "inspect") {
            const name = String(args[2]);
            inspectedVolumes.push(name);
            if (options.volumeInspectFailure !== undefined) {
                return commandResult({ code: 1, stderr: options.volumeInspectFailure });
            }
            if (volumes.has(name)) {
                return commandResult({ stdout: name });
            }
            return commandResult({ code: 1, stderr: "Error: No such volume: " + name });
        }
        if (args[0] === "volume" && args[1] === "create") {
            const name = String(args[args.length - 1]);
            volumes.add(name);
            createdVolumes.push({ name, args: [...args] });
            return commandResult({ stdout: name });
        }
        if (args[0] === "volume" && args[1] === "rm") {
            const name = String(args[2]);
            volumes.delete(name);
            removedVolumes.push(name);
            return commandResult({ stdout: name });
        }
        if (args[0] === "rm" && args[1] === "-f") {
            const name = String(args[2]);
            removedContainers.push(name);
            return commandResult({ stdout: name });
        }
        if (args[0] === "inspect") {
            if (typeof options.imageInspect === "string") {
                return commandResult({ stdout: options.imageInspect });
            }
            return commandResult({ code: 1, stderr: "Error: No such object" });
        }
        return commandResult({ code: 1, stderr: "unexpected docker args: " + args.join(" ") });
    });
    return { volumes, inspectedVolumes, createdVolumes, removedVolumes, removedContainers };
}

function makeCaptureChild(options: { chunks?: Buffer[]; exitCode?: number; stderrText?: string } = {}) {
    const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: PassThrough;
        kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = vi.fn();
    setImmediate(() => {
        for (const chunk of options.chunks ?? []) {
            child.stdout.write(chunk);
        }
        child.stdout.end();
        if (options.stderrText) {
            child.stderr.write(options.stderrText);
        }
        child.stderr.end();
        setImmediate(() => child.emit("close", options.exitCode ?? 0, null));
    });
    return child;
}

function makeRestoreChild(options: { exitCode?: number; stderrText?: string } = {}) {
    const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: PassThrough;
        kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = vi.fn();
    const chunks: Buffer[] = [];
    let captured = Buffer.alloc(0);
    child.stdin.on("data", (raw: Buffer) => {
        chunks.push(Buffer.from(raw));
    });
    child.stdin.on("end", () => {
        captured = Buffer.concat(chunks);
        if (options.stderrText) {
            child.stderr.write(options.stderrText);
        }
        child.stderr.end();
        setImmediate(() => child.emit("close", options.exitCode ?? 0, null));
    });
    return { child, getCaptured: () => captured };
}

function makeCloseChild(options: { exitCode?: number; stderrText?: string } = {}) {
    const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: PassThrough;
        kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = vi.fn();
    setImmediate(() => {
        if (options.stderrText) {
            child.stderr.write(options.stderrText);
        }
        child.stderr.end();
        setImmediate(() => child.emit("close", options.exitCode ?? 0, null));
    });
    return child;
}

function sha256Hex(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

let root = "";
let stacksDir = "";
let backupDir = "";

beforeEach(async () => {
    root = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-snapshots-"));
    stacksDir = path.join(root, "stacks");
    backupDir = path.join(root, "backups");
    await fsAsync.mkdir(stacksDir);
    await fsAsync.mkdir(backupDir);
    runCommandMock.mockReset();
    spawnMock.mockReset();
    const actual = await vi.importActual<typeof import("./snapshot-store")>("./snapshot-store");
    for (const name of STORE_FUNCTION_NAMES) {
        const fn = storeMock[name];
        fn.mockReset();
        fn.mockImplementation((actual as unknown as Record<string, unknown>)[name] as never);
    }
});

afterEach(async () => {
    setActiveLogRotationConfig(null);
    vi.restoreAllMocks();
    await fsAsync.rm(root, { recursive: true, force: true });
});

async function writeSnapshotFixture(
    storeRoot: string,
    stackName: string,
    snapshotId: string,
    options: { files: Record<string, string>; volumes?: Record<string, Buffer>; ownerNodeId?: string },
): Promise<SnapshotManifest> {
    const actual = await vi.importActual<typeof import("./snapshot-store")>("./snapshot-store");
    const ownerNodeId = options.ownerNodeId ?? "node-a";
    await actual.beginSnapshot(storeRoot, ownerNodeId, stackName, snapshotId);
    const parts: SnapshotPart[] = [];
    for (const rel of Object.keys(options.files).sort()) {
        const content = Buffer.from(options.files[rel], "utf8");
        const storePath = "stack/" + rel;
        await actual.writeSnapshotChunk(
            storeRoot,
            ownerNodeId,
            stackName,
            snapshotId,
            storePath,
            0,
            content.length === 0 ? Buffer.alloc(0) : content,
        );
        parts.push({
            path: storePath,
            kind: "stack-file",
            size: content.length,
            sha256: sha256Hex(content),
        });
    }
    const volumeKeys = Object.keys(options.volumes ?? {}).sort();
    for (const key of volumeKeys) {
        const content = (options.volumes as Record<string, Buffer>)[key];
        const storePath = "volumes/" + key + ".tar.gz";
        await actual.writeSnapshotChunk(
            storeRoot,
            ownerNodeId,
            stackName,
            snapshotId,
            storePath,
            0,
            content.length === 0 ? Buffer.alloc(0) : content,
        );
        parts.push({
            path: storePath,
            kind: "volume",
            volumeKey: key,
            size: content.length,
            sha256: sha256Hex(content),
        });
    }
    const manifest: SnapshotManifest = {
        format: 1,
        snapshotId,
        stackName,
        createdAt: new Date().toISOString(),
        nodeId: ownerNodeId,
        impilaVersion: "1.2.3",
        consistency: "stopped",
        compose: {
            projectName: stackName,
            volumes: volumeKeys.map((key) => ({ key, name: stackName + "_" + key, external: false })),
        },
        parts,
        warnings: [],
    };
    await actual.finalizeSnapshot(storeRoot, ownerNodeId, stackName, snapshotId, manifest);
    return manifest;
}

describe("listSnapshotTargets", () => {
    it("returns the local target first and paired peers sorted by label with online state", async () => {
        const harness = makeHarness();
        harness.peers.set("node-z", peerRow("node-z", "Zeta"));
        harness.peers.set("node-a", peerRow("node-a", "Alpha"));
        harness.statuses.set("node-z", "offline");
        harness.statuses.set("node-a", "online");

        const targets = await listSnapshotTargets(harness.typed, { stackName: "web" });
        expect(targets).toEqual([
            { id: "local", kind: "local", label: "This node", online: true, location: backupDir },
            { id: "node-a", kind: "peer", label: "Alpha", online: true },
            { id: "node-z", kind: "peer", label: "Zeta", online: false },
        ]);
        await expect(listSnapshotTargets(harness.typed, { stackName: "../bad" })).rejects.toBeInstanceOf(SnapshotError);
    });
});

describe("createStackSnapshot", () => {
    it("captures stack files, warns about excluded volumes/mounts and lists the snapshot", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(path.join(stackDir, "sub", "deep"), { recursive: true });
        const composeContent = "services:\n  app:\n    image: nginx\n";
        const nestedContent = "hello snapshot";
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), composeContent);
        await fsAsync.writeFile(path.join(stackDir, "empty.txt"), "");
        await fsAsync.writeFile(path.join(stackDir, "sub", "deep", "app.conf"), nestedContent);
        await fsAsync.writeFile(
            path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME),
            'services:\n  app:\n    logging:\n      options: { max-size: 10m, max-file: "3" }\n',
        );
        await fsAsync.writeFile(path.join(stackDir, LOG_ROTATION_TEMP_PREFIX + "123-1"), "partial\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);

        installDocker({
            configs: [
                {
                    cwd: stackDir,
                    config: {
                        name: "web",
                        volumes: {
                            shared: { external: true, name: "shared_vol" },
                            missing: {},
                        },
                        services: {
                            app: {
                                volumes: ["/var/run/anonymous", "./config:/cfg"],
                            },
                        },
                    },
                },
            ],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not be spawned without captured volumes");
        }) as never);

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        validateSnapshotId(summary.snapshotId);
        expect(summary.stackName).toBe("web");
        expect(summary.consistency).toBe("stopped");
        expect(summary.volumes).toEqual([]);
        expect(summary.nodeId).toBe("node-a");
        expect(summary.impilaVersion).toBe("1.2.3");
        expect(storeMock.beginSnapshot).toHaveBeenCalledWith(backupDir, "node-a", "web", summary.snapshotId);
        expect(summary.warnings.some((warning) => warning.includes("External volume 'shared'"))).toBe(true);
        expect(summary.warnings.some((warning) => warning.includes("Volume 'missing'"))).toBe(true);
        expect(summary.warnings.some((warning) => warning.includes("anonymous volume"))).toBe(true);
        expect(summary.warnings.some((warning) => warning.includes("inside the stack directory"))).toBe(false);
        expect(stack.stop).not.toHaveBeenCalled();
        expect(stack.start).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();

        const snapshotDir = path.join(backupDir, "node-a", "web", summary.snapshotId);
        const manifest = JSON.parse(await fsAsync.readFile(path.join(snapshotDir, "manifest.json"), "utf8")) as SnapshotManifest;
        expect(manifest.format).toBe(1);
        expect(manifest.snapshotId).toBe(summary.snapshotId);
        expect(manifest.stackName).toBe("web");
        expect(manifest.nodeId).toBe("node-a");
        expect(manifest.impilaVersion).toBe("1.2.3");
        expect(manifest.consistency).toBe("stopped");
        expect(manifest.compose.projectName).toBe("web");
        expect(manifest.compose.volumes).toEqual([
            { key: "missing", name: "web_missing", external: false },
            { key: "shared", name: "shared_vol", external: true },
        ]);
        expect(manifest.parts.map((part) => part.path)).toEqual(["stack/compose.yaml", "stack/empty.txt", "stack/sub/deep/app.conf"]);
        const expected = new Map<string, Buffer>([
            ["stack/compose.yaml", Buffer.from(composeContent)],
            ["stack/empty.txt", Buffer.alloc(0)],
            ["stack/sub/deep/app.conf", Buffer.from(nestedContent)],
        ]);
        for (const part of manifest.parts) {
            expect(part.kind).toBe("stack-file");
            const content = expected.get(part.path) as Buffer;
            expect(part.size).toBe(content.length);
            expect(part.sha256).toBe(sha256Hex(content));
            const stored = await fsAsync.readFile(path.join(snapshotDir, part.path));
            expect(stored.equals(content)).toBe(true);
        }
        expect(summary.sizeBytes).toBe(Buffer.byteLength(composeContent) + Buffer.byteLength(nestedContent));

        const listed = await listStackSnapshots(harness.typed, { stackName: "web" });
        expect(listed).toEqual([summary]);
    });

    it("does not warn for a bind mount inside the stack directory", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "wireguard");
        await fsAsync.mkdir(path.join(stackDir, "config"), { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services:\n  wireguard:\n    image: wg\n");
        const stack = makeFakeStack("wireguard", stackDir);
        harness.stacks.set("wireguard", stack);
        installDocker({
            configs: [
                {
                    cwd: stackDir,
                    config: { name: "wireguard", services: { wireguard: { volumes: ["./config:/config"] } } },
                },
            ],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not be spawned without captured volumes");
        }) as never);

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "wireguard" });
        expect(summary.volumes).toEqual([]);
        expect(summary.warnings).toEqual([]);
    });

    it("skips warnings for read-only bind mounts and still warns for writable ones", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "wireguard");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services:\n  wireguard:\n    image: wg\n");
        harness.stacks.set("wireguard", makeFakeStack("wireguard", stackDir));
        installDocker({
            configs: [
                {
                    cwd: stackDir,
                    config: {
                        name: "wireguard",
                        services: {
                            wireguard: {
                                volumes: [
                                    "/lib/modules:/lib/modules:ro",
                                    { type: "bind", source: "/etc/localtime", target: "/etc/localtime", read_only: true },
                                    { type: "tmpfs", target: "/tmp" },
                                    "/var/lib/wireguard:/data",
                                ],
                            },
                        },
                    },
                },
            ],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not be spawned without captured volumes");
        }) as never);

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "wireguard" });
        expect(summary.warnings).toHaveLength(1);
        expect(summary.warnings[0]).toContain("/var/lib/wireguard");
    });

    it("stops a running stack, aborts the partial snapshot and restarts on upload failure", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        await fsAsync.writeFile(path.join(stackDir, "data.txt"), "12345");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);

        installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }],
            psOutput: JSON.stringify({ Name: "web-app-1", Service: "app", State: "running", Health: "" }) + "\n",
        });
        const actual = await vi.importActual<typeof import("./snapshot-store")>("./snapshot-store");
        let writes = 0;
        storeMock.writeSnapshotChunk.mockImplementation(async (...args: unknown[]) => {
            writes += 1;
            if (writes === 2) {
                throw new Error("store write failed");
            }
            return actual.writeSnapshotChunk(...(args as Parameters<typeof actual.writeSnapshotChunk>));
        });

        let caught: unknown;
        try {
            await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("store write failed");
        expect(messageOf(caught)).toContain("The source stack was restarted");
        expect(writes).toBe(2);
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);
        expect(stack.stop.mock.invocationCallOrder[0]).toBeLessThan(stack.start.mock.invocationCallOrder[0]);
        expect(storeMock.abortSnapshot).toHaveBeenCalledTimes(1);
        expect(storeMock.abortSnapshot.mock.invocationCallOrder[0]).toBeLessThan(stack.start.mock.invocationCallOrder[0]);
        const abortArgs = storeMock.abortSnapshot.mock.calls[0];
        expect(abortArgs[0]).toBe(backupDir);
        expect(abortArgs[1]).toBe("node-a");
        expect(abortArgs[2]).toBe("web");
        validateSnapshotId(abortArgs[3]);
        const leftovers = await fsAsync.readdir(path.join(backupDir, "node-a", "web")).catch(() => [] as string[]);
        expect(leftovers).toEqual([]);
        expect(await listStackSnapshots(harness.typed, { stackName: "web" })).toEqual([]);
    });

    it("keeps a running source stopped and notifies onSourceStopped when keepStopped is set", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }],
            psOutput: JSON.stringify({ Name: "web-app-1", Service: "app", State: "running", Health: "" }) + "\n",
        });
        const onSourceStopped = vi.fn();

        const summary = await createStackSnapshot(
            harness.typed,
            sink,
            { userId: 1, endpoint: "" },
            { stackName: "web", keepStopped: true, onSourceStopped },
        );
        expect(summary.consistency).toBe("stopped");
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).not.toHaveBeenCalled();
        expect(onSourceStopped).toHaveBeenCalledTimes(1);
    });

    it("does not call onSourceStopped when the source stack was not running", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }],
            psOutput: "",
        });
        const onSourceStopped = vi.fn();

        await createStackSnapshot(
            harness.typed,
            sink,
            { userId: 1, endpoint: "" },
            { stackName: "web", keepStopped: true, onSourceStopped },
        );
        expect(stack.stop).not.toHaveBeenCalled();
        expect(stack.start).not.toHaveBeenCalled();
        expect(onSourceStopped).not.toHaveBeenCalled();
    });

    it("notifies onFinalized before a failed post-finalize restart and keeps the created snapshot", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir, {
            start: vi.fn(async () => {
                throw new Error("restart boom");
            }),
        });
        harness.stacks.set("web", stack);
        installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }],
            psOutput: JSON.stringify({ Name: "web-app-1", Service: "app", State: "running", Health: "" }) + "\n",
        });
        const finalized = vi.fn();
        let caught: unknown;
        try {
            await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web", onFinalized: finalized });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("restarting the stack failed: restart boom");
        expect(finalized).toHaveBeenCalledTimes(1);
        const summary = finalized.mock.calls[0][0] as { snapshotId: string };
        validateSnapshotId(summary.snapshotId);
        expect((await listStackSnapshots(harness.typed, { stackName: "web" })).map((entry) => entry.snapshotId)).toEqual([
            summary.snapshotId,
        ]);
    });

    it("captures a declared volume through the helper container with a verified hash", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        const helperBytes = Buffer.from("fake-compressed-tar-stream-bytes");
        installDocker({
            configs: [
                {
                    cwd: stackDir,
                    config: {
                        name: "web",
                        volumes: { data: {} },
                        services: { app: { volumes: ["data:/var/lib/data"] } },
                    },
                },
            ],
            volumes: ["web_data"],
        });
        spawnMock.mockImplementation((() => makeCaptureChild({ chunks: [helperBytes] })) as never);

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        expect(summary.volumes).toEqual(["data"]);
        expect(summary.warnings).toEqual([]);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        const spawnCall = spawnMock.mock.calls[0];
        expect(spawnCall[0]).toBe("docker");
        expect(spawnCall[1]).toEqual([
            "run",
            "--rm",
            "--name",
            expect.stringMatching(/^impila-snapshot-[0-9a-f]+$/),
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "DAC_OVERRIDE",
            "--cap-add",
            "DAC_READ_SEARCH",
            "-v",
            "web_data:/data:ro",
            "--entrypoint",
            "tar",
            "helper:test",
            "-C",
            "/data",
            "-czf",
            "-",
            ".",
        ]);

        const snapshotDir = path.join(backupDir, "node-a", "web", summary.snapshotId);
        const manifest = JSON.parse(await fsAsync.readFile(path.join(snapshotDir, "manifest.json"), "utf8")) as SnapshotManifest;
        const volumePart = manifest.parts.find((part) => part.kind === "volume");
        expect(volumePart).toEqual({
            path: "volumes/data.tar.gz",
            kind: "volume",
            volumeKey: "data",
            size: helperBytes.length,
            sha256: sha256Hex(helperBytes),
        });
        const stored = await fsAsync.readFile(path.join(snapshotDir, "volumes", "data.tar.gz"));
        expect(stored.equals(helperBytes)).toBe(true);
        expect(summary.sizeBytes).toBe(Buffer.byteLength("services: {}\n") + helperBytes.length);
    });

    it("fails preflight when the backup store has less than 64 MiB of free space", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        installDocker({ configs: [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }] });
        storeMock.getStoreInfo.mockResolvedValue({ freeBytes: 64 * 1024 * 1024, totalBytes: 128 * 1024 * 1024 });

        let caught: unknown;
        try {
            await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("The backup store has less than 64 MiB of free space");
        expect(stack.stop).not.toHaveBeenCalled();
        expect(storeMock.beginSnapshot).not.toHaveBeenCalled();
    });

    it("fails closed when docker volume inspect fails for a reason other than a missing volume", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: { data: {} }, services: {} } }],
            volumeInspectFailure: "permission denied while inspecting volume",
        });

        await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" })).rejects.toThrow(
            /permission denied/,
        );
        expect(stack.stop).not.toHaveBeenCalled();
        expect(storeMock.beginSnapshot).not.toHaveBeenCalled();
    });

    it("fails closed when docker compose ps fails or returns unparseable output", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        const configs = [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }];

        installDocker({ configs, psFailure: "Cannot connect to the Docker daemon" });
        await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" })).rejects.toThrow(
            /Docker daemon/,
        );
        expect(stack.stop).not.toHaveBeenCalled();

        installDocker({ configs, psOutput: "{not valid json" });
        await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" })).rejects.toThrow(
            /Failed to parse the stack service status/,
        );
        expect(stack.stop).not.toHaveBeenCalled();
        expect(storeMock.beginSnapshot).not.toHaveBeenCalled();
    });

    it("parses pretty-printed service arrays and treats exited/dead/created as stopped", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        const configs = [{ cwd: stackDir, config: { name: "web", volumes: {}, services: {} } }];

        installDocker({
            configs,
            psOutput: JSON.stringify([{ Name: "web-app-1", Service: "app", State: "running", Health: "" }], null, 2),
        });
        await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);

        installDocker({
            configs,
            psOutput: JSON.stringify([{ State: "exited" }, { State: "dead" }, { State: "created" }], null, 2),
        });
        await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);
        expect((await listStackSnapshots(harness.typed, { stackName: "web" })).length).toBe(2);
    });

    it("removes the helper container when the capture helper fails", async () => {
        const harness = makeHarness();
        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(stackDir, { recursive: true });
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), "services: {}\n");
        const stack = makeFakeStack("web", stackDir);
        harness.stacks.set("web", stack);
        const docker = installDocker({
            configs: [{ cwd: stackDir, config: { name: "web", volumes: { data: {} }, services: {} } }],
            volumes: ["web_data"],
        });
        spawnMock.mockImplementation((() => makeCaptureChild({ exitCode: 1, stderrText: "tar failed" })) as never);

        let caught: unknown;
        try {
            await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("tar failed");
        const spawnArgs = spawnMock.mock.calls[0][1] as string[];
        const nameIndex = spawnArgs.indexOf("--name");
        expect(nameIndex).toBeGreaterThan(-1);
        const helperName = spawnArgs[nameIndex + 1];
        expect(helperName).toMatch(/^impila-snapshot-[0-9a-f]+$/);
        expect(docker.removedContainers).toContain(helperName);
        expect(storeMock.abortSnapshot).toHaveBeenCalledTimes(1);
        const leftovers = await fsAsync.readdir(path.join(backupDir, "node-a", "web")).catch(() => [] as string[]);
        expect(leftovers).toEqual([]);
    });
});

describe("restoreStackSnapshot", () => {
    it("restores files to a new stack, copies tags and refreshes the stack list", async () => {
        const harness = makeHarness();
        const sourceDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(path.join(sourceDir, "config"), { recursive: true });
        const composeContent = "services:\n  app:\n    image: nginx\n";
        await fsAsync.writeFile(path.join(sourceDir, "compose.yaml"), composeContent);
        await fsAsync.writeFile(path.join(sourceDir, "config", "app.conf"), "port=8080\n");
        await fsAsync.writeFile(path.join(sourceDir, "empty.txt"), "");
        const sourceStack = makeFakeStack("web", sourceDir);
        harness.stacks.set("web", sourceStack);
        const targetDir = path.join(stacksDir, "restored");
        installDocker({
            configs: [
                { cwd: sourceDir, config: { name: "web", volumes: {}, services: {} } },
                { cwd: targetDir, config: { name: "restored", volumes: {}, services: {} } },
            ],
        });

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 7, endpoint: "" }, { stackName: "web" });
        const result = await restoreStackSnapshot(
            harness.typed,
            sink,
            { userId: 7, endpoint: "" },
            {
                stackName: "web",
                snapshotId: summary.snapshotId,
                targetStackName: "restored",
            },
        );
        expect(result).toEqual({ stackName: "restored" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        expect(await fsAsync.readFile(path.join(targetDir, "config", "app.conf"), "utf8")).toBe("port=8080\n");
        expect(await fsAsync.readFile(path.join(targetDir, "empty.txt"), "utf8")).toBe("");
        expect(harness.runtime.authz.getStackTags).toHaveBeenCalledWith("", "web");
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(7, "", "restored", ["media"]);
        expect(harness.runtime.sendStackList).toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        // No target stack object was loaded, so the restored stack stayed stopped.
        expect(harness.stacks.has("restored")).toBe(false);
        // Source files are untouched.
        expect(await fsAsync.readFile(path.join(sourceDir, "compose.yaml"), "utf8")).toBe(composeContent);
    });

    it("regenerates the log rotation override after restoring and before optional start", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abcd";
        const composeContent = "services:\n  app:\n    image: nginx\n";
        await writeSnapshotFixture(backupDir, "web", snapshotId, { files: { "compose.yaml": composeContent } });
        harness.runtime.settings.get.mockImplementation(async (key: string) =>
            key === "ops" ? { logRotation: { enabled: true, maxSize: "20m", maxFiles: 4 } } : undefined,
        );
        const targetDir = path.join(stacksDir, "restored");
        const targetStack = makeFakeStack("restored", targetDir);
        let targetLookups = 0;
        harness.runtime.stackService.getStack.mockImplementation(async (name: string) => {
            if (name === "restored") {
                targetLookups += 1;
                if (targetLookups === 1) {
                    throw new Error("Stack not found");
                }
                return targetStack;
            }
            const stack = harness.stacks.get(name);
            if (!stack) {
                throw new Error("Stack not found");
            }
            return stack;
        });
        targetStack.start.mockImplementation(async () => {
            expect(fs.existsSync(path.join(targetDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
            return 0;
        });
        installDocker({
            configs: [{ cwd: targetDir, config: { name: "restored", volumes: {}, services: {} } }],
        });
        const result = await restoreStackSnapshot(
            harness.typed,
            sink,
            { userId: 7, endpoint: "" },
            { stackName: "web", snapshotId, targetStackName: "restored", start: true },
        );
        expect(result).toEqual({ stackName: "restored" });
        expect(targetStack.start).toHaveBeenCalledTimes(1);
        const override = await fsAsync.readFile(path.join(targetDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8");
        expect(override).toContain("max-size: 20m");
        expect(override).toContain('max-file: "4"');
        expect(harness.typed.settings.get).toHaveBeenCalledWith("ops");
    });

    it("creates declared target volumes with compose labels and extracts the archive", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abcd";
        const volumeBytes = Buffer.from("stored-volume-tar-gz");
        const composeContent = "services: {}\n";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent },
            volumes: { data: volumeBytes },
        });
        const targetDir = path.join(stacksDir, "restored2");
        const docker = installDocker({
            configs: [{ cwd: targetDir, config: { name: "restored2", volumes: { data: {} }, services: {} } }],
        });
        const restoreChild = makeRestoreChild();
        spawnMock.mockImplementation((() => restoreChild.child) as never);

        const result = await restoreStackSnapshot(
            harness.typed,
            sink,
            { userId: 9, endpoint: "" },
            { stackName: "web", snapshotId, targetStackName: "restored2" },
        );
        expect(result).toEqual({ stackName: "restored2" });
        expect(docker.createdVolumes).toHaveLength(1);
        expect(docker.createdVolumes[0].name).toBe("restored2_data");
        expect(docker.createdVolumes[0].args).toContain("com.docker.compose.project=restored2");
        expect(docker.createdVolumes[0].args).toContain("com.docker.compose.volume=data");
        expect(docker.volumes.has("restored2_data")).toBe(true);
        expect(restoreChild.getCaptured().equals(volumeBytes)).toBe(true);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(spawnMock.mock.calls[0][0]).toBe("docker");
        expect(spawnMock.mock.calls[0][1]).toEqual([
            "run",
            "--rm",
            "--name",
            expect.stringMatching(/^impila-snapshot-[0-9a-f]+$/),
            "-i",
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "CHOWN",
            "--cap-add",
            "DAC_OVERRIDE",
            "--cap-add",
            "FOWNER",
            "--cap-add",
            "SETUID",
            "--cap-add",
            "SETGID",
            "-v",
            "restored2_data:/data",
            "--entrypoint",
            "tar",
            "helper:test",
            "-C",
            "/data",
            "-xzf",
            "-",
        ]);
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
    });

    it("rejects an existing target stack without writing or deleting anything", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abce";
        await writeSnapshotFixture(backupDir, "web", snapshotId, { files: { "compose.yaml": "services: {}\n" } });
        const existingDir = path.join(stacksDir, "restored");
        await fsAsync.mkdir(existingDir);
        await fsAsync.writeFile(path.join(existingDir, "keep.txt"), "keep");
        harness.stacks.set("restored", makeFakeStack("restored", existingDir));

        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "restored",
                },
            ),
        ).rejects.toThrow(/Stack already exists/);
        expect(storeMock.readSnapshotManifest).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(await fsAsync.readFile(path.join(existingDir, "keep.txt"), "utf8")).toBe("keep");
    });

    it("refuses to overwrite an existing target volume and removes the target directory", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abcf";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
            volumes: { data: Buffer.from("v") },
        });
        const targetDir = path.join(stacksDir, "restored2");
        const docker = installDocker({
            configs: [{ cwd: targetDir, config: { name: "restored2", volumes: { data: {} }, services: {} } }],
            volumes: ["restored2_data"],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not run when the volume exists");
        }) as never);

        let caught: unknown;
        try {
            await restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "restored2",
                },
            );
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("Target volume already exists: restored2_data");
        expect(spawnMock).not.toHaveBeenCalled();
        expect(docker.createdVolumes).toHaveLength(0);
        expect(docker.removedVolumes).toEqual([]);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();
    });

    it("cleans up the target stack directory on a stack file checksum mismatch", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdg";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
        });
        const storedFile = path.join(backupDir, "node-a", "web", snapshotId, "stack", "compose.yaml");
        await fsAsync.writeFile(storedFile, "services: {X}\n");
        const targetDir = path.join(stacksDir, "checksummed");
        installDocker();
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not run for a stack file checksum failure");
        }) as never);

        let caught: unknown;
        try {
            await restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "checksummed",
                },
            );
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toMatch(/checksum mismatch/i);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();
    });

    it("rejects manifest path traversal and never creates the target stack", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdh";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
        });
        const manifestPath = path.join(backupDir, "node-a", "web", snapshotId, "manifest.json");
        const manifest = JSON.parse(await fsAsync.readFile(manifestPath, "utf8")) as SnapshotManifest;
        manifest.parts[0].path = "stack/../../escape.txt";
        await fsAsync.writeFile(manifestPath, JSON.stringify(manifest));
        installDocker();

        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "traversal",
                },
            ),
        ).rejects.toBeInstanceOf(SnapshotError);
        await expect(fsAsync.stat(path.join(stacksDir, "traversal"))).rejects.toThrow();
        await expect(fsAsync.stat(path.join(root, "escape.txt"))).rejects.toThrow();
    });

    it("reports a failed optional start without deleting restored data", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdj";
        const composeContent = "services: {}\n";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent },
        });
        const targetDir = path.join(stacksDir, "startfail");
        installDocker({
            configs: [{ cwd: targetDir, config: { name: "startfail", volumes: {}, services: {} } }],
        });
        const targetStack = makeFakeStack("startfail", targetDir, {
            start: vi.fn(async () => {
                throw new Error("boom");
            }),
        });
        vi.mocked(harness.runtime.stackService.getStack).mockImplementation(async (name: string) => {
            if (name === "startfail" && fs.existsSync(targetDir)) {
                return targetStack as never;
            }
            throw new Error("Stack not found");
        });

        let caught: unknown;
        try {
            await restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "startfail",
                    start: true,
                },
            );
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SnapshotError);
        expect(messageOf(caught)).toContain("Stack was restored but failed to start: boom");
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        expect(targetStack.start).toHaveBeenCalledTimes(1);
    });

    it("rejects restoring a snapshot into an external target volume", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdn";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
            volumes: { data: Buffer.from("v") },
        });
        const targetDir = path.join(stacksDir, "restored2");
        const docker = installDocker({
            configs: [
                {
                    cwd: targetDir,
                    config: { name: "restored2", volumes: { data: { external: true, name: "existing_ext" } }, services: {} },
                },
            ],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not run for an external target volume");
        }) as never);

        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "restored2",
                },
            ),
        ).rejects.toThrow("Cannot restore into the external volume existing_ext");
        expect(spawnMock).not.toHaveBeenCalled();
        expect(docker.inspectedVolumes).not.toContain("existing_ext");
        expect(docker.createdVolumes).toHaveLength(0);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();
    });

    it("rejects an invalid resolved target volume name before touching Docker", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdp";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
            volumes: { data: Buffer.from("v") },
        });
        const targetDir = path.join(stacksDir, "restored2");
        const docker = installDocker({
            configs: [
                {
                    cwd: targetDir,
                    config: { name: "restored2", volumes: { data: { name: "Bad Volume!" } }, services: {} },
                },
            ],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not run for an invalid target volume name");
        }) as never);

        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "restored2",
                },
            ),
        ).rejects.toThrow("Invalid target volume name");
        expect(spawnMock).not.toHaveBeenCalled();
        expect(docker.inspectedVolumes).toEqual([]);
        expect(docker.createdVolumes).toHaveLength(0);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();
    });

    it("rejects a manifest owned by a different node", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdl";
        const manifest: SnapshotManifest = {
            format: 1,
            snapshotId,
            stackName: "web",
            createdAt: new Date().toISOString(),
            nodeId: "other-node",
            impilaVersion: "1.2.3",
            consistency: "stopped",
            compose: { projectName: "web", volumes: [] },
            parts: [{ path: "stack/compose.yaml", kind: "stack-file", size: 1, sha256: "0".repeat(64) }],
            warnings: [],
        };
        storeMock.readSnapshotManifest.mockResolvedValue(manifest);
        installDocker();

        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "othernode",
                },
            ),
        ).rejects.toThrow(/different node/i);
        expect(spawnMock).not.toHaveBeenCalled();
        await expect(fsAsync.stat(path.join(stacksDir, "othernode"))).rejects.toThrow();
    });
});

describe("restoreStagedSnapshot", () => {
    it("rejects a staged snapshot whose manifest belongs to a different owner", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120001-abcd";
        const manifest: SnapshotManifest = {
            format: 1,
            snapshotId,
            stackName: "web",
            createdAt: new Date().toISOString(),
            nodeId: "node-other",
            impilaVersion: "1.2.3",
            consistency: "stopped",
            compose: { projectName: "web", volumes: [] },
            parts: [{ path: "stack/compose.yaml", kind: "stack-file", size: 1, sha256: "0".repeat(64) }],
            warnings: [],
        };
        storeMock.readSnapshotManifest.mockResolvedValue(manifest);
        installDocker();

        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "node-remote", stackName: "web", snapshotId },
            ),
        ).rejects.toThrow(/different node/i);
        expect(spawnMock).not.toHaveBeenCalled();
        await expect(fsAsync.stat(path.join(stacksDir, "web"))).rejects.toThrow();
    });

    it("restores an owner snapshot into a new stack, optionally starts it and never copies tags", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120002-abcd";
        const composeContent = "services:\n  app:\n    image: nginx\n";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "web");
        installDocker({
            configs: [{ cwd: targetDir, config: { name: "web", volumes: {}, services: {} } }],
        });
        const targetStack = makeFakeStack("web", targetDir);
        let getStackCalls = 0;
        harness.runtime.stackService.getStack.mockImplementation(async (name: string) => {
            getStackCalls += 1;
            if (getStackCalls === 1) {
                throw new Error("Stack not found");
            }
            if (name === "web") {
                return targetStack;
            }
            throw new Error("Stack not found");
        });

        const result = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            { ownerNodeId: "node-remote", stackName: "web", snapshotId, start: true },
        );
        expect(result).toEqual({ stackName: "web" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        expect(targetStack.start).toHaveBeenCalledTimes(1);
        expect(harness.runtime.authz.getStackTags).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        expect(harness.runtime.sendStackList).toHaveBeenCalled();
        expect(await listStackSnapshots(harness.typed, { stackName: "web", target: "local" })).toEqual([]);
    });

    it("honors an explicit target stack name and validates staged input", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120003-abcd";
        const composeContent = "services: {}\n";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "copy");
        installDocker({
            configs: [{ cwd: targetDir, config: { name: "copy", volumes: {}, services: {} } }],
        });
        const result = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            { ownerNodeId: "node-remote", stackName: "web", snapshotId, targetStackName: "copy" },
        );
        expect(result).toEqual({ stackName: "copy" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "bad owner", stackName: "web", snapshotId },
            ),
        ).rejects.toThrow(/Invalid node id/);
        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "node-remote", stackName: "web", snapshotId, start: "yes" },
            ),
        ).rejects.toThrow(/start must be a boolean/);
    });

    it("restores a staged snapshot whose name keeps uppercase or dots when the target is the source name", async () => {
        const harness = makeHarness();
        const composeContent = "services: {}\n";
        const snapshotId = "20260101-120005-abcd";
        await writeSnapshotFixture(backupDir, "My.Stack", snapshotId, {
            files: { "compose.yaml": composeContent },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "My.Stack");
        installDocker({
            configs: [{ cwd: targetDir, config: { name: "My.Stack", volumes: {}, services: {} } }],
        });
        const result = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            { ownerNodeId: "node-remote", stackName: "My.Stack", snapshotId, targetStackName: "My.Stack" },
        );
        expect(result).toEqual({ stackName: "My.Stack" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);

        // Omitted targetStackName also defaults to the validated source snapshot name.
        const defaultId = "20260101-120006-abcd";
        await writeSnapshotFixture(backupDir, "My.Other", defaultId, {
            files: { "compose.yaml": composeContent },
            ownerNodeId: "node-remote",
        });
        const otherDir = path.join(stacksDir, "My.Other");
        installDocker({
            configs: [{ cwd: otherDir, config: { name: "My.Other", volumes: {}, services: {} } }],
        });
        const inferred = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            { ownerNodeId: "node-remote", stackName: "My.Other", snapshotId: defaultId },
        );
        expect(inferred).toEqual({ stackName: "My.Other" });

        // Explicit renames still use the strict restore-name rules.
        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "node-remote", stackName: "My.Other", snapshotId: defaultId, targetStackName: "Bad Name" },
            ),
        ).rejects.toThrow(/Invalid target stack name/);
    });

    it("removes the target directory and created volumes on a failed start when cleanupOnStartFailure is set", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120007-abcd";
        const volumeBytes = Buffer.from("stored-volume-tar-gz");
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
            volumes: { data: volumeBytes },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "web");
        const docker = installDocker({
            configs: [{ cwd: targetDir, config: { name: "web", volumes: { data: {} }, services: {} } }],
        });
        const restoreChild = makeRestoreChild();
        spawnMock.mockImplementation((() => restoreChild.child) as never);
        const failingStack = makeFakeStack("web", targetDir, {
            start: vi.fn(async () => {
                throw new Error("start boom");
            }),
        });
        harness.runtime.stackService.getStack.mockImplementation(async (name: string) => {
            if (name === "web" && fs.existsSync(targetDir)) {
                return failingStack;
            }
            throw new Error("Stack not found");
        });

        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "node-remote", stackName: "web", snapshotId, start: true, cleanupOnStartFailure: true },
            ),
        ).rejects.toThrow(/Stack was restored but failed to start: start boom/);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();
        expect(docker.volumes.has("web_data")).toBe(false);
        expect(docker.removedVolumes).toContain("web_data");
        expect(failingStack.start).toHaveBeenCalledTimes(1);
    });

    it("applies an optional portRemap to the restored root compose file and validates the argument", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120008-abcd";
        const composeContent = ["services:", "  app:", "    # keep comment", "    ports:", '      - "8080:80"', ""].join("\n");
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "web");
        installDocker({
            configs: [
                {
                    cwd: targetDir,
                    config: {
                        name: "web",
                        volumes: {},
                        services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
                    },
                },
            ],
        });

        await expect(
            restoreStagedSnapshot(
                harness.typed,
                sink,
                { userId: 0, endpoint: "" },
                { ownerNodeId: "node-remote", stackName: "web", snapshotId, portRemap: "bad" },
            ),
        ).rejects.toThrow(/portRemap must be an array/);
        await expect(fsAsync.stat(targetDir)).rejects.toThrow();

        const result = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            {
                ownerNodeId: "node-remote",
                stackName: "web",
                snapshotId,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            },
        );
        expect(result).toEqual({ stackName: "web" });
        const restored = await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8");
        expect(restored).toContain("9090:80");
        expect(restored).toContain("# keep comment");
        expect(restored).not.toContain("8080:80");
    });
    it("applies a variable-driven portRemap to the restored .env", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120009-abcd";
        const composeContent = ["services:", "  app:", "    # keep comment", "    ports:", '      - "${IMPILA_RESTORE_VAR}:80"', ""].join(
            "\n",
        );
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": composeContent, ".env": "# keep env\nIMPILA_RESTORE_VAR=8080\n" },
            ownerNodeId: "node-remote",
        });
        const targetDir = path.join(stacksDir, "web");
        installDocker({
            configs: [
                {
                    cwd: targetDir,
                    config: {
                        name: "web",
                        volumes: {},
                        services: { app: { ports: [{ target: 80, published: "9090", protocol: "tcp" }] } },
                    },
                },
            ],
        });

        const result = await restoreStagedSnapshot(
            harness.typed,
            sink,
            { userId: 0, endpoint: "" },
            {
                ownerNodeId: "node-remote",
                stackName: "web",
                snapshotId,
                portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }],
            },
        );
        expect(result).toEqual({ stackName: "web" });
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        expect(await fsAsync.readFile(path.join(targetDir, ".env"), "utf8")).toBe("# keep env\nIMPILA_RESTORE_VAR=9090\n");
    });
});

describe("internal lock opt-out", () => {
    it("runs snapshot create and delete without the shared stack lock when lock is false", async () => {
        const harness = makeHarness();
        const sourceDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(sourceDir, { recursive: true });
        await fsAsync.writeFile(path.join(sourceDir, "compose.yaml"), "services: {}\n");
        harness.stacks.set("web", makeFakeStack("web", sourceDir));
        installDocker({ configs: [{ cwd: sourceDir, config: { name: "web", volumes: {}, services: {} } }] });

        const release = acquireStackLocks(["web"]);
        try {
            await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" })).rejects.toThrow(
                /Another stack operation is already in progress for stack web/,
            );
            const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web", lock: false });
            expect(summary.snapshotId).toMatch(/^\d{8}-\d{6}-[a-z2-7]{4}$/);
            await expect(deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId: summary.snapshotId })).rejects.toThrow(
                /Another stack operation is already in progress for stack web/,
            );
            await deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId: summary.snapshotId, lock: false });
            expect(await listStackSnapshots(harness.typed, { stackName: "web" })).toEqual([]);
        } finally {
            release();
        }
        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" });
        await deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId: summary.snapshotId });
        expect(await listStackSnapshots(harness.typed, { stackName: "web" })).toEqual([]);
    });
});

describe("peer backup target", () => {
    it("creates, lists and restores snapshots through SNAPSHOT_STORE_EVENTS against a peer store", async () => {
        const harness = makeHarness();
        const peerBackupDir = path.join(root, "peer-backups");
        await fsAsync.mkdir(peerBackupDir);
        harness.peers.set("node-b", peerRow("node-b", "Node B"));
        harness.statuses.set("node-b", "online");

        const actual = await vi.importActual<typeof import("./snapshot-store")>("./snapshot-store");
        harness.setPeerHandler(async (_nodeId, event, args) => {
            try {
                switch (event) {
                    case SNAPSHOT_STORE_EVENTS.info: {
                        const info = await actual.getStoreInfo(peerBackupDir);
                        return { ok: true, freeBytes: info.freeBytes, totalBytes: info.totalBytes };
                    }
                    case SNAPSHOT_STORE_EVENTS.begin:
                        await actual.beginSnapshot(peerBackupDir, "node-a", args[0], args[1]);
                        return { ok: true };
                    case SNAPSHOT_STORE_EVENTS.writeChunk: {
                        const data = Buffer.from(String(args[4] ?? ""), "base64");
                        const res = await actual.writeSnapshotChunk(peerBackupDir, "node-a", args[0], args[1], args[2], args[3], data);
                        return { ok: true, size: res.size };
                    }
                    case SNAPSHOT_STORE_EVENTS.readChunk: {
                        const res = await actual.readSnapshotChunk(peerBackupDir, "node-a", args[0], args[1], args[2], args[3], args[4]);
                        return { ok: true, data: res.data.toString("base64"), size: res.size };
                    }
                    case SNAPSHOT_STORE_EVENTS.readManifest: {
                        const manifest = await actual.readSnapshotManifest(peerBackupDir, "node-a", args[0], args[1]);
                        return { ok: true, manifest };
                    }
                    case SNAPSHOT_STORE_EVENTS.finalize:
                        await actual.finalizeSnapshot(peerBackupDir, "node-a", args[0], args[1], args[2]);
                        return { ok: true };
                    case SNAPSHOT_STORE_EVENTS.abort:
                        await actual.abortSnapshot(peerBackupDir, "node-a", args[0], args[1]);
                        return { ok: true };
                    case SNAPSHOT_STORE_EVENTS.list: {
                        const snapshots = await actual.listSnapshots(peerBackupDir, "node-a", args[0]);
                        return { ok: true, snapshots };
                    }
                    case SNAPSHOT_STORE_EVENTS.delete:
                        await actual.deleteSnapshot(peerBackupDir, "node-a", args[0], args[1]);
                        return { ok: true };
                    default:
                        return { ok: false, msg: "unexpected event " + event };
                }
            } catch (error) {
                return { ok: false, msg: messageOf(error) };
            }
        });

        const stackDir = path.join(stacksDir, "web");
        await fsAsync.mkdir(path.join(stackDir, "config"), { recursive: true });
        const composeContent = "services: {}\n";
        await fsAsync.writeFile(path.join(stackDir, "compose.yaml"), composeContent);
        await fsAsync.writeFile(path.join(stackDir, "config", "a.txt"), "peer-data");
        harness.stacks.set("web", makeFakeStack("web", stackDir));
        const targetDir = path.join(stacksDir, "restored-peer");
        installDocker({
            configs: [
                { cwd: stackDir, config: { name: "web", volumes: {}, services: {} } },
                { cwd: targetDir, config: { name: "restored-peer", volumes: {}, services: {} } },
            ],
        });

        const summary = await createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web", target: "node-b" });
        validateSnapshotId(summary.snapshotId);
        expect(harness.peerEvents.every((entry) => entry.nodeId === "node-b")).toBe(true);
        const eventNames = harness.peerEvents.map((entry) => entry.event);
        expect(eventNames[0]).toBe(SNAPSHOT_STORE_EVENTS.info);
        expect(eventNames).toContain(SNAPSHOT_STORE_EVENTS.begin);
        expect(eventNames).toContain(SNAPSHOT_STORE_EVENTS.writeChunk);
        expect(eventNames).toContain(SNAPSHOT_STORE_EVENTS.finalize);
        expect(eventNames.indexOf(SNAPSHOT_STORE_EVENTS.info)).toBeLessThan(eventNames.indexOf(SNAPSHOT_STORE_EVENTS.begin));
        expect(eventNames.indexOf(SNAPSHOT_STORE_EVENTS.begin)).toBeLessThan(eventNames.indexOf(SNAPSHOT_STORE_EVENTS.finalize));
        const beginEvent = harness.peerEvents.find((entry) => entry.event === SNAPSHOT_STORE_EVENTS.begin);
        expect(beginEvent?.args).toEqual(["web", summary.snapshotId]);
        const writeEvents = harness.peerEvents.filter((entry) => entry.event === SNAPSHOT_STORE_EVENTS.writeChunk);
        expect(writeEvents.length).toBe(2);
        for (const write of writeEvents) {
            expect(write.args[0]).toBe("web");
            expect(write.args[1]).toBe(summary.snapshotId);
            expect(typeof write.args[2]).toBe("string");
            expect((write.args[2] as string).startsWith("stack/")).toBe(true);
            expect(write.args[3]).toBe(0);
            expect(typeof write.args[4]).toBe("string");
        }
        const composeWrite = writeEvents.find((entry) => entry.args[2] === "stack/compose.yaml");
        expect(Buffer.from(String(composeWrite?.args[4] ?? ""), "base64").toString("utf8")).toBe(composeContent);
        const finalizeEvent = harness.peerEvents.find((entry) => entry.event === SNAPSHOT_STORE_EVENTS.finalize);
        expect(finalizeEvent?.args[0]).toBe("web");
        expect(finalizeEvent?.args[1]).toBe(summary.snapshotId);
        const finalizedManifest = finalizeEvent?.args[2] as SnapshotManifest;
        expect(finalizedManifest.stackName).toBe("web");
        expect(finalizedManifest.snapshotId).toBe(summary.snapshotId);
        expect(finalizedManifest.parts.map((part) => part.path)).toEqual(["stack/compose.yaml", "stack/config/a.txt"]);
        // The snapshot lives on the peer store, not on the local one.
        const peerManifestPath = path.join(peerBackupDir, "node-a", "web", summary.snapshotId, "manifest.json");
        expect(fs.existsSync(peerManifestPath)).toBe(true);
        await expect(fsAsync.stat(path.join(backupDir, "node-a"))).rejects.toThrow();

        const beforeList = harness.peerEvents.length;
        const listed = await listStackSnapshots(harness.typed, { stackName: "web", target: "node-b" });
        expect(listed).toEqual([summary]);
        const listEvent = harness.peerEvents.slice(beforeList).find((entry) => entry.event === SNAPSHOT_STORE_EVENTS.list);
        expect(listEvent?.args).toEqual(["web"]);

        const beforeRestore = harness.peerEvents.length;
        const restored = await restoreStackSnapshot(
            harness.typed,
            sink,
            { userId: 5, endpoint: "" },
            {
                stackName: "web",
                snapshotId: summary.snapshotId,
                targetStackName: "restored-peer",
                target: "node-b",
            },
        );
        expect(restored).toEqual({ stackName: "restored-peer" });
        const restoreEvents = harness.peerEvents.slice(beforeRestore);
        const readManifestEvent = restoreEvents.find((entry) => entry.event === SNAPSHOT_STORE_EVENTS.readManifest);
        expect(readManifestEvent?.args).toEqual(["web", summary.snapshotId]);
        const readChunkEvents = restoreEvents.filter((entry) => entry.event === SNAPSHOT_STORE_EVENTS.readChunk);
        expect(readChunkEvents.length).toBe(2);
        for (const read of readChunkEvents) {
            expect(read.args[0]).toBe("web");
            expect(read.args[1]).toBe(summary.snapshotId);
            expect(typeof read.args[2]).toBe("string");
            expect(read.args[3]).toBe(0);
            expect(read.args[4]).toBeGreaterThan(0);
        }
        expect(await fsAsync.readFile(path.join(targetDir, "compose.yaml"), "utf8")).toBe(composeContent);
        expect(await fsAsync.readFile(path.join(targetDir, "config", "a.txt"), "utf8")).toBe("peer-data");
        expect(harness.runtime.accessControl.setStackTagsInternal).toHaveBeenCalledWith(5, "", "restored-peer", ["media"]);

        harness.statuses.set("node-b", "offline");
        await expect(listStackSnapshots(harness.typed, { stackName: "web", target: "node-b" })).rejects.toThrow(/offline/i);
        await expect(listStackSnapshots(harness.typed, { stackName: "web", target: "missing-node" })).rejects.toThrow(
            /Unknown backup target node/,
        );
    });
});

describe("deleteStackSnapshot and validation", () => {
    it("deletes a snapshot and validates inputs", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdk";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
        });
        await deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId });
        expect(await listStackSnapshots(harness.typed, { stackName: "web" })).toEqual([]);
        await expect(deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId })).rejects.toThrow(/does not exist/i);
        await expect(deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId: "../bad" })).rejects.toBeInstanceOf(SnapshotError);
        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "Bad Name",
                },
            ),
        ).rejects.toThrow(/Invalid target stack name/);
        await expect(
            restoreStackSnapshot(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                {
                    stackName: "web",
                    snapshotId,
                    targetStackName: "restored",
                    start: "yes",
                },
            ),
        ).rejects.toThrow(/start must be a boolean/);
        await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "" })).rejects.toThrow(
            /Invalid stack name/,
        );
    });

    it("shares the stack lock with moves and releases it idempotently", async () => {
        const harness = makeHarness();
        const snapshotId = "20260101-120000-abdq";
        await writeSnapshotFixture(backupDir, "web", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
        });
        const release = acquireStackLocks(["web"]);
        try {
            await expect(createStackSnapshot(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "web" })).rejects.toThrow(
                /Another stack operation is already in progress for stack web/,
            );
            await expect(deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId })).rejects.toThrow(
                /Another stack operation is already in progress for stack web/,
            );
            await expect(
                restoreStackSnapshot(
                    harness.typed,
                    sink,
                    { userId: 1, endpoint: "" },
                    {
                        stackName: "web",
                        snapshotId,
                        targetStackName: "restored",
                    },
                ),
            ).rejects.toThrow(/Another stack operation is already in progress for stack web/);
        } finally {
            release();
            release();
        }
        const releaseAgain = acquireStackLocks(["web"]);
        releaseAgain();
        await deleteStackSnapshot(harness.typed, { stackName: "web", snapshotId });
        expect(await listStackSnapshots(harness.typed, { stackName: "web" })).toEqual([]);
    });
});

describe("restoreSnapshotInPlace", () => {
    const snapshotId = "20260101-120000-abcd";

    it("overwrites stack files, clears existing volumes, extracts and starts without copying tags", async () => {
        const harness = makeHarness();
        const volumeBytes = Buffer.from("stored-volume-tar-gz");
        const newCompose = "services:\n  app:\n    image: nginx:2\n";
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": newCompose, "config/app.conf": "new-config\n" },
            volumes: { data: volumeBytes },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(path.join(demoDir, "config"), { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-compose\n");
        await fsAsync.writeFile(path.join(demoDir, "config", "app.conf"), "old-config\n");
        await fsAsync.writeFile(path.join(demoDir, "keep.txt"), "keep");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);
        harness.runtime.settings.get.mockImplementation(async (key: string) =>
            key === "ops" ? { logRotation: { enabled: true, maxSize: "30m", maxFiles: 2 } } : undefined,
        );
        stack.start.mockImplementation(async () => {
            expect(fs.existsSync(path.join(demoDir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
            return 0;
        });
        const docker = installDocker({
            configs: [{ cwd: demoDir, config: { name: "demo", volumes: { data: {} }, services: {} } }],
            volumes: ["demo_data"],
        });
        let extractChild: ReturnType<typeof makeRestoreChild> | undefined;
        spawnMock.mockImplementation(((_file: string, args: string[]) => {
            if (Array.isArray(args) && args.includes("--entrypoint") && args[args.indexOf("--entrypoint") + 1] === "sh") {
                return makeCloseChild();
            }
            extractChild = makeRestoreChild();
            return extractChild.child;
        }) as never);

        const result = await restoreSnapshotInPlace(harness.typed, sink, { userId: 7, endpoint: "" }, { stackName: "demo", snapshotId });
        expect(result).toEqual({ stackName: "demo" });
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);
        expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe(newCompose);
        expect(await fsAsync.readFile(path.join(demoDir, "config", "app.conf"), "utf8")).toBe("new-config\n");
        expect(await fsAsync.readFile(path.join(demoDir, "keep.txt"), "utf8")).toBe("keep");
        const override = await fsAsync.readFile(path.join(demoDir, LOG_ROTATION_OVERRIDE_FILENAME), "utf8");
        expect(override).toContain("max-size: 30m");
        expect(override).toContain('max-file: "2"');
        expect(docker.createdVolumes).toHaveLength(0);
        expect(docker.volumes.has("demo_data")).toBe(true);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        const clearArgs = spawnMock.mock.calls[0][1] as string[];
        expect(clearArgs).toContain("demo_data:/data");
        expect(clearArgs).toContain("sh");
        expect(clearArgs).toContain("find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +");
        const extractArgs = spawnMock.mock.calls[1][1] as string[];
        expect(extractArgs).toContain("demo_data:/data");
        expect(extractArgs).toContain("tar");
        expect(extractChild?.getCaptured().equals(volumeBytes)).toBe(true);
        expect(harness.runtime.authz.getStackTags).not.toHaveBeenCalled();
        expect(harness.runtime.accessControl.setStackTagsInternal).not.toHaveBeenCalled();
        const entries = await fsAsync.readdir(demoDir);
        expect(entries.some((entry) => entry.includes("impila-restore"))).toBe(false);
    });

    it("creates a missing volume before extracting", async () => {
        const harness = makeHarness();
        const volumeBytes = Buffer.from("volume-bytes");
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "services: {}\n" },
            volumes: { data: volumeBytes },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old\n");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);
        const docker = installDocker({
            configs: [{ cwd: demoDir, config: { name: "demo", volumes: { data: {} }, services: {} } }],
        });
        const extractChild = makeRestoreChild();
        spawnMock.mockImplementation((() => extractChild.child) as never);

        await restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId });
        expect(docker.createdVolumes).toHaveLength(1);
        expect(docker.createdVolumes[0].name).toBe("demo_data");
        expect(docker.createdVolumes[0].args).toContain("com.docker.compose.project=demo");
        expect(docker.createdVolumes[0].args).toContain("com.docker.compose.volume=data");
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(extractChild.getCaptured().equals(volumeBytes)).toBe(true);
    });

    it("keeps the existing file when the snapshot checksum does not match", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
        });
        const manifestPath = path.join(backupDir, "node-a", "demo", snapshotId, "manifest.json");
        const manifest = JSON.parse(await fsAsync.readFile(manifestPath, "utf8")) as SnapshotManifest;
        manifest.parts[0].sha256 = "0".repeat(64);
        await fsAsync.writeFile(manifestPath, JSON.stringify(manifest));
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/checksum mismatch/);
        expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe("old-content\n");
        const entries = await fsAsync.readdir(demoDir);
        expect(entries).toEqual(["compose.yaml"]);
        expect(stack.stop).not.toHaveBeenCalled();
        expect(stack.start).not.toHaveBeenCalled();
    });

    it("validates volume archives before stopping the stack or touching volumes", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
            volumes: { data: Buffer.from("bad-archive") },
        });
        const manifestPath = path.join(backupDir, "node-a", "demo", snapshotId, "manifest.json");
        const manifest = JSON.parse(await fsAsync.readFile(manifestPath, "utf8")) as SnapshotManifest;
        const volumePart = manifest.parts.find((part) => part.kind === "volume");
        volumePart!.sha256 = "1".repeat(64);
        await fsAsync.writeFile(manifestPath, JSON.stringify(manifest));
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);
        const docker = installDocker({
            configs: [{ cwd: demoDir, config: { name: "demo", volumes: { data: {} }, services: {} } }],
            volumes: ["demo_data"],
        });
        spawnMock.mockImplementation((() => {
            throw new Error("helper must not run before validation");
        }) as never);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/checksum mismatch/);
        expect(stack.stop).not.toHaveBeenCalled();
        expect(stack.start).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(docker.createdVolumes).toHaveLength(0);
        expect(docker.removedVolumes).toHaveLength(0);
        expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe("old-content\n");
    });

    it("best-effort restarts the stack when extraction fails after mutation", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
            volumes: { data: Buffer.from("archive-bytes") },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);
        installDocker({
            configs: [{ cwd: demoDir, config: { name: "demo", volumes: { data: {} }, services: {} } }],
            volumes: ["demo_data"],
        });
        spawnMock.mockImplementation(((_file: string, args: string[]) => {
            if (Array.isArray(args) && args.includes("--entrypoint") && args[args.indexOf("--entrypoint") + 1] === "sh") {
                return makeCloseChild();
            }
            return makeRestoreChild({ exitCode: 1, stderrText: "tar failed" }).child;
        }) as never);

        let caught: unknown;
        try {
            await restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId });
        } catch (error) {
            caught = error;
        }
        expect(messageOf(caught)).toContain("tar failed");
        expect(messageOf(caught)).toMatch(/restarted/i);
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);
    });

    it("reports a failed best-effort restart after an extraction error", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
            volumes: { data: Buffer.from("archive-bytes") },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir, {
            start: vi.fn(async () => {
                throw new Error("restart exploded");
            }),
        });
        harness.stacks.set("demo", stack);
        installDocker({
            configs: [{ cwd: demoDir, config: { name: "demo", volumes: { data: {} }, services: {} } }],
            volumes: ["demo_data"],
        });
        spawnMock.mockImplementation(((_file: string, args: string[]) => {
            if (Array.isArray(args) && args.includes("--entrypoint") && args[args.indexOf("--entrypoint") + 1] === "sh") {
                return makeCloseChild();
            }
            return makeRestoreChild({ exitCode: 1, stderrText: "tar failed" }).child;
        }) as never);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/Restarting the stack also failed: restart exploded/);
        expect(stack.start).toHaveBeenCalledTimes(1);
    });

    it("refuses to write through a symlink and leaves files outside the stack untouched", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "aaa/evil.txt": "pwn", "compose.yaml": "new-content\n" },
        });
        const demoDir = path.join(stacksDir, "demo");
        const outsideDir = path.join(root, "outside");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.mkdir(outsideDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        await fsAsync.symlink(outsideDir, path.join(demoDir, "aaa"), "dir");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/symbolic link/);
        await expect(fsAsync.stat(path.join(outsideDir, "evil.txt"))).rejects.toThrow();
        expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe("old-content\n");
    });

    it("keeps restored data and throws when the stack fails to start", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir, {
            start: vi.fn(async () => {
                throw new Error("start exploded");
            }),
        });
        harness.stacks.set("demo", stack);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/failed to start: start exploded/);
        expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe("new-content\n");
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(stack.start).toHaveBeenCalledTimes(1);
    });

    it("locks by default and supports lock:false", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
        });
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        await fsAsync.writeFile(path.join(demoDir, "compose.yaml"), "old-content\n");
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);
        const release = acquireStackLocks(["demo"]);
        try {
            await expect(
                restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
            ).rejects.toThrow(/Another stack operation is already in progress for stack demo/);
            const result = await restoreSnapshotInPlace(
                harness.typed,
                sink,
                { userId: 1, endpoint: "" },
                { stackName: "demo", snapshotId, lock: false },
            );
            expect(result).toEqual({ stackName: "demo" });
            expect(await fsAsync.readFile(path.join(demoDir, "compose.yaml"), "utf8")).toBe("new-content\n");
        } finally {
            release();
        }
    });

    it("rejects a snapshot manifest owned by a different node", async () => {
        const harness = makeHarness();
        await writeSnapshotFixture(backupDir, "demo", snapshotId, {
            files: { "compose.yaml": "new-content\n" },
        });
        const manifestPath = path.join(backupDir, "node-a", "demo", snapshotId, "manifest.json");
        const manifest = JSON.parse(await fsAsync.readFile(manifestPath, "utf8")) as SnapshotManifest;
        manifest.nodeId = "node-b";
        await fsAsync.writeFile(manifestPath, JSON.stringify(manifest));
        const demoDir = path.join(stacksDir, "demo");
        await fsAsync.mkdir(demoDir, { recursive: true });
        const stack = makeFakeStack("demo", demoDir);
        harness.stacks.set("demo", stack);

        await expect(
            restoreSnapshotInPlace(harness.typed, sink, { userId: 1, endpoint: "" }, { stackName: "demo", snapshotId }),
        ).rejects.toThrow(/does not match snapshot|different node/);
        expect(stack.stop).not.toHaveBeenCalled();
    });
});
