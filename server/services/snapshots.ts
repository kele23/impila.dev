import fs, { constants as fsConstants, promises as fsAsync } from "node:fs";
import type { Stats } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { getComposeCommandArgs } from "../../common/compose-command";
import { hasActiveConflict, type PortRemapEntry } from "../../common/ports";
import { RESERVED_STACK_ROOT_NAMES } from "../../common/stack-file-policy";
import { acceptedComposeFileNames } from "../../common/util-common";
import { isGeneratedLogRotationFile } from "../../common/log-rotation";
import { syncStackLogRotationOverride } from "./ops-log-rotation";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import {
    describeActiveConflicts,
    extractComposePortBindings,
    extractPortBindingsFromComposeConfig,
    findStackPortConflicts,
    getLocalPortInventory,
    validatePortRemap,
} from "./port-inventory";
import { applyPortRemap, parsePortRemapCarriedEnvironment, parsePortRemapInput, resolvePortRemapEnvironment } from "./port-remap";
import { ownContainerIdCandidates } from "./self-stack";
import { isReservedStackName, readManagedStackMarker } from "./managed-stack";
import { withStackLocks } from "./stack-locks";
import {
    SNAPSHOT_CHUNK_BYTES,
    SNAPSHOT_FORMAT,
    SNAPSHOT_MAX_PARTS,
    SNAPSHOT_STORE_EVENTS,
    SNAPSHOT_VOLUME_KEY_RE,
    SnapshotError,
    normalizeSnapshotTarget,
    summarizeSnapshotManifest,
    validateOwnerNodeId,
    validateRestoreStackName,
    validateSnapshotId,
    validateSnapshotManifest,
    validateSnapshotPartRelPath,
    validateSnapshotStackName,
    type SnapshotManifest,
    type SnapshotPart,
    type SnapshotSummary,
    type SnapshotTarget,
    type SnapshotTargetInfo,
    type SnapshotVolumeInfo,
} from "./snapshot-types";
import {
    abortSnapshot,
    beginSnapshot,
    deleteSnapshot,
    finalizeSnapshot,
    getStoreInfo,
    listSnapshots,
    readSnapshotChunk,
    readSnapshotManifest,
    writeSnapshotChunk,
    type SnapshotStoreInfo,
} from "./snapshot-store";
import type { TerminalSink } from "./terminals";

export interface SnapshotActor {
    /** Null identifies a system actor (for example automatic placement). */
    userId: number | null;
    endpoint: string;
}

/** Keep a safety margin above the store on preflight so a snapshot cannot fill the disk. */
const MIN_STORE_FREE_BYTES = 64 * 1024 * 1024;
const MAX_STACK_DEPTH = 16;
const PEER_INFO_TIMEOUT_MS = 60_000;
const PEER_BEGIN_TIMEOUT_MS = 60_000;
const PEER_CHUNK_TIMEOUT_MS = 60_000;
const PEER_FINALIZE_TIMEOUT_MS = 30 * 60_000;
const PEER_ABORT_TIMEOUT_MS = 60_000;
const PEER_LIST_TIMEOUT_MS = 5 * 60_000;
const PEER_READ_MANIFEST_TIMEOUT_MS = 2 * 60_000;
const PEER_DELETE_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
const HELPER_TIMEOUT_MS = 30 * 60_000;
const HELPER_CLEANUP_TIMEOUT_MS = 10_000;
const MAX_HELPER_STDERR = 8 * 1024;
const HELPER_CONTAINER_PREFIX = "impila-snapshot-";
const TARGET_VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SNAPSHOT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Resolved helper image for this process (the Impila image running the node). */
let cachedHelperImage: string | undefined;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

class WarningCollector {
    private readonly warnings: string[] = [];
    private readonly seen = new Set<string>();

    add(message: string): void {
        if (this.warnings.length >= 200 || this.seen.has(message)) {
            return;
        }
        this.seen.add(message);
        this.warnings.push(message.length > 1000 ? message.slice(0, 1000) : message);
    }

    list(): string[] {
        return this.warnings;
    }
}

interface CapturedVolume {
    key: string;
    name: string;
}

interface ComposeDataset {
    projectName: string;
    volumes: SnapshotVolumeInfo[];
    captures: CapturedVolume[];
    warnings: string[];
}

interface StackFileEntry {
    /** Store-relative path, always "stack/...". */
    path: string;
    absPath: string;
}

/** Minimal view of the Local Stack object used by the orchestrator. */
interface SourceStack {
    path: string;
    isManagedByDockge: boolean;
    getComposeOptions(command: string, ...extraOptions: string[]): string[];
    getOperation(endpoint: string): unknown;
    stop(sink: TerminalSink): Promise<unknown>;
    start(sink: TerminalSink): Promise<unknown>;
}

/** Store operations shared by the local filesystem store and a peer-hosted store. */
interface SnapshotStoreClient {
    info(): Promise<SnapshotStoreInfo>;
    begin(stackName: string, snapshotId: string): Promise<void>;
    writeChunk(stackName: string, snapshotId: string, relPath: string, offset: number, data: Buffer): Promise<void>;
    finalize(stackName: string, snapshotId: string, manifest: SnapshotManifest): Promise<void>;
    abort(stackName: string, snapshotId: string): Promise<void>;
    list(stackName: string): Promise<SnapshotSummary[]>;
    readManifest(stackName: string, snapshotId: string): Promise<SnapshotManifest>;
    readChunk(
        stackName: string,
        snapshotId: string,
        relPath: string,
        offset: number,
        length: number,
    ): Promise<{ data: Buffer; size: number }>;
    delete(stackName: string, snapshotId: string): Promise<void>;
}

function createLocalStoreClient(root: string, ownerNodeId: string): SnapshotStoreClient {
    return {
        info: () => getStoreInfo(root),
        begin: (stackName, snapshotId) => beginSnapshot(root, ownerNodeId, stackName, snapshotId),
        writeChunk: async (stackName, snapshotId, relPath, offset, data) => {
            await writeSnapshotChunk(root, ownerNodeId, stackName, snapshotId, relPath, offset, data);
        },
        finalize: (stackName, snapshotId, manifest) => finalizeSnapshot(root, ownerNodeId, stackName, snapshotId, manifest),
        abort: (stackName, snapshotId) => abortSnapshot(root, ownerNodeId, stackName, snapshotId),
        list: (stackName) => listSnapshots(root, ownerNodeId, stackName),
        readManifest: (stackName, snapshotId) => readSnapshotManifest(root, ownerNodeId, stackName, snapshotId),
        readChunk: (stackName, snapshotId, relPath, offset, length) =>
            readSnapshotChunk(root, ownerNodeId, stackName, snapshotId, relPath, offset, length),
        delete: (stackName, snapshotId) => deleteSnapshot(root, ownerNodeId, stackName, snapshotId),
    };
}

function peerReplyError(reply: Record<string, unknown>): string {
    if (typeof reply.msg === "string" && reply.msg.length > 0) {
        return reply.msg;
    }
    return "Unexpected response from the backup target node";
}

function callPeerStore(
    runtime: Runtime,
    nodeId: string,
    event: string,
    args: unknown[],
    timeoutMs: number,
): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new SnapshotError("Timed out waiting for the " + event + " response from the backup target node"));
        }, timeoutMs);
        timer.unref?.();
        const finish = (reply: Record<string, unknown>) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (reply.ok === true) {
                resolve(reply);
            } else {
                reject(new SnapshotError(peerReplyError(reply)));
            }
        };
        try {
            runtime.peerManager.call(nodeId, event, args, (replyArgs: unknown[]) => {
                const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                if (first && typeof first === "object" && !Array.isArray(first)) {
                    finish(first as Record<string, unknown>);
                } else {
                    finish({ ok: false, msg: "Invalid response from the node" });
                }
            });
        } catch (error) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error instanceof SnapshotError ? error : new SnapshotError(messageOf(error)));
        }
    });
}

function createPeerStoreClient(runtime: Runtime, nodeId: string): SnapshotStoreClient {
    const call = (event: string, args: unknown[], timeoutMs: number) => callPeerStore(runtime, nodeId, event, args, timeoutMs);
    return {
        info: async () => {
            const reply = await call(SNAPSHOT_STORE_EVENTS.info, [], PEER_INFO_TIMEOUT_MS);
            if (typeof reply.freeBytes !== "number" || !Number.isFinite(reply.freeBytes)) {
                throw new SnapshotError("Invalid store info from the backup target node");
            }
            if (typeof reply.totalBytes !== "number" || !Number.isFinite(reply.totalBytes)) {
                throw new SnapshotError("Invalid store info from the backup target node");
            }
            return { freeBytes: reply.freeBytes, totalBytes: reply.totalBytes };
        },
        begin: async (stackName, snapshotId) => {
            await call(SNAPSHOT_STORE_EVENTS.begin, [stackName, snapshotId], PEER_BEGIN_TIMEOUT_MS);
        },
        writeChunk: async (stackName, snapshotId, relPath, offset, data) => {
            await call(
                SNAPSHOT_STORE_EVENTS.writeChunk,
                [stackName, snapshotId, relPath, offset, data.toString("base64")],
                PEER_CHUNK_TIMEOUT_MS,
            );
        },
        finalize: async (stackName, snapshotId, manifest) => {
            await call(SNAPSHOT_STORE_EVENTS.finalize, [stackName, snapshotId, manifest], PEER_FINALIZE_TIMEOUT_MS);
        },
        abort: async (stackName, snapshotId) => {
            await call(SNAPSHOT_STORE_EVENTS.abort, [stackName, snapshotId], PEER_ABORT_TIMEOUT_MS);
        },
        list: async (stackName) => {
            const reply = await call(SNAPSHOT_STORE_EVENTS.list, [stackName], PEER_LIST_TIMEOUT_MS);
            if (!Array.isArray(reply.snapshots)) {
                throw new SnapshotError("Invalid snapshot list from the backup target node");
            }
            return reply.snapshots as SnapshotSummary[];
        },
        readManifest: async (stackName, snapshotId) => {
            const reply = await call(SNAPSHOT_STORE_EVENTS.readManifest, [stackName, snapshotId], PEER_READ_MANIFEST_TIMEOUT_MS);
            return validateSnapshotManifest(reply.manifest);
        },
        readChunk: async (stackName, snapshotId, relPath, offset, length) => {
            const reply = await call(
                SNAPSHOT_STORE_EVENTS.readChunk,
                [stackName, snapshotId, relPath, offset, length],
                PEER_CHUNK_TIMEOUT_MS,
            );
            if (typeof reply.data !== "string") {
                throw new SnapshotError("Invalid snapshot chunk from the backup target node");
            }
            const data = Buffer.from(reply.data, "base64");
            const size = typeof reply.size === "number" && Number.isFinite(reply.size) ? reply.size : offset + data.length;
            return { data, size };
        },
        delete: async (stackName, snapshotId) => {
            await call(SNAPSHOT_STORE_EVENTS.delete, [stackName, snapshotId], PEER_DELETE_TIMEOUT_MS);
        },
    };
}

