/**
 * Shared contract for stack snapshots and backup stores (phase A).
 *
 * A snapshot is a directory in a backup store:
 *   <store>/<stackName>/<snapshotId>/manifest.json      (written last, atomic)
 *   <store>/<stackName>/<snapshotId>/stack/...          (files copied from the stack dir)
 *   <store>/<stackName>/<snapshotId>/volumes/<key>.tar.gz
 *
 * Keep this module free of runtime imports so both the orchestrator service and
 * the store host handlers (and their tests) can depend on it.
 */

export const SNAPSHOT_FORMAT = 1;
export const SNAPSHOT_MANIFEST_FILE = "manifest.json";
/** YYYYMMDD-HHMMSS-<4 lower-case base32 chars>. */
export const SNAPSHOT_ID_RE = /^\d{8}-\d{6}-[a-z2-7]{4}$/;
/** Same character set as FileService stack names. */
export const SNAPSHOT_STACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Restored stacks become new stack directories: keep the existing strict create set. */
export const SNAPSHOT_RESTORE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SNAPSHOT_VOLUME_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SNAPSHOT_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SNAPSHOT_MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_MAX_PARTS = 100_000;
export const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;
const MAX_REL_PATH_LENGTH = 2048;
const MAX_WARNINGS = 200;
const MAX_WARNING_LENGTH = 1000;

export class SnapshotError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SnapshotError";
    }
}

export interface SnapshotVolumeInfo {
    key: string;
    name: string;
    external: boolean;
}

export interface SnapshotPart {
    path: string;
    kind: "stack-file" | "volume";
    volumeKey?: string;
    size: number;
    sha256: string;
}

export interface SnapshotManifest {
    format: 1;
    snapshotId: string;
    stackName: string;
    createdAt: string;
    nodeId: string;
    impilaVersion: string;
    consistency: "stopped";
    compose: {
        projectName: string;
        volumes: SnapshotVolumeInfo[];
    };
    parts: SnapshotPart[];
    warnings: string[];
}

export interface SnapshotSummary {
    snapshotId: string;
    stackName: string;
    createdAt: string;
    sizeBytes: number;
    nodeId: string;
    impilaVersion: string;
    consistency: "stopped";
    warnings: string[];
    volumes: string[];
}

export type SnapshotTarget = { kind: "local" } | { kind: "peer"; nodeId: string };

export interface SnapshotTargetInfo {
    /** "local" or the paired node id. */
    id: string;
    kind: "local" | "peer";
    label: string;
    online: boolean;
    /** Backup store directory on the target node, when known. */
    location?: string;
}

export type SnapshotScheduleFrequency = "daily" | "weekly";
export type SnapshotRunTrigger = "manual" | "schedule";
export type SnapshotRunStatus = "running" | "success" | "failed";

