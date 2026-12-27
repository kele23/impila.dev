import { agentAck } from "./socket";
import type { BaseRes, SelectOption } from "./types";

/** Browser RPC events served by the node that owns the stack (mirrors server/services/snapshot-types.ts). */
const SNAPSHOT_EVENTS = {
    targets: "snapshotTargets",
    create: "createStackSnapshot",
    list: "listStackSnapshots",
    restore: "restoreStackSnapshot",
    delete: "deleteStackSnapshot",
} as const;

/** Listing targets/snapshots and deleting one are quick reads/writes; keep a two-minute ceiling. */
export const BACKUP_LIST_TIMEOUT_MS = 2 * 60 * 1000;
export const BACKUP_DELETE_TIMEOUT_MS = 2 * 60 * 1000;
/** Creating and restoring stream the stack directory and named volumes, so allow 30 minutes. */
export const BACKUP_CREATE_TIMEOUT_MS = 30 * 60 * 1000;
export const BACKUP_RESTORE_TIMEOUT_MS = 30 * 60 * 1000;

/** A backup store location: the local node or a paired node. */
export interface SnapshotTargetInfo {
    /** "local" or the paired node id. */
    id: string;
    kind: "local" | "peer";
    label: string;
    online: boolean;
}

/** Summary of one snapshot in a backup store. */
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

export type BackupTarget = SnapshotTargetInfo;
export type BackupSnapshot = SnapshotSummary;

export interface BackupTargetsRes extends BaseRes {
    targets?: SnapshotTargetInfo[];
}

export interface CreateStackSnapshotRes extends BaseRes {
    snapshot?: SnapshotSummary;
}

export interface ListStackSnapshotsRes extends BaseRes {
    snapshots?: SnapshotSummary[];
}

export interface RestoreStackSnapshotRes extends BaseRes {
    stackName?: string;
}

export interface DeleteStackSnapshotRes extends BaseRes {}

/** Same character set as SNAPSHOT_RESTORE_NAME_RE in the backend contract. */
export const RESTORE_STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function failure<T extends BaseRes>(key: string): T {
    return { ok: false, msg: key, msgi18n: true } as T;
}

/** Backend errors normally use `msg`; tolerate `message` as well and never reject. */
function normalizeFailure<T extends BaseRes>(raw: T | null | undefined): T {
    if (!raw || typeof raw !== "object") {
        return failure<T>("stacks.backup.errors.failed");
    }
    if (raw.ok === true) {
        return raw;
    }
    const record = raw as T & { message?: unknown };
    const hasMsg = typeof record.msg === "string" && record.msg.trim().length > 0;
    const hasMessage = typeof record.message === "string" && record.message.trim().length > 0;
    if (!hasMsg && !hasMessage) {
        return failure<T>("stacks.backup.errors.failed");
    }
    const msg = hasMsg ? (record.msg as string) : (record.message as string);
    return {
        ...record,
        ok: false,
        msg,
        // `msg` from the backend already carries its own i18n flag; a plain `message` is display text.
        msgi18n: hasMsg ? record.msgi18n : false,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave a multi-minute backup spinning forever. */
export function withBackupTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs = BACKUP_CREATE_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(failure<T>("stacks.backup.errors.timeout"));
        }, timeoutMs);

        request.then(
            (raw) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(normalizeFailure<T>(raw));
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(failure<T>("stacks.backup.errors.generic"));
            },
        );
    });
}

function targetArgs(target?: string): string[] {
    const value = typeof target === "string" ? target.trim() : "";
    return value.length > 0 ? [value] : [];
}

/** Snapshot stores available to this node: the local store plus paired nodes. */
export function listBackupTargets(endpoint: string, stackName: string): Promise<BackupTargetsRes> {
    return withBackupTimeout(agentAck<BackupTargetsRes>(endpoint, SNAPSHOT_EVENTS.targets, stackName), BACKUP_LIST_TIMEOUT_MS).then(
        (res) => {
            if (!res.ok) {
                return res;
            }
            return { ...res, ok: true, targets: Array.isArray(res.targets) ? res.targets : [] };
        },
    );
}