function resolveStoreClient(runtime: Runtime, target: SnapshotTarget, localOwnerNodeId?: string): SnapshotStoreClient {
    if (target.kind === "local") {
        return createLocalStoreClient(runtime.config.backupDir, localOwnerNodeId ?? localNodeId(runtime));
    }
    const nodeId = target.nodeId;
    const row = runtime.peers.get(nodeId);
    if (!row) {
        throw new SnapshotError("Unknown backup target node: " + nodeId);
    }
    const label = row.name && row.name.length > 0 ? row.name : nodeId;
    if (!runtime.peerManager.hasPeer(nodeId)) {
        throw new SnapshotError("Backup target node is not paired: " + label);
    }
    if (runtime.peerManager.getStatus(nodeId) !== "online") {
        throw new SnapshotError("Backup target node is offline: " + label);
    }
    return createPeerStoreClient(runtime, nodeId);
}

function notifyStackList(runtime: Runtime): void {
    try {
        if (typeof runtime.sendStackList !== "function") {
            return;
        }
        const pending = runtime.sendStackList();
        if (pending && typeof (pending as Promise<unknown>).catch === "function") {
            void (pending as Promise<unknown>).catch((error) => {
                log.warn("snapshots", "Failed to refresh the stack list: " + messageOf(error));
            });
        }
    } catch (error) {
        log.debug("snapshots", "sendStackList unavailable: " + messageOf(error));
    }
}

function commandErrorText(res: CommandResult): string {
    if (res.error) {
        return res.error.message;
    }
    const stderr = res.stderr.trim();
    if (stderr.length > 0) {
        return stderr;
    }
    if (res.timedOut) {
        return "command timed out";
    }
    if (res.code !== null) {
        return "exit code " + res.code;
    }
    return "command failed";
}

function dockerFailureText(res: CommandResult): string {
    const parts: string[] = [];
    if (res.error?.message) {
        parts.push(res.error.message);
    }
    const stderr = res.stderr.trim();
    if (stderr.length > 0) {
        parts.push(stderr);
    }
    const stdout = res.stdout.trim();
    if (stdout.length > 0) {
        parts.push(stdout);
    }
    if (parts.length > 0) {
        return parts.join(" | ");
    }
    return commandErrorText(res);
}

async function volumeExists(name: string): Promise<boolean> {
    let res: CommandResult;
    try {
        res = await runCommand("docker", ["volume", "inspect", name], { timeoutMs: COMMAND_TIMEOUT_MS });
    } catch (error) {
        throw new SnapshotError("Failed to inspect Docker volume '" + name + "': " + messageOf(error));
    }
    if (!res.error && res.code === 0) {
        return true;
    }
    const detail = dockerFailureText(res);
    if (/no such (volume|object)/i.test(detail)) {
        return false;
    }
    throw new SnapshotError("Failed to inspect Docker volume '" + name + "': " + detail);
}

function normalizeProjectName(raw: string): string {
    const lowered = raw.toLowerCase().replace(/[^a-z0-9_-]/g, "");
    const trimmed = lowered.replace(/^[^a-z0-9]+/, "");
    return trimmed.length > 0 ? trimmed : "stack";
}

interface ParsedComposeVolumes {
    projectName: string;
    volumes: SnapshotVolumeInfo[];
    declared: Map<string, SnapshotVolumeInfo>;
}

function parseComposeVolumes(rawConfig: Record<string, unknown>, stackPath: string, warnings?: WarningCollector): ParsedComposeVolumes {
    const rawName = typeof rawConfig.name === "string" ? rawConfig.name.trim() : "";
    const projectName = rawName.length > 0 ? rawName : normalizeProjectName(path.basename(stackPath));

    const volumes: SnapshotVolumeInfo[] = [];
    const declared = new Map<string, SnapshotVolumeInfo>();
    const rawVolumes = rawConfig.volumes;
    const volumeMap =
        rawVolumes && typeof rawVolumes === "object" && !Array.isArray(rawVolumes) ? (rawVolumes as Record<string, unknown>) : {};
    for (const key of Object.keys(volumeMap).sort()) {
        if (!SNAPSHOT_VOLUME_KEY_RE.test(key)) {
            warnings?.add("Volume '" + key + "' has an unsupported name and was not included in the snapshot");
            continue;
        }
        const definition = volumeMap[key];
        const definitionObject =
            definition && typeof definition === "object" && !Array.isArray(definition) ? (definition as Record<string, unknown>) : {};
        const external = definitionObject.external === true;
        const explicitName =
            typeof definitionObject.name === "string" && definitionObject.name.trim().length > 0 ? definitionObject.name.trim() : undefined;
        const name = explicitName ?? projectName + "_" + key;
        if (name.length === 0 || name.length > 255) {
            warnings?.add("Volume '" + key + "' has an invalid name and was not included in the snapshot");
            continue;
        }
        const info: SnapshotVolumeInfo = { key, name, external };
        volumes.push(info);
        declared.set(key, info);
    }
    return { projectName, volumes, declared };
}

function isReadOnlyMode(mode: string): boolean {
    return mode.split(",").some((token) => token.trim() === "ro");
}

function warningForBindMount(serviceName: string, source: string, stackPath: string, warnings: WarningCollector, readOnly: boolean): void {
    if (source.startsWith("~")) {
        if (!readOnly) {
            warnings.add(
                "Bind mount '" + source + "' in service '" + serviceName + "' is outside the stack directory and was not included",
            );
        }
        return;
    }
    const root = path.resolve(stackPath);
    const resolved = path.resolve(root, source);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
        // Inside the stack directory, the bind mount source is already captured with the stack files.
        return;
    }
    if (readOnly) {
        // Read-only mounts such as /lib/modules hold no stack data, so they are skipped silently.
        return;
    }
    warnings.add("Bind mount '" + source + "' in service '" + serviceName + "' is outside the stack directory and was not included");
}

function inspectServiceMount(
    serviceName: string,
    mount: unknown,
    declared: Map<string, SnapshotVolumeInfo>,
    stackPath: string,
    warnings: WarningCollector,
): void {
    if (typeof mount === "string") {
        const value = mount.trim();
        if (value.length === 0) {
            return;
        }
        if (value.startsWith("/") && !value.includes(":")) {
            warnings.add("Service '" + serviceName + "' uses an anonymous volume at '" + value + "' which was not included");
            return;
        }
        const parts = value.split(":");
        const source = parts[0];
        const mode = parts.length > 2 ? parts.slice(2).join(":") : "";
        if (source.startsWith("/") || source.startsWith(".") || source.startsWith("~")) {
            warningForBindMount(serviceName, source, stackPath, warnings, isReadOnlyMode(mode));
            return;
        }
        if (source.length === 0) {
            warnings.add("Service '" + serviceName + "' uses an anonymous volume which was not included");
            return;
        }
        if (declared.has(source)) {
            return;
        }
        warnings.add(
            "Service '" +
                serviceName +
                "' uses volume '" +
                source +
                "' which is not declared in the compose configuration and was not included",
        );
        return;
    }
    if (!mount || typeof mount !== "object" || Array.isArray(mount)) {
        return;
    }
    const obj = mount as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type : "";
    const source = typeof obj.source === "string" ? obj.source : "";
    const readOnly = obj.read_only === true || obj.readonly === true;
    if (type === "tmpfs") {
        // tmpfs is ephemeral by definition and has no persistent stack data to back up.
        return;
    }
    if (type === "bind" || (type === "" && (source.startsWith("/") || source.startsWith(".") || source.startsWith("~")))) {
        if (source.length === 0) {
            warnings.add("Service '" + serviceName + "' uses a bind mount without a source which was not included");
            return;
        }
        warningForBindMount(serviceName, source, stackPath, warnings, readOnly);
        return;
    }
    if (type === "volume" || type === "") {
        if (source.length === 0) {
            warnings.add("Service '" + serviceName + "' uses an anonymous volume which was not included");
            return;
        }
        if (source.startsWith("/") || source.startsWith(".") || source.startsWith("~")) {
            warningForBindMount(serviceName, source, stackPath, warnings, readOnly);
            return;
        }
        if (declared.has(source)) {
            return;
        }
        warnings.add(
            "Service '" +
                serviceName +
                "' uses volume '" +
                source +
                "' which is not declared in the compose configuration and was not included",
        );
        return;
    }
    warnings.add("Service '" + serviceName + "' uses a " + (type || "unknown") + " mount which was not included in the snapshot");
}