export interface SnapshotSchedule {
    stackName: string;
    /** "local" or a paired node id. */
    target: string;
    frequency: SnapshotScheduleFrequency;
    /** Local wall-clock time in the schedule timezone, "HH:MM". */
    atTime: string;
    /** 0 = Sunday .. 6 = Saturday for weekly schedules; null for daily schedules. */
    weekday: number | null;
    /** IANA timezone identifier. */
    timezone: string;
    enabled: boolean;
    keepLast: number;
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
    /** ISO UTC instant of the next scheduled run, or null when unknown. */
    nextRunAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface SnapshotScheduleInput {
    target?: string;
    frequency: SnapshotScheduleFrequency;
    atTime: string;
    weekday?: number | null;
    timezone: string;
    enabled?: boolean;
    keepLast?: number;
    keepDaily?: number;
    keepWeekly?: number;
    keepMonthly?: number;
}

export interface SnapshotRun {
    id: number;
    scheduleId: number | null;
    stackName: string;
    trigger: SnapshotRunTrigger;
    /** "local" or a paired node id. */
    target: string;
    snapshotId: string | null;
    status: SnapshotRunStatus;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    sizeBytes: number | null;
    warnings: number;
    error: string | null;
    retentionDeleted: number;
    retentionError: string | null;
}

export interface SnapshotStackStatus {
    lastRun: SnapshotRun | null;
    lastSuccess: SnapshotRun | null;
}

export interface SnapshotJobEvent {
    stackName: string;
    runId: number | null;
    trigger: SnapshotRunTrigger;
    status: SnapshotRunStatus;
    phase: string;
    message?: string;
    snapshotId?: string;
    processedBytes?: number;
    totalBytes?: number;
}

/** Peer-tunnel RPC events served by the node that hosts the backup store. */
export const SNAPSHOT_STORE_EVENTS = {
    info: "snapshotStoreInfo",
    begin: "snapshotStoreBegin",
    writeChunk: "snapshotStoreWriteChunk",
    readChunk: "snapshotStoreReadChunk",
    readManifest: "snapshotStoreReadManifest",
    finalize: "snapshotStoreFinalize",
    abort: "snapshotStoreAbort",
    list: "snapshotStoreList",
    delete: "snapshotStoreDelete",
} as const;

/** Agent-scoped browser RPC events served by the node that owns the stack. */
export const SNAPSHOT_AGENT_EVENTS = {
    targets: "snapshotTargets",
    create: "createStackSnapshot",
    list: "listStackSnapshots",
    restore: "restoreStackSnapshot",
    delete: "deleteStackSnapshot",
    getSnapshotSchedule: "getSnapshotSchedule",
    setSnapshotSchedule: "setSnapshotSchedule",
    deleteSnapshotSchedule: "deleteSnapshotSchedule",
    listSnapshotRuns: "listSnapshotRuns",
    listSnapshotStatus: "listSnapshotStatus",
} as const;

/** Server -> browser agentEvent carrying a SnapshotJobEvent in { ok: true, job }. */
export const SNAPSHOT_JOB_EVENT = "snapshotJob";

/** Peer-only RPC (admin scope) restoring a staged snapshot owned by the caller. */
export const MIGRATION_RESTORE_EVENT = "migrationRestore";

/** Server -> browser agentEvent carrying move progress in { ok: true, progress }. */
export const MOVE_PROGRESS_EVENT = "moveProgress";

export interface MoveProgress {
    stackName: string;
    phase: string;
    message?: string;
}

export function validateSnapshotId(value: unknown): string {
    if (typeof value !== "string" || !SNAPSHOT_ID_RE.test(value)) {
        throw new SnapshotError("Invalid snapshot id");
    }
    return value;
}

export function validateSnapshotStackName(value: unknown): string {
    if (typeof value !== "string" || !SNAPSHOT_STACK_NAME_RE.test(value)) {
        throw new SnapshotError("Invalid stack name");
    }
    return value;
}

export function validateOwnerNodeId(value: unknown): string {
    if (typeof value !== "string" || !SNAPSHOT_NODE_ID_RE.test(value)) {
        throw new SnapshotError("Invalid node id");
    }
    return value;
}

export function validateRestoreStackName(value: unknown): string {
    if (typeof value !== "string" || !SNAPSHOT_RESTORE_NAME_RE.test(value)) {
        throw new SnapshotError("Invalid target stack name");
    }
    return value;
}

function validateRelPathSegments(value: unknown): string {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_REL_PATH_LENGTH) {
        throw new SnapshotError("Invalid snapshot path");
    }
    if (value.includes("\\") || value.includes("\0") || value.startsWith("/")) {
        throw new SnapshotError("Invalid snapshot path");
    }
    const segments = value.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            throw new SnapshotError("Invalid snapshot path");
        }
        for (let i = 0; i < segment.length; i += 1) {
            if (segment.charCodeAt(i) < 0x20) {
                throw new SnapshotError("Invalid snapshot path");
            }
        }
    }
    return value;
}