/** Create a snapshot of the stack on the given store target ("local" or a peer node id). */
export function createStackSnapshot(endpoint: string, stackName: string, target?: string): Promise<CreateStackSnapshotRes> {
    return withBackupTimeout(
        agentAck<CreateStackSnapshotRes>(endpoint, SNAPSHOT_EVENTS.create, stackName, ...targetArgs(target)),
        BACKUP_CREATE_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** List snapshots stored for a stack on the given store target. */
export function listStackSnapshots(endpoint: string, stackName: string, target?: string): Promise<ListStackSnapshotsRes> {
    return withBackupTimeout(
        agentAck<ListStackSnapshotsRes>(endpoint, SNAPSHOT_EVENTS.list, stackName, ...targetArgs(target)),
        BACKUP_LIST_TIMEOUT_MS,
    ).then((res) => {
        if (!res.ok) {
            return res;
        }
        return { ...res, ok: true, snapshots: Array.isArray(res.snapshots) ? res.snapshots : [] };
    });
}

/** Restore one snapshot as a new stack; the original stack is never overwritten. */
export function restoreStackSnapshot(
    endpoint: string,
    stackName: string,
    snapshotId: string,
    targetStackName: string,
    target?: string,
    start = false,
): Promise<RestoreStackSnapshotRes> {
    const targetValue = typeof target === "string" && target.trim().length > 0 ? target.trim() : "local";
    return withBackupTimeout(
        agentAck<RestoreStackSnapshotRes>(
            endpoint,
            SNAPSHOT_EVENTS.restore,
            stackName,
            snapshotId,
            targetStackName,
            targetValue,
            start === true,
        ),
        BACKUP_RESTORE_TIMEOUT_MS,
    ).then((res) => {
        if (!res.ok) {
            return res;
        }
        const restored = typeof res.stackName === "string" && res.stackName.length > 0 ? res.stackName : targetStackName;
        return { ...res, ok: true, stackName: restored };
    });
}

/** Delete one snapshot from the given store target; the source stack is untouched. */
export function deleteStackSnapshot(
    endpoint: string,
    stackName: string,
    snapshotId: string,
    target?: string,
): Promise<DeleteStackSnapshotRes> {
    return withBackupTimeout(
        agentAck<DeleteStackSnapshotRes>(endpoint, SNAPSHOT_EVENTS.delete, stackName, snapshotId, ...targetArgs(target)),
        BACKUP_DELETE_TIMEOUT_MS,
    ).then((res) => (res.ok ? { ...res, ok: true } : res));
}

/** Target choices: online stores are selectable, offline peers stay visible but disabled. */
export function backupTargetOptions(targets: SnapshotTargetInfo[], localLabel: string, offlineLabel: string): SelectOption[] {
    return targets.map((target) => {
        const baseLabel = target.kind === "local" ? localLabel : target.label || target.id;
        return {
            value: target.id,
            label: target.online ? baseLabel : `${baseLabel} (${offlineLabel})`,
            disabled: !target.online,
        };
    });
}

/** Preselect the local store when it is online, otherwise the first online peer. */
export function defaultBackupTarget(targets: SnapshotTargetInfo[]): string | null {
    const local = targets.find((target) => target.kind === "local" && target.online);
    if (local) {
        return local.id || "local";
    }
    const online = targets.find((target) => target.online);
    if (online) {
        return online.id;
    }
    const localAny = targets.find((target) => target.kind === "local");
    return localAny ? localAny.id || "local" : null;
}

/** Suggested name for a restored copy: `<stack>-restore`, sanitized to the strict create set. */
export function defaultRestoreStackName(stackName: string): string {
    const base = stackName
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-")
        .replace(/^[^a-z0-9]+/, "")
        .slice(0, 56)
        .replace(/[-_]+$/, "");
    if (!base) {
        return "restore";
    }
    return `${base}-restore`.slice(0, 64);
}

/** Validate a restore destination name against SNAPSHOT_RESTORE_NAME_RE. */
export function isValidRestoreStackName(name: string): boolean {
    return RESTORE_STACK_NAME_RE.test(name);
}