async function resolveComposeDataset(rawConfig: Record<string, unknown>, stackPath: string): Promise<ComposeDataset> {
    const warnings = new WarningCollector();
    const parsed = parseComposeVolumes(rawConfig, stackPath, warnings);

    const rawServices = rawConfig.services;
    const serviceMap =
        rawServices && typeof rawServices === "object" && !Array.isArray(rawServices) ? (rawServices as Record<string, unknown>) : {};
    for (const serviceName of Object.keys(serviceMap).sort()) {
        const service = serviceMap[serviceName];
        if (!service || typeof service !== "object" || Array.isArray(service)) {
            continue;
        }
        const mounts = (service as Record<string, unknown>).volumes;
        if (!Array.isArray(mounts)) {
            continue;
        }
        for (const mount of mounts) {
            inspectServiceMount(serviceName, mount, parsed.declared, stackPath, warnings);
        }
    }

    const captures: CapturedVolume[] = [];
    for (const volume of parsed.volumes) {
        if (volume.external) {
            warnings.add("External volume '" + volume.key + "' (" + volume.name + ") was not included in the snapshot");
            continue;
        }
        const exists = await volumeExists(volume.name);
        if (!exists) {
            warnings.add("Volume '" + volume.key + "' (" + volume.name + ") does not exist yet and was skipped");
            continue;
        }
        captures.push({ key: volume.key, name: volume.name });
    }
    captures.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

    return {
        projectName: parsed.projectName,
        volumes: parsed.volumes,
        captures,
        warnings: warnings.list(),
    };
}

async function lstatOrNull(target: string): Promise<Stats | null> {
    try {
        return await fsAsync.lstat(target);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return null;
        }
        throw error;
    }
}

async function collectStackFiles(stackPath: string): Promise<StackFileEntry[]> {
    const root = path.resolve(stackPath);
    const files: StackFileEntry[] = [];
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
        if (depth > MAX_STACK_DEPTH) {
            throw new SnapshotError("Stack directory tree is too deep to snapshot");
        }
        let entries;
        try {
            entries = await fsAsync.readdir(dir, { withFileTypes: true });
        } catch (error) {
            throw new SnapshotError("Failed to read the stack directory: " + messageOf(error));
        }
        entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
        for (const entry of entries) {
            const absPath = path.join(dir, entry.name);
            const rel = prefix.length > 0 ? prefix + "/" + entry.name : entry.name;
            let stat: Stats;
            try {
                stat = await fsAsync.lstat(absPath);
            } catch (error) {
                throw new SnapshotError("Failed to inspect the stack file '" + rel + "': " + messageOf(error));
            }
            if (stat.isSymbolicLink()) {
                throw new SnapshotError("Stack contains a symbolic link, which cannot be snapshotted: " + rel);
            }
            if (stat.isDirectory()) {
                await walk(absPath, rel, depth + 1);
                continue;
            }
            if (!stat.isFile()) {
                throw new SnapshotError("Stack contains an unsupported file type: " + rel);
            }
            if (prefix === "" && isGeneratedLogRotationFile(entry.name)) {
                // Generated by Impila and regenerated on demand; never part of a snapshot.
                continue;
            }
            const storePath = "stack/" + rel;
            try {
                validateSnapshotPartRelPath(storePath);
            } catch {
                throw new SnapshotError("Stack contains a file name that cannot be stored in a snapshot: " + rel);
            }
            files.push({ path: storePath, absPath });
            if (files.length > SNAPSHOT_MAX_PARTS) {
                throw new SnapshotError("Stack has too many files to snapshot");
            }
        }
    };
    await walk(root, "", 0);
    return files;
}

async function uploadStackFile(
    store: SnapshotStoreClient,
    stackName: string,
    snapshotId: string,
    storePath: string,
    absPath: string,
): Promise<SnapshotPart> {
    const hash = createHash("sha256");
    let size = 0;
    const handle = await fsAsync.open(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const buffer = Buffer.alloc(SNAPSHOT_CHUNK_BYTES);
        while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) {
                break;
            }
            const chunk = Buffer.from(buffer.subarray(0, bytesRead));
            hash.update(chunk);
            await store.writeChunk(stackName, snapshotId, storePath, size, chunk);
            size += chunk.length;
        }
    } finally {
        await handle.close();
    }
    if (size === 0) {
        await store.writeChunk(stackName, snapshotId, storePath, 0, Buffer.alloc(0));
    }
    return { path: storePath, kind: "stack-file", size, sha256: hash.digest("hex") };
}

async function stackIsRunning(stack: SourceStack): Promise<boolean> {
    let res: CommandResult;
    try {
        res = await runCommand("docker", stack.getComposeOptions("ps", "--format", "json"), {
            cwd: stack.path,
            timeoutMs: COMMAND_TIMEOUT_MS,
        });
    } catch (error) {
        throw new SnapshotError("Failed to check stack service status: " + messageOf(error));
    }
    if (res.error || res.code !== 0) {
        throw new SnapshotError("Failed to check stack service status: " + dockerFailureText(res));
    }
    const stdout = res.stdout.trim();
    if (stdout.length === 0) {
        return false;
    }
    let items: unknown[] = [];
    let parsedWhole = false;
    try {
        const parsed = JSON.parse(stdout) as unknown;
        parsedWhole = true;
        if (Array.isArray(parsed)) {
            items = parsed;
        } else if (parsed && typeof parsed === "object") {
            items = [parsed];
        } else {
            throw new SnapshotError("Failed to parse the stack service status: unexpected JSON value");
        }
    } catch (error) {
        if (error instanceof SnapshotError) {
            throw error;
        }
        parsedWhole = false;
    }
    if (!parsedWhole) {
        for (const line of stdout.split("\n")) {
            const trimmed = line.trim();
            if (trimmed.length === 0) {
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                throw new SnapshotError("Failed to parse the stack service status: unparseable output");
            }
            if (Array.isArray(parsed)) {
                items.push(...parsed);
            } else {
                items.push(parsed);
            }
        }
    }
    let running = false;
    for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new SnapshotError("Failed to parse the stack service status: unexpected entry");
        }
        const obj = item as Record<string, unknown>;
        const stateValue = typeof obj.State === "string" ? obj.State : typeof obj.Status === "string" ? obj.Status : "";
        const state = (/^[a-z]+/.exec(stateValue.trim().toLowerCase()) ?? [""])[0];
        if (state.length === 0) {
            throw new SnapshotError("Failed to parse the stack service status: missing service state");
        }
        if (state !== "exited" && state !== "dead" && state !== "created") {
            running = true;
        }
    }
    return running;
}

function padNumber(value: number, length = 2): string {
    return String(value).padStart(length, "0");
}

function generateSnapshotId(now: Date = new Date()): string {
    const stamp =
        now.getUTCFullYear() +
        padNumber(now.getUTCMonth() + 1) +
        padNumber(now.getUTCDate()) +
        "-" +
        padNumber(now.getUTCHours()) +
        padNumber(now.getUTCMinutes()) +
        padNumber(now.getUTCSeconds());
    const bytes = randomBytes(4);
    let suffix = "";
    for (let index = 0; index < 4; index += 1) {
        suffix += SNAPSHOT_ID_ALPHABET[bytes[index] % SNAPSHOT_ID_ALPHABET.length];
    }
    return stamp + "-" + suffix;
}

function localNodeId(runtime: Runtime): string {
    const identity = runtime.nodeIdentity as unknown as {
        getLocalInfo?: () => { nodeId?: unknown };
        getIdentity?: () => { node_id?: unknown };
    };
    try {
        const info = identity.getLocalInfo?.();
        if (info && typeof info.nodeId === "string" && info.nodeId.length > 0) {
            return info.nodeId;
        }
    } catch {
        // fall through to the raw identity row
    }
    try {
        const row = identity.getIdentity?.();
        if (row && typeof row.node_id === "string" && row.node_id.length > 0) {
            return row.node_id;
        }
    } catch {
        // fall through to the error below
    }
    throw new SnapshotError("Unable to determine the local node identity");
}

async function readOwnMountInfo(): Promise<string | undefined> {
    try {
        return await fsAsync.readFile("/proc/self/mountinfo", "utf-8");
    } catch {
        return undefined;
    }
}

async function resolveHelperImage(runtime: Runtime): Promise<string> {
    const configured = runtime.config.snapshotHelperImage;
    if (typeof configured === "string" && configured.trim().length > 0) {
        return configured.trim();
    }
    if (cachedHelperImage) {
        return cachedHelperImage;
    }
    const candidates = ownContainerIdCandidates(hostname(), await readOwnMountInfo());
    for (const candidate of candidates) {
        let res: CommandResult;
        try {
            res = await runCommand("docker", ["inspect", "--format", "{{.Image}}", candidate], { timeoutMs: 5000 });
        } catch {
            continue;
        }
        if (res.error || res.code !== 0) {
            continue;
        }
        const image = res.stdout.trim();
        if (image.length > 0) {
            cachedHelperImage = image;
            return image;
        }
    }
    throw new SnapshotError(
        "Unable to resolve the Impila container image for snapshot helpers. Set IMPILA_SNAPSHOT_HELPER_IMAGE to a Docker image that contains tar.",
    );
}

function killChild(child: ChildProcess): void {
    try {
        child.kill("SIGKILL");
    } catch {
        // already gone
    }
}