/** Safe relative path of a snapshot part (never manifest.json). */
export function validateSnapshotPartRelPath(value: unknown): string {
    const rel = validateRelPathSegments(value);
    const segments = rel.split("/");
    if (segments[0] === "stack") {
        return rel;
    }
    if (segments[0] === "volumes" && segments.length === 2) {
        const match = /^(.+)\.tar\.gz$/.exec(segments[1]);
        if (match && SNAPSHOT_VOLUME_KEY_RE.test(match[1])) {
            return rel;
        }
    }
    throw new SnapshotError("Invalid snapshot path");
}

function validateSha256(value: unknown): string {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
        throw new SnapshotError("Invalid snapshot manifest checksum");
    }
    return value;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new SnapshotError("Invalid snapshot manifest: " + label);
    }
    return value as Record<string, unknown>;
}

/** Validate an untrusted manifest object and return a normalized copy. */
export function validateSnapshotManifest(value: unknown): SnapshotManifest {
    const raw = requireObject(value, "manifest");
    if (raw.format !== SNAPSHOT_FORMAT) {
        throw new SnapshotError("Unsupported snapshot format");
    }
    const snapshotId = validateSnapshotId(raw.snapshotId);
    const stackName = validateSnapshotStackName(raw.stackName);
    if (
        typeof raw.createdAt !== "string" ||
        raw.createdAt.length > 40 ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw.createdAt) ||
        !Number.isFinite(Date.parse(raw.createdAt))
    ) {
        throw new SnapshotError("Invalid snapshot manifest: createdAt");
    }
    if (typeof raw.nodeId !== "string" || raw.nodeId.length === 0 || raw.nodeId.length > 128) {
        throw new SnapshotError("Invalid snapshot manifest: nodeId");
    }
    if (typeof raw.impilaVersion !== "string" || raw.impilaVersion.length > 64) {
        throw new SnapshotError("Invalid snapshot manifest: impilaVersion");
    }
    if (raw.consistency !== "stopped") {
        throw new SnapshotError("Unsupported snapshot consistency");
    }
    const composeRaw = requireObject(raw.compose, "compose");
    if (typeof composeRaw.projectName !== "string" || composeRaw.projectName.length === 0 || composeRaw.projectName.length > 128) {
        throw new SnapshotError("Invalid snapshot manifest: projectName");
    }
    if (!Array.isArray(composeRaw.volumes)) {
        throw new SnapshotError("Invalid snapshot manifest: volumes");
    }
    const volumes: SnapshotVolumeInfo[] = [];
    const volumeKeys = new Set<string>();
    for (const item of composeRaw.volumes) {
        const vol = requireObject(item, "volume");
        if (typeof vol.key !== "string" || !SNAPSHOT_VOLUME_KEY_RE.test(vol.key)) {
            throw new SnapshotError("Invalid snapshot manifest: volume key");
        }
        if (typeof vol.name !== "string" || vol.name.length === 0 || vol.name.length > 255) {
            throw new SnapshotError("Invalid snapshot manifest: volume name");
        }
        if (typeof vol.external !== "boolean") {
            throw new SnapshotError("Invalid snapshot manifest: volume external flag");
        }
        if (volumeKeys.has(vol.key)) {
            throw new SnapshotError("Invalid snapshot manifest: duplicate volume key");
        }
        volumeKeys.add(vol.key);
        volumes.push({ key: vol.key, name: vol.name, external: vol.external });
    }
    if (!Array.isArray(raw.parts)) {
        throw new SnapshotError("Invalid snapshot manifest: parts");
    }
    if (raw.parts.length > SNAPSHOT_MAX_PARTS) {
        throw new SnapshotError("Snapshot manifest has too many parts");
    }
    const parts: SnapshotPart[] = [];
    const seenPaths = new Set<string>();
    const seenVolumeKeys = new Set<string>();
    for (const item of raw.parts) {
        const part = requireObject(item, "part");
        const pathValue = validateSnapshotPartRelPath(part.path);
        if (seenPaths.has(pathValue)) {
            throw new SnapshotError("Invalid snapshot manifest: duplicate part path");
        }
        seenPaths.add(pathValue);
        if (typeof part.size !== "number" || !Number.isSafeInteger(part.size) || part.size < 0) {
            throw new SnapshotError("Invalid snapshot manifest: part size");
        }
        const sha256 = validateSha256(part.sha256);
        if (part.kind === "stack-file") {
            if (!pathValue.startsWith("stack/") || part.volumeKey !== undefined) {
                throw new SnapshotError("Invalid snapshot manifest: stack part");
            }
            parts.push({ path: pathValue, kind: "stack-file", size: part.size, sha256 });
        } else if (part.kind === "volume") {
            if (typeof part.volumeKey !== "string" || !SNAPSHOT_VOLUME_KEY_RE.test(part.volumeKey)) {
                throw new SnapshotError("Invalid snapshot manifest: volume part");
            }
            if (pathValue !== "volumes/" + part.volumeKey + ".tar.gz") {
                throw new SnapshotError("Invalid snapshot manifest: volume part path");
            }
            if (!volumeKeys.has(part.volumeKey) || seenVolumeKeys.has(part.volumeKey)) {
                throw new SnapshotError("Invalid snapshot manifest: unknown or duplicate volume part");
            }
            seenVolumeKeys.add(part.volumeKey);
            parts.push({ path: pathValue, kind: "volume", volumeKey: part.volumeKey, size: part.size, sha256 });
        } else {
            throw new SnapshotError("Invalid snapshot manifest: part kind");
        }
    }
    if (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_WARNINGS) {
        throw new SnapshotError("Invalid snapshot manifest: warnings");
    }
    const warnings: string[] = [];
    for (const item of raw.warnings) {
        if (typeof item !== "string" || item.length > MAX_WARNING_LENGTH) {
            throw new SnapshotError("Invalid snapshot manifest: warning");
        }
        warnings.push(item);
    }
    return {
        format: SNAPSHOT_FORMAT,
        snapshotId,
        stackName,
        createdAt: raw.createdAt,
        nodeId: raw.nodeId,
        impilaVersion: raw.impilaVersion,
        consistency: "stopped",
        compose: { projectName: composeRaw.projectName, volumes },
        parts,
        warnings,
    };
}

