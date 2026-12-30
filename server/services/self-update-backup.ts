import { promises as fsAsync } from "node:fs";
import path from "node:path";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { isReservedStackName, readManagedStackMarker } from "./managed-stack";
import type { SelfUpdatePreBackup, SelfUpdateSnapshotInfo } from "./ops-types";
import { SNAPSHOT_ID_RE, SNAPSHOT_STACK_NAME_RE } from "./snapshot-types";
import { createStackSnapshot, deleteStackSnapshot, listStackSnapshots, type SnapshotActor } from "./snapshots";
import type { TerminalSink } from "./terminals";

export const SELF_UPDATE_PRE_BACKUP_FILE = "self-update-pre-backup.json";
export const SELF_UPDATE_SNAPSHOTS_FILE = "self-update-snapshots.json";
/** How many pre-update snapshot generations are kept per local stack. */
export const PRE_UPDATE_SNAPSHOT_KEEP = 3;

const OPS_ACTOR: SnapshotActor = { userId: 0, endpoint: "" };

/** Sink for automated snapshots; their output is not attached to a browser session. */
const OPS_SINK: TerminalSink = {
    id: "ops",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

interface LocalStackCandidate {
    name: string;
    path: string;
}

interface SnapshotRegistry {
    stacks: Record<string, string[]>;
}

export type SelfUpdatePreBackupRunner = (runtime: Runtime, options?: { now?: () => Date; keep?: number }) => Promise<SelfUpdatePreBackup>;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dataDirPath(runtime: Runtime, fileName: string): string {
    const dataDir = runtime.config?.dataDir;
    if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
        throw new Error("Impila data directory is not configured");
    }
    return path.join(path.resolve(dataDir), fileName);
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
    const temp = target + "." + process.pid + ".tmp";
    try {
        await fsAsync.writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
        await fsAsync.rename(temp, target);
    } catch (error) {
        await fsAsync.rm(temp, { force: true }).catch(() => undefined);
        throw error;
    }
}

function skippedRecord(at: string, reason: string): SelfUpdatePreBackup {
    return {
        status: "skipped",
        at,
        snapshots: [],
        skippedReason: reason,
        error: null,
        retentionDeleted: 0,
        retentionError: null,
    };
}

function failedRecord(at: string, error: string): SelfUpdatePreBackup {
    return {
        status: "failed",
        at,
        snapshots: [],
        skippedReason: null,
        error,
        retentionDeleted: 0,
        retentionError: null,
    };
}

function normalizeSnapshots(value: unknown): SelfUpdateSnapshotInfo[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const snapshots: SelfUpdateSnapshotInfo[] = [];
    for (const item of value) {
        if (!isPlainObject(item)) {
            continue;
        }
        const stackName = item.stackName;
        const snapshotId = item.snapshotId;
        if (typeof stackName !== "string" || !SNAPSHOT_STACK_NAME_RE.test(stackName)) {
            continue;
        }
        if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
            continue;
        }
        const sizeBytes = typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0 ? item.sizeBytes : 0;
        snapshots.push({ stackName, snapshotId, sizeBytes });
    }
    return snapshots;
}

function normalizePreBackup(value: unknown): SelfUpdatePreBackup | null {
    if (!isPlainObject(value)) {
        return null;
    }
    const status = value.status;
    if (status !== "success" && status !== "failed" && status !== "skipped") {
        return null;
    }
    if (typeof value.at !== "string" || value.at.length === 0) {
        return null;
    }
    return {
        status,
        at: value.at,
        snapshots: normalizeSnapshots(value.snapshots),
        skippedReason: typeof value.skippedReason === "string" ? value.skippedReason : null,
        error: typeof value.error === "string" ? value.error : null,
        retentionDeleted:
            typeof value.retentionDeleted === "number" && Number.isInteger(value.retentionDeleted) && value.retentionDeleted >= 0
                ? value.retentionDeleted
                : 0,
        retentionError: typeof value.retentionError === "string" ? value.retentionError : null,
    };
}

/** Persist the latest pre-update backup outcome so status survives a restart. */
export async function persistPreUpdateBackup(runtime: Runtime, record: SelfUpdatePreBackup): Promise<void> {
    try {
        await writeJsonAtomic(dataDirPath(runtime, SELF_UPDATE_PRE_BACKUP_FILE), record);
    } catch (error) {
        log.warn("self-update", "Failed to persist pre-update backup status: " + messageOf(error));
    }
}