function newHelperContainerName(): string {
    return HELPER_CONTAINER_PREFIX + randomBytes(8).toString("hex");
}

async function removeHelperContainer(name: string): Promise<void> {
    try {
        await runCommand("docker", ["rm", "-f", name], { timeoutMs: HELPER_CLEANUP_TIMEOUT_MS });
    } catch {
        // Best-effort cleanup; the CLI or daemon may already be gone.
    }
}

function captureVolume(
    store: SnapshotStoreClient,
    stackName: string,
    snapshotId: string,
    volumeKey: string,
    volumeName: string,
    helperImage: string,
): Promise<SnapshotPart> {
    const relPath = "volumes/" + volumeKey + ".tar.gz";
    const helperName = newHelperContainerName();
    return new Promise((resolve, reject) => {
        let child: ChildProcess;
        try {
            child = spawn(
                "docker",
                [
                    "run",
                    "--rm",
                    "--name",
                    helperName,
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
                    volumeName + ":/data:ro",
                    "--entrypoint",
                    "tar",
                    helperImage,
                    "-C",
                    "/data",
                    "-czf",
                    "-",
                    ".",
                ],
                { stdio: ["ignore", "pipe", "pipe"] },
            );
        } catch (error) {
            reject(new SnapshotError("Failed to start the volume snapshot helper for '" + volumeKey + "': " + messageOf(error)));
            return;
        }
        let settled = false;
        let spawnError: Error | undefined;
        let stderr = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fail = (error: SnapshotError) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            killChild(child);
            void removeHelperContainer(helperName).finally(() => reject(error));
        };
        timer = setTimeout(() => {
            fail(new SnapshotError("Timed out while capturing volume '" + volumeKey + "' (" + volumeName + ")"));
        }, HELPER_TIMEOUT_MS);
        timer.unref?.();
        child.stderr?.on("data", (raw: Buffer | string) => {
            if (stderr.length < MAX_HELPER_STDERR) {
                stderr += raw.toString();
                if (stderr.length > MAX_HELPER_STDERR) {
                    stderr = stderr.slice(0, MAX_HELPER_STDERR);
                }
            }
        });
        const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
            child.once("close", (code, signal) => resolveClose({ code, signal }));
            child.once("error", (error) => {
                spawnError = error;
                resolveClose({ code: null, signal: null });
                fail(new SnapshotError("Failed to start the volume snapshot helper for '" + volumeKey + "': " + error.message));
            });
        });
        void (async () => {
            const hash = createHash("sha256");
            let size = 0;
            let carryParts: Buffer[] = [];
            let carryLength = 0;
            const flush = async (flushAll: boolean): Promise<void> => {
                while (carryLength > 0) {
                    if (!flushAll && carryLength < SNAPSHOT_CHUNK_BYTES) {
                        break;
                    }
                    const merged = Buffer.concat(carryParts, carryLength);
                    const take = Math.min(SNAPSHOT_CHUNK_BYTES, merged.length);
                    const chunk = merged.subarray(0, take);
                    hash.update(chunk);
                    await store.writeChunk(stackName, snapshotId, relPath, size, chunk);
                    size += take;
                    carryLength -= take;
                    if (take < merged.length) {
                        carryParts = [Buffer.from(merged.subarray(take))];
                    } else {
                        carryParts = [];
                    }
                }
                if (flushAll) {
                    carryParts = [];
                    carryLength = 0;
                }
            };
            try {
                const stdout = child.stdout;
                if (stdout) {
                    for await (const raw of stdout) {
                        if (settled) {
                            break;
                        }
                        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
                        if (chunk.length === 0) {
                            continue;
                        }
                        carryParts.push(chunk);
                        carryLength += chunk.length;
                        await flush(false);
                    }
                }
                if (settled) {
                    return;
                }
                await flush(true);
                const exit = await closed;
                if (settled) {
                    return;
                }
                if (spawnError) {
                    fail(new SnapshotError("Failed to start the volume snapshot helper for '" + volumeKey + "': " + spawnError.message));
                    return;
                }
                if (exit.code !== 0) {
                    const detail = stderr.trim();
                    fail(
                        new SnapshotError(
                            "Volume snapshot helper failed for '" +
                                volumeKey +
                                "' (" +
                                volumeName +
                                ")" +
                                (detail.length > 0 ? ": " + detail : " (exit code " + (exit.code === null ? "unknown" : exit.code) + ")"),
                        ),
                    );
                    return;
                }
                if (size === 0) {
                    await store.writeChunk(stackName, snapshotId, relPath, 0, Buffer.alloc(0));
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                resolve({ path: relPath, kind: "volume", volumeKey, size, sha256: hash.digest("hex") });
            } catch (error) {
                fail(
                    error instanceof SnapshotError
                        ? error
                        : new SnapshotError("Failed to capture volume '" + volumeKey + "' (" + volumeName + "): " + messageOf(error)),
                );
            }
        })();
    });
}

function writeToChild(stdin: Writable, data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            stdin.off("drain", onDrain);
            stdin.off("error", onError);
            stdin.off("close", onClose);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        };
        const onDrain = () => finish();
        const onError = (error: Error) => finish(error);
        const onClose = () => finish(new Error("Volume restore helper closed before receiving the archive"));
        stdin.once("error", onError);
        stdin.once("close", onClose);
        let written: boolean;
        try {
            written = stdin.write(data);
        } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
            return;
        }
        if (written) {
            finish();
        } else {
            stdin.once("drain", onDrain);
        }
    });
}

function extractVolumePart(
    store: SnapshotStoreClient,
    sourceStackName: string,
    snapshotId: string,
    part: SnapshotPart,
    targetVolumeName: string,
    helperImage: string,
): Promise<void> {
    const volumeKey = part.volumeKey ?? "";
    const helperName = newHelperContainerName();
    return new Promise((resolve, reject) => {
        let child: ChildProcess;
        try {
            child = spawn(
                "docker",
                [
                    "run",
                    "--rm",
                    "--name",
                    helperName,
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
                    targetVolumeName + ":/data",
                    "--entrypoint",
                    "tar",
                    helperImage,
                    "-C",
                    "/data",
                    "-xzf",
                    "-",
                ],
                { stdio: ["pipe", "ignore", "pipe"] },
            );
        } catch (error) {
            reject(new SnapshotError("Failed to start the volume restore helper for '" + volumeKey + "': " + messageOf(error)));
            return;
        }
        const stdin = child.stdin;
        if (!stdin) {
            killChild(child);
            reject(new SnapshotError("Failed to open the volume restore helper input for '" + volumeKey + "'"));
            return;
        }
        let settled = false;
        let spawnError: Error | undefined;
        let stdinError: Error | undefined;
        let stderr = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fail = (error: SnapshotError) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            killChild(child);
            try {
                stdin.destroy();
            } catch {
                // stream already closed
            }
            void removeHelperContainer(helperName).finally(() => reject(error));
        };
        timer = setTimeout(() => {
            fail(new SnapshotError("Timed out while restoring volume '" + volumeKey + "' (" + targetVolumeName + ")"));
        }, HELPER_TIMEOUT_MS);
        timer.unref?.();
        stdin.on("error", (error: Error) => {
            stdinError = error;
        });
        child.stderr?.on("data", (raw: Buffer | string) => {
            if (stderr.length < MAX_HELPER_STDERR) {
                stderr += raw.toString();
                if (stderr.length > MAX_HELPER_STDERR) {
                    stderr = stderr.slice(0, MAX_HELPER_STDERR);
                }
            }
        });
        const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
            child.once("close", (code, signal) => resolveClose({ code, signal }));
            child.once("error", (error) => {
                spawnError = error;
                resolveClose({ code: null, signal: null });
                fail(new SnapshotError("Failed to start the volume restore helper for '" + volumeKey + "': " + error.message));
            });
        });
        void (async () => {
            try {
                const hash = createHash("sha256");
                let written = 0;
                while (written < part.size) {
                    if (settled) {
                        return;
                    }
                    const length = Math.min(SNAPSHOT_CHUNK_BYTES, part.size - written);
                    const { data } = await store.readChunk(sourceStackName, snapshotId, part.path, written, length);
                    if (!Buffer.isBuffer(data) || data.length === 0) {
                        throw new SnapshotError("Unexpected end of snapshot part: " + part.path);
                    }
                    if (data.length > length) {
                        throw new SnapshotError("Snapshot part returned too many bytes: " + part.path);
                    }
                    hash.update(data);
                    await writeToChild(stdin, data);
                    written += data.length;
                }
                if (written !== part.size) {
                    throw new SnapshotError("Snapshot part size mismatch: " + part.path);
                }
                if (hash.digest("hex") !== part.sha256) {
                    throw new SnapshotError("Snapshot part checksum mismatch: " + part.path);
                }
                if (stdinError) {
                    throw new SnapshotError("Failed to stream the volume archive to the restore helper: " + messageOf(stdinError));
                }
                stdin.end();
                const exit = await closed;
                if (settled) {
                    return;
                }
                if (spawnError) {
                    fail(new SnapshotError("Failed to start the volume restore helper for '" + volumeKey + "': " + spawnError.message));
                    return;
                }
                if (exit.code !== 0) {
                    const detail = stderr.trim();
                    fail(
                        new SnapshotError(
                            "Volume restore helper failed for '" +
                                volumeKey +
                                "' (" +
                                targetVolumeName +
                                ")" +
                                (detail.length > 0 ? ": " + detail : " (exit code " + (exit.code === null ? "unknown" : exit.code) + ")"),
                        ),
                    );
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                resolve();
            } catch (error) {
                fail(
                    error instanceof SnapshotError
                        ? error
                        : new SnapshotError("Failed to restore volume '" + volumeKey + "': " + messageOf(error)),
                );
            }
        })();
    });
}