export function summarizeSnapshotManifest(manifest: SnapshotManifest): SnapshotSummary {
    const sizeBytes = manifest.parts.reduce((sum, part) => sum + part.size, 0);
    return {
        snapshotId: manifest.snapshotId,
        stackName: manifest.stackName,
        createdAt: manifest.createdAt,
        sizeBytes,
        nodeId: manifest.nodeId,
        impilaVersion: manifest.impilaVersion,
        consistency: manifest.consistency,
        warnings: manifest.warnings,
        volumes: manifest.parts.filter((part) => part.kind === "volume" && part.volumeKey).map((part) => part.volumeKey as string),
    };
}

/** Parse the optional `target` request field ("local" or a paired node id). */
export function normalizeSnapshotTarget(value: unknown): SnapshotTarget {
    if (value === undefined || value === null || value === "" || value === "local") {
        return { kind: "local" };
    }
    if (typeof value === "string") {
        const nodeId = value.trim();
        if (nodeId.length === 0 || nodeId.length > 128) {
            throw new SnapshotError("Invalid snapshot target");
        }
        return { kind: "peer", nodeId };
    }
    if (typeof value === "object" && !Array.isArray(value)) {
        const raw = value as Record<string, unknown>;
        if (raw.kind === "local") {
            return { kind: "local" };
        }
        if (raw.kind === "peer" && typeof raw.nodeId === "string" && raw.nodeId.trim().length > 0 && raw.nodeId.trim().length <= 128) {
            return { kind: "peer", nodeId: raw.nodeId.trim() };
        }
    }
    throw new SnapshotError("Invalid snapshot target");
}

export function snapshotTargetId(target: SnapshotTarget): string {
    return target.kind === "local" ? "local" : target.nodeId;
}