/** Read the last persisted pre-update backup outcome, if any. */
export async function readPreUpdateBackup(runtime: Runtime): Promise<SelfUpdatePreBackup | null> {
    try {
        const raw = await fsAsync.readFile(dataDirPath(runtime, SELF_UPDATE_PRE_BACKUP_FILE), "utf-8");
        return normalizePreBackup(JSON.parse(raw) as unknown);
    } catch {
        return null;
    }
}

async function readSnapshotRegistry(runtime: Runtime): Promise<SnapshotRegistry> {
    try {
        const raw = await fsAsync.readFile(dataDirPath(runtime, SELF_UPDATE_SNAPSHOTS_FILE), "utf-8");
        const parsed = JSON.parse(raw) as unknown;
        if (!isPlainObject(parsed) || !isPlainObject(parsed.stacks)) {
            return { stacks: {} };
        }
        const stacks: Record<string, string[]> = {};
        for (const [name, ids] of Object.entries(parsed.stacks)) {
            if (!SNAPSHOT_STACK_NAME_RE.test(name) || !Array.isArray(ids)) {
                continue;
            }
            const valid = ids.filter((id): id is string => typeof id === "string" && SNAPSHOT_ID_RE.test(id));
            const unique = [...new Set(valid)];
            if (unique.length > 0) {
                stacks[name] = unique;
            }
        }
        return { stacks };
    } catch {
        return { stacks: {} };
    }
}

async function listLocalStacks(runtime: Runtime): Promise<LocalStackCandidate[]> {
    const list = await runtime.stackService.getStackList();
    const stacks: LocalStackCandidate[] = [];
    for (const [name, stack] of list) {
        if (isReservedStackName(name)) {
            continue;
        }
        if (stack.isManagedByDockge === false) {
            continue;
        }
        const stackPath = typeof stack.path === "string" ? stack.path : "";
        if (stackPath.length > 0 && readManagedStackMarker(stackPath)) {
            continue;
        }
        stacks.push({ name, path: stackPath });
    }
    stacks.sort((left, right) => left.name.localeCompare(right.name));
    return stacks;
}

async function cleanupCreatedSnapshots(runtime: Runtime, snapshots: SelfUpdateSnapshotInfo[]): Promise<string | null> {
    let cleanupError: string | null = null;
    for (const snapshot of snapshots) {
        try {
            await deleteStackSnapshot(runtime, {
                stackName: snapshot.stackName,
                snapshotId: snapshot.snapshotId,
                target: "local",
                lock: false,
            });
        } catch (error) {
            cleanupError = "Failed to delete incomplete pre-update snapshot " + snapshot.snapshotId + ": " + messageOf(error);
            log.warn("self-update", cleanupError);
        }
    }
    return cleanupError;
}