/** Remove every entry inside a volume through a fresh, network-disabled helper container. */
function clearVolumeContents(volumeKey: string, targetVolumeName: string, helperImage: string): Promise<void> {
    const helperName = newHelperContainerName();
    return new Promise((resolve, reject) => {
        let child: ChildProcess;
        try {
            child = spawn(
                "docker",
                [
                    "run",
                    "--rm",
                    "--name",
                    helperName,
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
                    targetVolumeName + ":/data",
                    "--entrypoint",
                    "sh",
                    helperImage,
                    "-c",
                    "find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +",
                ],
                { stdio: ["ignore", "ignore", "pipe"] },
            );
        } catch (error) {
            reject(new SnapshotError("Failed to start the volume cleanup helper for '" + volumeKey + "': " + messageOf(error)));
            return;
        }
        let settled = false;
        let stderr = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fail = (error: SnapshotError) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            killChild(child);
            void removeHelperContainer(helperName).finally(() => reject(error));
        };
        timer = setTimeout(() => {
            fail(new SnapshotError("Timed out while clearing volume '" + volumeKey + "' (" + targetVolumeName + ")"));
        }, HELPER_TIMEOUT_MS);
        timer.unref?.();
        child.stderr?.on("data", (raw: Buffer | string) => {
            if (stderr.length < MAX_HELPER_STDERR) {
                stderr += raw.toString();
                if (stderr.length > MAX_HELPER_STDERR) {
                    stderr = stderr.slice(0, MAX_HELPER_STDERR);
                }
            }
        });
        child.once("error", (error: Error) => {
            fail(new SnapshotError("Failed to start the volume cleanup helper for '" + volumeKey + "': " + error.message));
        });
        child.once("close", (code) => {
            if (settled) {
                return;
            }
            if (code !== 0) {
                const detail = stderr.trim();
                fail(
                    new SnapshotError(
                        "Volume cleanup helper failed for '" +
                            volumeKey +
                            "' (" +
                            targetVolumeName +
                            ")" +
                            (detail.length > 0 ? ": " + detail : " (exit code " + (code === null ? "unknown" : code) + ")"),
                    ),
                );
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            resolve();
        });
    });
}

async function resolveTargetFilePath(root: string, rel: string): Promise<string> {
    const validated = validateSnapshotPartRelPath("stack/" + rel);
    if (validated !== "stack/" + rel) {
        throw new SnapshotError("Invalid snapshot path");
    }
    const absRoot = path.resolve(root);
    const resolved = path.resolve(absRoot, rel);
    if (resolved === absRoot || !resolved.startsWith(absRoot + path.sep)) {
        throw new SnapshotError("Invalid snapshot path");
    }
    const segments = rel.split("/");
    let current = absRoot;
    for (let index = 0; index < segments.length; index += 1) {
        current = path.join(current, segments[index]);
        let stat = await lstatOrNull(current);
        if (!stat) {
            if (index < segments.length - 1) {
                try {
                    await fsAsync.mkdir(current);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
                        throw new SnapshotError("Failed to create the target stack directory: " + messageOf(error));
                    }
                }
                stat = await lstatOrNull(current);
                if (!stat) {
                    throw new SnapshotError("Failed to create the target stack directory");
                }
            } else {
                continue;
            }
        }
        if (stat.isSymbolicLink()) {
            throw new SnapshotError("Refusing to write through a symbolic link in the target stack: " + rel);
        }
        if (index < segments.length - 1) {
            if (!stat.isDirectory()) {
                throw new SnapshotError("Invalid snapshot path: " + rel);
            }
        } else {
            throw new SnapshotError("Target stack file already exists: " + rel);
        }
    }
    return resolved;
}

/**
 * Resolve a snapshot stack-file path for an in-place overwrite: the path must
 * stay inside the stack directory and must not traverse a symlink, but an
 * existing regular file at the destination is replaced instead of rejected.
 */
async function resolveInPlaceFilePath(root: string, rel: string): Promise<string> {
    const validated = validateSnapshotPartRelPath("stack/" + rel);
    if (validated !== "stack/" + rel) {
        throw new SnapshotError("Invalid snapshot path");
    }
    const absRoot = path.resolve(root);
    const resolved = path.resolve(absRoot, rel);
    if (resolved === absRoot || !resolved.startsWith(absRoot + path.sep)) {
        throw new SnapshotError("Invalid snapshot path");
    }
    const segments = rel.split("/");
    let current = absRoot;
    for (let index = 0; index < segments.length; index += 1) {
        current = path.join(current, segments[index]);
        let stat = await lstatOrNull(current);
        if (!stat) {
            if (index < segments.length - 1) {
                try {
                    await fsAsync.mkdir(current);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
                        throw new SnapshotError("Failed to create the target stack directory: " + messageOf(error));
                    }
                }
                stat = await lstatOrNull(current);
                if (!stat) {
                    throw new SnapshotError("Failed to create the target stack directory");
                }
            } else {
                continue;
            }
        }
        if (stat.isSymbolicLink()) {
            throw new SnapshotError("Refusing to write through a symbolic link in the target stack: " + rel);
        }
        if (index < segments.length - 1) {
            if (!stat.isDirectory()) {
                throw new SnapshotError("Invalid snapshot path: " + rel);
            }
        } else if (!stat.isFile()) {
            throw new SnapshotError("Target stack path is not a regular file: " + rel);
        }
    }
    return resolved;
}

/** Stream one stack-file snapshot part into a confined destination file with size and checksum verification. */
async function writeStackFilePart(
    store: SnapshotStoreClient,
    sourceStackName: string,
    snapshotId: string,
    part: SnapshotPart,
    filePath: string,
    allowOverwrite: boolean,
): Promise<void> {
    if (!allowOverwrite) {
        await writeStackFilePartToFile(store, sourceStackName, snapshotId, part, filePath);
        return;
    }
    // Verify into a sibling temporary file first so an existing stack file is
    // only replaced after its size and checksum match the manifest.
    const tempPath = path.join(path.dirname(filePath), "." + path.basename(filePath) + ".impila-restore-" + randomBytes(6).toString("hex"));
    try {
        await writeStackFilePartToFile(store, sourceStackName, snapshotId, part, tempPath);
        await fsAsync.rename(tempPath, filePath);
    } catch (error) {
        try {
            await fsAsync.rm(tempPath, { force: true });
        } catch {
            // best-effort cleanup of the temporary file
        }
        throw error;
    }
}

async function writeStackFilePartToFile(
    store: SnapshotStoreClient,
    sourceStackName: string,
    snapshotId: string,
    part: SnapshotPart,
    filePath: string,
): Promise<void> {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
    const hash = createHash("sha256");
    let written = 0;
    const handle = await fsAsync.open(filePath, flags, 0o644);
    try {
        while (written < part.size) {
            const length = Math.min(SNAPSHOT_CHUNK_BYTES, part.size - written);
            const { data } = await store.readChunk(sourceStackName, snapshotId, part.path, written, length);
            if (!Buffer.isBuffer(data) || data.length === 0) {
                throw new SnapshotError("Unexpected end of snapshot part: " + part.path);
            }
            if (data.length > length) {
                throw new SnapshotError("Snapshot part returned too many bytes: " + part.path);
            }
            hash.update(data);
            await handle.write(data, 0, data.length, written);
            written += data.length;
        }
    } finally {
        await handle.close();
    }
    if (written !== part.size) {
        throw new SnapshotError("Snapshot part size mismatch: " + part.path);
    }
    if (hash.digest("hex") !== part.sha256) {
        throw new SnapshotError("Snapshot part checksum mismatch: " + part.path);
    }
}

/** Read a snapshot part and verify its size and sha256 without mutating anything. */
async function verifySnapshotPart(
    store: SnapshotStoreClient,
    sourceStackName: string,
    snapshotId: string,
    part: SnapshotPart,
): Promise<void> {
    const hash = createHash("sha256");
    let read = 0;
    while (read < part.size) {
        const length = Math.min(SNAPSHOT_CHUNK_BYTES, part.size - read);
        const { data } = await store.readChunk(sourceStackName, snapshotId, part.path, read, length);
        if (!Buffer.isBuffer(data) || data.length === 0) {
            throw new SnapshotError("Unexpected end of snapshot part: " + part.path);
        }
        if (data.length > length) {
            throw new SnapshotError("Snapshot part returned too many bytes: " + part.path);
        }
        hash.update(data);
        read += data.length;
    }
    if (read !== part.size) {
        throw new SnapshotError("Snapshot part size mismatch: " + part.path);
    }
    if (hash.digest("hex") !== part.sha256) {
        throw new SnapshotError("Snapshot part checksum mismatch: " + part.path);
    }
}

export async function listSnapshotTargets(runtime: Runtime, input: { stackName: unknown }): Promise<SnapshotTargetInfo[]> {
    validateSnapshotStackName(input.stackName);
    const targets: SnapshotTargetInfo[] = [
        { id: "local", kind: "local", label: "This node", online: true, location: runtime.config.backupDir },
    ];
    const peers = runtime.peers.list().map((row) => ({
        id: row.node_id,
        kind: "peer" as const,
        label: row.name && row.name.length > 0 ? row.name : row.node_id,
        online: runtime.peerManager.getStatus(row.node_id) === "online",
    }));
    peers.sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
    return [...targets, ...peers];
}

export async function createStackSnapshot(
    runtime: Runtime,
    sink: TerminalSink,
    actor: SnapshotActor,
    input: {
        stackName: unknown;
        target?: unknown;
        lock?: boolean;
        onProgress?: (phase: string) => void;
        onFinalized?: (snapshot: SnapshotSummary) => void;
        /** Leave a stopped running source stack stopped after capture (move-v2 owns its restart policy). */
        keepStopped?: boolean;
        /** Invoked after the source stack was stopped, so callers can track restart responsibility. */
        onSourceStopped?: () => void;
    },
): Promise<SnapshotSummary> {
    void actor;
    const stackName = validateSnapshotStackName(input.stackName);
    const target = normalizeSnapshotTarget(input.target);
    const reportProgress = (phase: string) => {
        try {
            input.onProgress?.(phase);
        } catch {
            // Progress reporting must never break a snapshot.
        }
    };
    const nodeId = localNodeId(runtime);
    const store = resolveStoreClient(runtime, target, nodeId);
    const run = async (): Promise<SnapshotSummary> => {
        reportProgress("starting");
        let stack: SourceStack;
        try {
            stack = (await runtime.stackService.getStack(stackName)) as unknown as SourceStack;
        } catch (error) {
            throw new SnapshotError("Stack not found: " + messageOf(error));
        }
        if (!stack.isManagedByDockge) {
            throw new SnapshotError("Stack is not managed by Impila: " + stackName);
        }
        if (readManagedStackMarker(stack.path)) {
            throw new SnapshotError("Stacks managed by Impila cannot be snapshotted or restored: " + stackName);
        }
        if (stack.getOperation("")) {
            throw new SnapshotError("Another compose operation is already running for stack " + stackName);
        }
        let info: SnapshotStoreInfo;
        try {
            info = await store.info();
        } catch (error) {
            throw error instanceof SnapshotError ? error : new SnapshotError("Failed to read backup store info: " + messageOf(error));
        }
        if (!(info.freeBytes > MIN_STORE_FREE_BYTES)) {
            throw new SnapshotError("The backup store has less than 64 MiB of free space");
        }

        const stackPath = path.resolve(stack.path);
        let configResult: CommandResult;
        try {
            configResult = await runCommand("docker", stack.getComposeOptions("config", "--format", "json"), {
                cwd: stackPath,
                timeoutMs: COMMAND_TIMEOUT_MS,
            });
        } catch (error) {
            throw new SnapshotError("Failed to read the stack compose configuration: " + messageOf(error));
        }
        if (configResult.error || configResult.code !== 0) {
            throw new SnapshotError("Failed to read the stack compose configuration: " + commandErrorText(configResult));
        }
        let parsedConfig: unknown;
        try {
            parsedConfig = JSON.parse(configResult.stdout);
        } catch {
            throw new SnapshotError("Failed to parse the stack compose configuration");
        }
        if (!parsedConfig || typeof parsedConfig !== "object" || Array.isArray(parsedConfig)) {
            throw new SnapshotError("Failed to parse the stack compose configuration");
        }
        const dataset = await resolveComposeDataset(parsedConfig as Record<string, unknown>, stackPath);
        const files = await collectStackFiles(stackPath);
        if (files.length + dataset.captures.length > SNAPSHOT_MAX_PARTS) {
            throw new SnapshotError("Stack has too many files to snapshot");
        }
        const wasRunning = await stackIsRunning(stack);
        let helperImage: string | undefined;
        if (dataset.captures.length > 0) {
            helperImage = await resolveHelperImage(runtime);
        }
        const snapshotId = generateSnapshotId();
        let stopAttempted = false;
        let beginAttempted = false;
        let manifest: SnapshotManifest | undefined;
        try {
            if (wasRunning) {
                stopAttempted = true;
                reportProgress("stopping");
                await stack.stop(sink);
                notifyStackList(runtime);
                try {
                    input.onSourceStopped?.();
                } catch {
                    // Callback errors must never break a snapshot.
                }
            }
            beginAttempted = true;
            reportProgress("capturing");
            await store.begin(stackName, snapshotId);
            reportProgress("uploading");
            const parts: SnapshotPart[] = [];
            for (const file of files) {
                parts.push(await uploadStackFile(store, stackName, snapshotId, file.path, file.absPath));
            }
            for (const capture of dataset.captures) {
                parts.push(await captureVolume(store, stackName, snapshotId, capture.key, capture.name, helperImage as string));
            }
            manifest = {
                format: SNAPSHOT_FORMAT,
                snapshotId,
                stackName,
                createdAt: new Date().toISOString(),
                nodeId,
                impilaVersion: runtime.packageVersion,
                consistency: "stopped",
                compose: { projectName: dataset.projectName, volumes: dataset.volumes },
                parts,
                warnings: dataset.warnings,
            };
            reportProgress("finalizing");
            await store.finalize(stackName, snapshotId, manifest);
            try {
                input.onFinalized?.(summarizeSnapshotManifest(manifest as SnapshotManifest));
            } catch {
                // Finalized notification must never break a snapshot.
            }
        } catch (error) {
            let message = "Failed to create snapshot: " + messageOf(error);
            if (beginAttempted) {
                try {
                    await store.abort(stackName, snapshotId);
                } catch (abortError) {
                    message += ". Aborting the incomplete snapshot also failed: " + messageOf(abortError);
                }
            }
            if (wasRunning && stopAttempted && input.keepStopped !== true) {
                try {
                    reportProgress("restarting");
                    await stack.start(sink);
                    notifyStackList(runtime);
                    message += ". The source stack was restarted";
                } catch (restartError) {
                    message += ". Restarting the source stack also failed: " + messageOf(restartError);
                }
            }
            throw new SnapshotError(message);
        }
        if (wasRunning && stopAttempted && input.keepStopped !== true) {
            try {
                reportProgress("restarting");
                await stack.start(sink);
                notifyStackList(runtime);
            } catch (error) {
                notifyStackList(runtime);
                throw new SnapshotError("Snapshot " + snapshotId + " was created, but restarting the stack failed: " + messageOf(error));
            }
        }
        return summarizeSnapshotManifest(manifest as SnapshotManifest);
    };
    if (input.lock === false) {
        return run();
    }
    return withStackLocks([stackName], run);
}

export async function listStackSnapshots(runtime: Runtime, input: { stackName: unknown; target?: unknown }): Promise<SnapshotSummary[]> {
    const stackName = validateSnapshotStackName(input.stackName);
    const target = normalizeSnapshotTarget(input.target);
    const store = resolveStoreClient(runtime, target);
    return store.list(stackName);
}

export async function deleteStackSnapshot(
    runtime: Runtime,
    input: { stackName: unknown; snapshotId: unknown; target?: unknown; lock?: boolean },
): Promise<void> {
    const stackName = validateSnapshotStackName(input.stackName);
    const snapshotId = validateSnapshotId(input.snapshotId);
    const target = normalizeSnapshotTarget(input.target);
    const store = resolveStoreClient(runtime, target);
    if (input.lock === false) {
        await store.delete(stackName, snapshotId);
        return;
    }
    await withStackLocks([stackName], async () => {
        await store.delete(stackName, snapshotId);
    });
}

/** Restore failure that reports whether a target container start was attempted (may be running). */
export class SnapshotRestoreStartedError extends SnapshotError {
    readonly started: boolean;

    constructor(message: string, started: boolean) {
        super(message);
        this.name = "SnapshotError";
        this.started = started;
    }
}

interface RestoreSnapshotIntoStackInput {
    store: SnapshotStoreClient;
    ownerNodeId: string;
    sourceStackName: string;
    snapshotId: string;
    targetStackName: string;
    start: boolean;
    actor: SnapshotActor;
    copyTags: boolean;
    cleanupOnStartFailure: boolean;
    /** Validated host-port remap to apply to the restored root compose file. */
    portRemap: PortRemapEntry[];
    /** Source-resolved values of the variables touched by the remap. */
    portRemapEnv: Record<string, string>;
    /** Re-check active port conflicts against running local stacks before starting. */
    portConflictGuard: boolean;
}

function assertRestorableTargetName(targetStackName: string): void {
    if (
        isReservedStackName(targetStackName) ||
        RESERVED_STACK_ROOT_NAMES.has(targetStackName) ||
        targetStackName === "global.env" ||
        targetStackName === "dockge"
    ) {
        throw new SnapshotError("Target stack name is reserved: " + targetStackName);
    }
}