async function applyRetention(
    runtime: Runtime,
    snapshots: SelfUpdateSnapshotInfo[],
    keepCount: number,
): Promise<{ deleted: number; error: string | null }> {
    let deleted = 0;
    let error: string | null = null;
    const keep = Math.max(1, Math.floor(Number.isFinite(keepCount) ? keepCount : PRE_UPDATE_SNAPSHOT_KEEP));
    let registry: SnapshotRegistry;
    try {
        registry = await readSnapshotRegistry(runtime);
    } catch (readError) {
        registry = { stacks: {} };
        error = "Unable to read pre-update snapshot retention state: " + messageOf(readError);
    }
    const stacks: Record<string, string[]> = { ...registry.stacks };
    for (const snapshot of snapshots) {
        const previous = stacks[snapshot.stackName] ?? [];
        stacks[snapshot.stackName] = [snapshot.snapshotId, ...previous.filter((id) => id !== snapshot.snapshotId)];
    }
    for (const [stackName, ids] of Object.entries(stacks)) {
        const kept = ids.slice(0, keep);
        const stale = ids.slice(keep);
        if (stale.length === 0) {
            stacks[stackName] = kept;
            continue;
        }
        let existing: Set<string> | null = new Set<string>();
        try {
            const listed = await listStackSnapshots(runtime, { stackName, target: "local" });
            existing = new Set(listed.map((snapshot) => snapshot.snapshotId));
        } catch (listError) {
            existing = null;
            error = "Unable to list pre-update snapshots for stack " + stackName + ": " + messageOf(listError);
        }
        const remaining = [...kept];
        for (const id of stale) {
            if (existing === null) {
                // Without a reliable listing, keep tracking the id so a later update can prune it.
                remaining.push(id);
                continue;
            }
            if (!existing.has(id)) {
                // Another retention pass (for example a schedule) already removed it.
                continue;
            }
            try {
                await deleteStackSnapshot(runtime, { stackName, snapshotId: id, target: "local", lock: false });
                deleted += 1;
            } catch (deleteError) {
                remaining.push(id);
                error = "Failed to prune pre-update snapshot " + id + " for stack " + stackName + ": " + messageOf(deleteError);
            }
        }
        stacks[stackName] = remaining;
    }
    try {
        await writeJsonAtomic(dataDirPath(runtime, SELF_UPDATE_SNAPSHOTS_FILE), { stacks });
    } catch (writeError) {
        error = "Failed to save pre-update snapshot retention state: " + messageOf(writeError);
    }
    if (error) {
        log.warn("self-update", error);
    }
    return { deleted, error };
}

/**
 * Snapshot every local managed stack into the local backup store before the
 * Impila container is replaced. Uses the existing stopped-consistency snapshot
 * semantics (stack directory files, including compose/.env, plus declared named
 * volumes). Returns a failed record when a required snapshot cannot be created
 * so the caller can abort the update; returns skipped for no stacks, no
 * configured store or disabled backups. Older pre-update snapshot generations
 * beyond PRE_UPDATE_SNAPSHOT_KEEP are pruned per stack.
 */
export async function runPreUpdateSnapshots(
    runtime: Runtime,
    options: { now?: () => Date; keep?: number } = {},
): Promise<SelfUpdatePreBackup> {
    const at = (options.now ?? (() => new Date()))().toISOString();
    const backupDir = runtime.config?.backupDir;
    if (typeof backupDir !== "string" || backupDir.trim().length === 0) {
        return skippedRecord(at, "Local backup store is not configured");
    }
    let stacks: LocalStackCandidate[];
    try {
        stacks = await listLocalStacks(runtime);
    } catch (error) {
        return failedRecord(at, "Unable to list local stacks for the pre-update snapshot: " + messageOf(error));
    }
    if (stacks.length === 0) {
        return skippedRecord(at, "No local stacks to snapshot");
    }
    const snapshots: SelfUpdateSnapshotInfo[] = [];
    for (const stack of stacks) {
        const finalized: { current: SelfUpdateSnapshotInfo | null } = { current: null };
        try {
            const summary = await createStackSnapshot(runtime, OPS_SINK, OPS_ACTOR, {
                stackName: stack.name,
                target: "local",
                onFinalized: (snapshot) => {
                    finalized.current = {
                        stackName: stack.name,
                        snapshotId: snapshot.snapshotId,
                        sizeBytes: snapshot.sizeBytes,
                    };
                },
            });
            snapshots.push({
                stackName: stack.name,
                snapshotId: summary.snapshotId,
                sizeBytes: summary.sizeBytes,
            });
        } catch (error) {
            const cleanupTargets = [...snapshots];
            const finalizedSnapshot = finalized.current;
            if (finalizedSnapshot && !snapshots.some((snapshot) => snapshot.snapshotId === finalizedSnapshot.snapshotId)) {
                cleanupTargets.push(finalizedSnapshot);
            }
            const cleanupError = await cleanupCreatedSnapshots(runtime, cleanupTargets);
            let message = "Pre-update snapshot of stack " + stack.name + " failed: " + messageOf(error);
            if (cleanupError) {
                message += ". " + cleanupError;
            }
            return failedRecord(at, message);
        }
    }
    const retention = await applyRetention(runtime, snapshots, options.keep ?? PRE_UPDATE_SNAPSHOT_KEEP);
    return {
        status: "success",
        at,
        snapshots,
        skippedReason: null,
        error: null,
        retentionDeleted: retention.deleted,
        retentionError: retention.error,
    };
}