/** Shared restore body: writes a validated manifest into a new local stack. */
async function restoreSnapshotIntoStack(
    runtime: Runtime,
    sink: TerminalSink,
    input: RestoreSnapshotIntoStackInput,
): Promise<{ stackName: string }> {
    const {
        store,
        ownerNodeId,
        sourceStackName,
        snapshotId,
        targetStackName,
        start,
        actor,
        copyTags,
        cleanupOnStartFailure,
        portRemap,
        portRemapEnv,
        portConflictGuard,
    } = input;
    return withStackLocks([sourceStackName, targetStackName], async () => {
        let targetExists = false;
        try {
            await runtime.stackService.getStack(targetStackName);
            targetExists = true;
        } catch (error) {
            const message = messageOf(error);
            if (message !== "Stack not found") {
                throw new SnapshotError("Unable to check the target stack: " + message);
            }
        }
        if (targetExists) {
            throw new SnapshotError("Stack already exists");
        }
        const manifest = validateSnapshotManifest(await store.readManifest(sourceStackName, snapshotId));
        if (manifest.stackName !== sourceStackName || manifest.snapshotId !== snapshotId) {
            throw new SnapshotError("Snapshot manifest does not match the requested stack or snapshot");
        }
        if (manifest.nodeId !== ownerNodeId) {
            throw new SnapshotError("Snapshot belongs to a different node");
        }
        const volumeParts = manifest.parts.filter((part) => part.kind === "volume");
        let helperImage: string | undefined;
        if (volumeParts.length > 0) {
            helperImage = await resolveHelperImage(runtime);
        }
        const stacksDir = path.resolve(runtime.config.stacksDir);
        const targetDir = path.join(stacksDir, targetStackName);
        if (path.dirname(targetDir) !== stacksDir) {
            throw new SnapshotError("Invalid target stack path");
        }
        let dirCreated = false;
        const createdVolumes: string[] = [];
        const cleanupRestoredTarget = async (): Promise<string[]> => {
            const cleanupErrors: string[] = [];
            for (const volumeName of createdVolumes) {
                try {
                    const rmRes = await runCommand("docker", ["volume", "rm", volumeName], {
                        timeoutMs: COMMAND_TIMEOUT_MS,
                    });
                    if (rmRes.error || rmRes.code !== 0) {
                        cleanupErrors.push("removing volume '" + volumeName + "' failed: " + commandErrorText(rmRes));
                    }
                } catch (rmError) {
                    cleanupErrors.push("removing volume '" + volumeName + "' failed: " + messageOf(rmError));
                }
            }
            if (dirCreated) {
                try {
                    await fsAsync.rm(targetDir, { recursive: true, force: true });
                } catch (rmError) {
                    cleanupErrors.push("removing the target stack directory failed: " + messageOf(rmError));
                }
            }
            return cleanupErrors;
        };
        try {
            try {
                await fsAsync.mkdir(targetDir);
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
                    throw new SnapshotError("Stack already exists");
                }
                throw new SnapshotError("Failed to create the target stack directory: " + messageOf(error));
            }
            dirCreated = true;
            for (const part of manifest.parts) {
                if (part.kind !== "stack-file") {
                    continue;
                }
                const rel = part.path.startsWith("stack/") ? part.path.slice("stack/".length) : "";
                if (rel.length === 0) {
                    throw new SnapshotError("Invalid snapshot path");
                }
                const filePath = await resolveTargetFilePath(targetDir, rel);
                await writeStackFilePart(store, sourceStackName, snapshotId, part, filePath, false);
            }
            if (portRemap.length > 0) {
                const rootComposeName = acceptedComposeFileNames.find((name) =>
                    manifest.parts.some((part) => part.kind === "stack-file" && part.path === "stack/" + name),
                );
                if (!rootComposeName) {
                    throw new SnapshotError("The restored stack has no root compose file to remap");
                }
                const composePath = path.join(targetDir, rootComposeName);
                let composeText: string;
                try {
                    composeText = await fsAsync.readFile(composePath, "utf8");
                } catch {
                    throw new SnapshotError("Unable to read the restored compose file");
                }
                let envText: string | null = null;
                try {
                    envText = await fsAsync.readFile(path.join(targetDir, ".env"), "utf8");
                } catch {
                    envText = null;
                }
                let result: { compose: string; env: string | null; envChanged: boolean };
                try {
                    // Resolve source bindings with the carried source environment only: the
                    // target global.env/process env must not change how the source binding
                    // was resolved. Target process-env locks are still enforced by the apply.
                    const envMap = resolvePortRemapEnvironment(envText, null, {}, portRemapEnv);
                    const sourceBindings = extractComposePortBindings(composeText, envMap).bindings;
                    result = applyPortRemap(composeText, portRemap, {
                        envText,
                        globalEnvText: null,
                        environment: portRemapEnv,
                        processEnvironment: {},
                        lockEnvironment: process.env,
                    });
                    const inventory = await getLocalPortInventory(runtime, { fresh: true });
                    validatePortRemap(portRemap, sourceBindings, inventory.entries, { excludeStack: targetStackName });
                } catch (error) {
                    throw new SnapshotError(messageOf(error));
                }
                await fsAsync.writeFile(composePath, result.compose, "utf8");
                if (result.envChanged && result.env !== null) {
                    await fsAsync.writeFile(path.join(targetDir, ".env"), result.env, "utf8");
                }
            }
            await syncStackLogRotationOverride(runtime, targetDir);
            const composeArgs = getComposeCommandArgs("config", ["--format", "json"], {
                globalEnv: fs.existsSync(path.join(stacksDir, "global.env")),
                stackEnv: fs.existsSync(path.join(targetDir, ".env")),
            });
            const configRes = await runCommand("docker", composeArgs, {
                cwd: targetDir,
                timeoutMs: COMMAND_TIMEOUT_MS,
            });
            if (configRes.error || configRes.code !== 0) {
                throw new SnapshotError("Failed to read the restored stack compose configuration: " + commandErrorText(configRes));
            }
            let rawConfig: unknown;
            try {
                rawConfig = JSON.parse(configRes.stdout);
            } catch {
                throw new SnapshotError("Failed to parse the restored stack compose configuration");
            }
            if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
                throw new SnapshotError("Failed to parse the restored stack compose configuration");
            }
            if (portConflictGuard || portRemap.length > 0) {
                const restoredBindings = extractPortBindingsFromComposeConfig(rawConfig);
                const inventory = await getLocalPortInventory(runtime, { fresh: true });
                const conflicts = findStackPortConflicts(restoredBindings, inventory.entries, {
                    excludeStack: targetStackName,
                });
                if (hasActiveConflict(conflicts)) {
                    throw new SnapshotError("Port conflict on the target node: " + describeActiveConflicts(conflicts));
                }
            }
            const targetVolumes = parseComposeVolumes(rawConfig as Record<string, unknown>, targetDir);
            for (const part of volumeParts) {
                const volumeKey = part.volumeKey as string;
                const declaredVolume = targetVolumes.declared.get(volumeKey);
                if (!declaredVolume) {
                    throw new SnapshotError("Target compose configuration does not declare volume '" + volumeKey + "'");
                }
                const targetVolumeName = declaredVolume.name;
                if (declaredVolume.external) {
                    throw new SnapshotError("Cannot restore into the external volume " + targetVolumeName);
                }
                if (!TARGET_VOLUME_NAME_RE.test(targetVolumeName)) {
                    throw new SnapshotError("Invalid target volume name");
                }
                if (await volumeExists(targetVolumeName)) {
                    throw new SnapshotError("Target volume already exists: " + targetVolumeName);
                }
                const createRes = await runCommand(
                    "docker",
                    [
                        "volume",
                        "create",
                        "--label",
                        "com.docker.compose.project=" + targetVolumes.projectName,
                        "--label",
                        "com.docker.compose.volume=" + volumeKey,
                        targetVolumeName,
                    ],
                    { timeoutMs: COMMAND_TIMEOUT_MS },
                );
                if (createRes.error || createRes.code !== 0) {
                    throw new SnapshotError("Failed to create target volume '" + targetVolumeName + "': " + commandErrorText(createRes));
                }
                createdVolumes.push(targetVolumeName);
                await extractVolumePart(store, sourceStackName, snapshotId, part, targetVolumeName, helperImage as string);
            }
        } catch (error) {
            const cleanupErrors = await cleanupRestoredTarget();
            let message = error instanceof SnapshotError ? error.message : "Failed to restore snapshot: " + messageOf(error);
            if (cleanupErrors.length > 0) {
                message += ". Cleanup also failed: " + cleanupErrors.join("; ");
            }
            throw new SnapshotError(message);
        }
        if (copyTags) {
            try {
                const tags = runtime.authz.getStackTags(actor.endpoint, sourceStackName);
                runtime.accessControl.setStackTagsInternal(actor.userId, actor.endpoint, targetStackName, tags);
            } catch (error) {
                log.warn("snapshots", "Failed to copy stack tags to restored stack " + targetStackName + ": " + messageOf(error));
            }
        }
        notifyStackList(runtime);
        if (start) {
            let startAttempted = false;
            try {
                const stack = await runtime.stackService.getStack(targetStackName);
                startAttempted = true;
                await stack.start(sink);
                notifyStackList(runtime);
            } catch (error) {
                let cleanupErrors: string[] = [];
                if (cleanupOnStartFailure) {
                    cleanupErrors = await cleanupRestoredTarget();
                }
                notifyStackList(runtime);
                let message = "Stack was restored but failed to start: " + messageOf(error);
                if (cleanupErrors.length > 0) {
                    message += ". Cleanup also failed: " + cleanupErrors.join("; ");
                }
                throw new SnapshotRestoreStartedError(message, startAttempted);
            }
        }
        return { stackName: targetStackName };
    });
}

export async function restoreStackSnapshot(
    runtime: Runtime,
    sink: TerminalSink,
    actor: SnapshotActor,
    input: { stackName: unknown; snapshotId: unknown; targetStackName: unknown; target?: unknown; start?: unknown },
): Promise<{ stackName: string }> {
    const sourceStackName = validateSnapshotStackName(input.stackName);
    const snapshotId = validateSnapshotId(input.snapshotId);
    const targetStackName = validateRestoreStackName(input.targetStackName);
    const target = normalizeSnapshotTarget(input.target);
    if (input.start !== undefined && typeof input.start !== "boolean") {
        throw new SnapshotError("start must be a boolean");
    }
    const start = input.start === true;
    assertRestorableTargetName(targetStackName);
    const nodeId = localNodeId(runtime);
    const store = resolveStoreClient(runtime, target, nodeId);
    return restoreSnapshotIntoStack(runtime, sink, {
        store,
        ownerNodeId: nodeId,
        sourceStackName,
        snapshotId,
        targetStackName,
        start,
        actor,
        copyTags: true,
        cleanupOnStartFailure: false,
        portRemap: [],
        portRemapEnv: {},
        portConflictGuard: false,
    });
}

/**
 * Overwrite an existing local stack with a snapshot from the local backup store.
 *
 * Used by update policy rollback: every manifest part is read and verified
 * (size and sha256) before the stack is stopped or anything is mutated, then
 * stack files present in the snapshot are overwritten atomically (files absent
 * from the snapshot are left alone), named volume contents are cleared and
 * restored, and stack tags are never copied. The stack is stopped first and,
 * unless `start` is false, started again afterwards. A failure after mutation
 * triggers a best-effort restart and is reported together with the restart
 * state; when the final start fails the restored data is kept as-is (no
 * cleanup) and the error is thrown so the policy can report a failed rollback.
 */
export async function restoreSnapshotInPlace(
    runtime: Runtime,
    sink: TerminalSink,
    actor: SnapshotActor,
    input: { stackName: unknown; snapshotId: unknown; start?: unknown; lock?: boolean },
): Promise<{ stackName: string }> {
    void actor;
    const stackName = validateSnapshotStackName(input.stackName);
    const snapshotId = validateSnapshotId(input.snapshotId);
    if (input.start !== undefined && typeof input.start !== "boolean") {
        throw new SnapshotError("start must be a boolean");
    }
    const start = input.start !== false;
    if (readManagedStackMarker(path.join(runtime.config.stacksDir, stackName))) {
        throw new SnapshotError("Stacks managed by Impila cannot be restored in place: " + stackName);
    }
    const nodeId = localNodeId(runtime);
    const store = createLocalStoreClient(runtime.config.backupDir, nodeId);
    const run = async (): Promise<{ stackName: string }> => {
        const manifest = validateSnapshotManifest(await store.readManifest(stackName, snapshotId));
        if (manifest.stackName !== stackName || manifest.snapshotId !== snapshotId) {
            throw new SnapshotError("Snapshot manifest does not match the requested stack or snapshot");
        }
        if (manifest.nodeId !== nodeId) {
            throw new SnapshotError("Snapshot belongs to a different node");
        }
        let stack: SourceStack;
        try {
            stack = (await runtime.stackService.getStack(stackName)) as unknown as SourceStack;
        } catch (error) {
            throw new SnapshotError("Stack not found: " + messageOf(error));
        }
        if (!stack.isManagedByDockge) {
            throw new SnapshotError("Stack is not managed by Impila: " + stackName);
        }
        if (readManagedStackMarker(stack.path)) {
            throw new SnapshotError("Stacks managed by Impila cannot be snapshotted or restored: " + stackName);
        }
        if (stack.getOperation("")) {
            throw new SnapshotError("Another compose operation is already running for stack " + stackName);
        }
        const stackPath = path.resolve(stack.path);
        const volumeParts = manifest.parts.filter((part) => part.kind === "volume");
        let helperImage: string | undefined;
        if (volumeParts.length > 0) {
            helperImage = await resolveHelperImage(runtime);
        }
        for (const part of manifest.parts) {
            await verifySnapshotPart(store, stackName, snapshotId, part);
        }
        try {
            await stack.stop(sink);
        } catch (error) {
            throw new SnapshotError("Failed to stop the stack before restoring the snapshot: " + messageOf(error));
        }
        notifyStackList(runtime);
        try {
            for (const part of manifest.parts) {
                if (part.kind !== "stack-file") {
                    continue;
                }
                const rel = part.path.startsWith("stack/") ? part.path.slice("stack/".length) : "";
                if (rel.length === 0) {
                    throw new SnapshotError("Invalid snapshot path");
                }
                const filePath = await resolveInPlaceFilePath(stackPath, rel);
                await writeStackFilePart(store, stackName, snapshotId, part, filePath, true);
            }
            await syncStackLogRotationOverride(runtime, stackPath);
            if (volumeParts.length > 0) {
                let configRes: CommandResult;
                try {
                    configRes = await runCommand("docker", stack.getComposeOptions("config", "--format", "json"), {
                        cwd: stackPath,
                        timeoutMs: COMMAND_TIMEOUT_MS,
                    });
                } catch (error) {
                    throw new SnapshotError("Failed to read the restored stack compose configuration: " + messageOf(error));
                }
                if (configRes.error || configRes.code !== 0) {
                    throw new SnapshotError("Failed to read the restored stack compose configuration: " + commandErrorText(configRes));
                }
                let rawConfig: unknown;
                try {
                    rawConfig = JSON.parse(configRes.stdout);
                } catch {
                    throw new SnapshotError("Failed to parse the restored stack compose configuration");
                }
                if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
                    throw new SnapshotError("Failed to parse the restored stack compose configuration");
                }
                const targetVolumes = parseComposeVolumes(rawConfig as Record<string, unknown>, stackPath);
                const volumeTargets: Array<{ part: SnapshotPart; volumeKey: string; volumeName: string }> = [];
                for (const part of volumeParts) {
                    const volumeKey = part.volumeKey as string;
                    const declaredVolume = targetVolumes.declared.get(volumeKey);
                    if (!declaredVolume) {
                        throw new SnapshotError("Compose configuration does not declare volume '" + volumeKey + "'");
                    }
                    if (declaredVolume.external) {
                        throw new SnapshotError("Cannot restore into the external volume " + declaredVolume.name);
                    }
                    if (!TARGET_VOLUME_NAME_RE.test(declaredVolume.name)) {
                        throw new SnapshotError("Invalid target volume name");
                    }
                    volumeTargets.push({ part, volumeKey, volumeName: declaredVolume.name });
                }
                for (const entry of volumeTargets) {
                    if (await volumeExists(entry.volumeName)) {
                        await clearVolumeContents(entry.volumeKey, entry.volumeName, helperImage as string);
                    } else {
                        const createRes = await runCommand(
                            "docker",
                            [
                                "volume",
                                "create",
                                "--label",
                                "com.docker.compose.project=" + targetVolumes.projectName,
                                "--label",
                                "com.docker.compose.volume=" + entry.volumeKey,
                                entry.volumeName,
                            ],
                            { timeoutMs: COMMAND_TIMEOUT_MS },
                        );
                        if (createRes.error || createRes.code !== 0) {
                            throw new SnapshotError(
                                "Failed to create target volume '" + entry.volumeName + "': " + commandErrorText(createRes),
                            );
                        }
                    }
                    await extractVolumePart(store, stackName, snapshotId, entry.part, entry.volumeName, helperImage as string);
                }
            }
            notifyStackList(runtime);
        } catch (error) {
            let restartState: string;
            try {
                await stack.start(sink);
                notifyStackList(runtime);
                restartState = " The stack was restarted";
            } catch (restartError) {
                notifyStackList(runtime);
                restartState = " Restarting the stack also failed: " + messageOf(restartError);
            }
            const message = error instanceof SnapshotError ? error.message : "Failed to restore snapshot in place: " + messageOf(error);
            throw new SnapshotError(message + "." + restartState);
        }
        if (start) {
            try {
                await stack.start(sink);
                notifyStackList(runtime);
            } catch (error) {
                notifyStackList(runtime);
                throw new SnapshotError("Stack was restored but failed to start: " + messageOf(error));
            }
        }
        return { stackName };
    };
    if (input.lock === false) {
        return run();
    }
    return withStackLocks([stackName], run);
}

/**
 * Restore a snapshot from the local backup store that belongs to a remote
 * owner node, always as a new stack and without copying stack tags. Used by
 * the peer-only migration restore handler when a node moves a stack here.
 */
export async function restoreStagedSnapshot(
    runtime: Runtime,
    sink: TerminalSink,
    actor: SnapshotActor,
    input: {
        ownerNodeId: unknown;
        stackName: unknown;
        snapshotId: unknown;
        targetStackName?: unknown;
        start?: unknown;
        cleanupOnStartFailure?: unknown;
        portRemap?: unknown;
        portRemapEnv?: unknown;
    },
): Promise<{ stackName: string }> {
    const ownerNodeId = validateOwnerNodeId(input.ownerNodeId);
    const sourceStackName = validateSnapshotStackName(input.stackName);
    const snapshotId = validateSnapshotId(input.snapshotId);
    const rawTarget = input.targetStackName === undefined || input.targetStackName === null ? sourceStackName : input.targetStackName;
    const targetStackName = rawTarget === sourceStackName ? validateSnapshotStackName(rawTarget) : validateRestoreStackName(rawTarget);
    if (input.start !== undefined && typeof input.start !== "boolean") {
        throw new SnapshotError("start must be a boolean");
    }
    const start = input.start === true;
    if (input.cleanupOnStartFailure !== undefined && typeof input.cleanupOnStartFailure !== "boolean") {
        throw new SnapshotError("cleanupOnStartFailure must be a boolean");
    }
    const cleanupOnStartFailure = input.cleanupOnStartFailure === true;
    let portRemap: PortRemapEntry[];
    let portRemapEnv: Record<string, string>;
    try {
        portRemap = parsePortRemapInput(input.portRemap);
        portRemapEnv = parsePortRemapCarriedEnvironment(input.portRemapEnv);
    } catch (error) {
        throw new SnapshotError(messageOf(error));
    }
    assertRestorableTargetName(targetStackName);
    const store = createLocalStoreClient(runtime.config.backupDir, ownerNodeId);
    return restoreSnapshotIntoStack(runtime, sink, {
        store,
        ownerNodeId,
        sourceStackName,
        snapshotId,
        targetStackName,
        start,
        actor,
        copyTags: false,
        cleanupOnStartFailure,
        portRemap,
        portRemapEnv,
        portConflictGuard: true,
    });
}

export { SnapshotError } from "./snapshot-types";
