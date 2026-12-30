/**
 * Shared contract for ops automation (phase D): alert delivery, per-stack
 * update/heal policies, resource hygiene and node capacity inventory.
 * Keep this module free of runtime imports so services, WS handlers and tests
 * can all depend on it.
 */

export type OpsPolicyMode = "off" | "notify" | "update";

export interface OpsWebhookConfig {
    enabled: boolean;
    url: string;
    secret: string;
}

export interface OpsAlertThresholds {
    staleBackupHours: number;
    storeMinFreeMb: number;
    diskUsedPercent: number;
    nodeOffline: boolean;
    containers: boolean;
}

export interface OpsAlertConfig {
    webhook: OpsWebhookConfig;
    thresholds: OpsAlertThresholds;
    cooldownMinutes: number;
}

export interface StackOpsPolicy {
    mode: OpsPolicyMode;
    preBackup: boolean;
    rollback: boolean;
    heal: boolean;
}

export interface OpsHygieneConfig {
    enabled: boolean;
    pruneDanglingImages: boolean;
    pruneBuildCache: boolean;
    pruneOrphanVolumes: boolean;
    minFreePercent: number;
    intervalHours: number;
}

export interface OpsUpdateConfig {
    checkIntervalMinutes: number;
    verifyDelaySeconds: number;
    healCooldownMinutes: number;
}

export interface OpsSelfUpdateConfig {
    enabled: boolean;
    autoApply: boolean;
    /** Snapshot every local stack into the local backup store before replacing the Impila container. */
    preBackup: boolean;
    checkIntervalMinutes: number;
}

/**
 * Admission thresholds for opt-in gateway placement. Placement is disabled
 * unless explicitly enabled; a candidate node must satisfy every threshold.
 * Metrics match what the Ops inventory reports:
 * - CPU: load1 divided by the reported CPU count (load per core).
 * - Memory: used percent from total/free memory bytes.
 * - Disk: minimum free percent across the reported inventory disks.
 * - Stacks: compose stacks on the node, counting the incoming stack.
 * - Running stacks: running compose stacks (gateway target hosts), counting the
 *   incoming stack conservatively.
 */
export interface OpsPlacementConfig {
    enabled: boolean;
    maxCpuLoadPerCore: number;
    maxMemoryUsedPercent: number;
    minDiskFreePercent: number;
    maxStacks: number;
    maxRunningStacks: number;
}

export interface OpsConfig {
    alerts: OpsAlertConfig;
    policies: Record<string, StackOpsPolicy>;
    hygiene: OpsHygieneConfig;
    updates: OpsUpdateConfig;
    selfUpdate: OpsSelfUpdateConfig;
    placement: OpsPlacementConfig;
}

export interface OpsWebhookPublic {
    enabled: boolean;
    url: string;
    secretSet: boolean;
}

export interface OpsConfigPublic {
    alerts: {
        webhook: OpsWebhookPublic;
        thresholds: OpsAlertThresholds;
        cooldownMinutes: number;
    };
    policies: Record<string, StackOpsPolicy>;
    hygiene: OpsHygieneConfig;
    updates: OpsUpdateConfig;
    selfUpdate: OpsSelfUpdateConfig;
    placement: OpsPlacementConfig;
}

/** Result written by the detached self-update helper after recreating the container. */
export interface SelfUpdateResult {
    status: "success" | "failed";
    at: string;
    fromImageId: string | null;
    toImageId: string | null;
    fromVersion: string | null;
    toVersion: string | null;
    message: string | null;
}

/** One stack snapshot taken before a self-update replaces the Impila container. */
export interface SelfUpdateSnapshotInfo {
    stackName: string;
    snapshotId: string;
    sizeBytes: number;
}

/** Outcome of the pre-update backup phase of one self-update attempt. */
export interface SelfUpdatePreBackup {
    status: "success" | "failed" | "skipped";
    at: string;
    snapshots: SelfUpdateSnapshotInfo[];
    skippedReason: string | null;
    error: string | null;
    retentionDeleted: number;
    retentionError: string | null;
}

/** Current self-update capability and state reported to the admin UI. */
export interface SelfUpdateStatus {
    supported: boolean;
    reason: string | null;
    containerId: string | null;
    containerName: string | null;
    image: string | null;
    currentImageId: string | null;
    currentVersion: string | null;
    latestImageId: string | null;
    latestVersion: string | null;
    updateAvailable: boolean;
    checking: boolean;
    applying: boolean;
    lastCheckedAt: string | null;
    error: string | null;
    lastResult: SelfUpdateResult | null;
    preUpdateSnapshot: SelfUpdatePreBackup | null;
}

export type OpsAlertStatus = "pending" | "sent" | "failed" | "skipped";

export interface OpsAlertEvent {
    id: number;
    kind: string;
    dedupeKey: string;
    subject: string;
    message: string;
    payload: unknown;
    status: OpsAlertStatus;
    attempts: number;
    error: string | null;
    createdAt: string;
    sentAt: string | null;
}

export interface OpsRun {
    id: number;
    kind: string;
    stackName: string | null;
    status: string;
    detail: string | null;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
}

export interface OpsInventoryDisk {
    path: string;
    totalBytes: number;
    freeBytes: number;
    usedPercent: number;
}

export interface OpsInventoryNode {
    nodeId: string;
    name: string;
    status: "local" | "online" | "offline" | "unreachable";
    hostname: string;
    platform: string;
    cpus: number;
    cpuModel: string;
    load1: number;
    totalMemBytes: number;
    freeMemBytes: number;
    uptimeSeconds: number;
    disk: OpsInventoryDisk[];
    /** Number of stacks known on the node. */
    stacks: number;
    runningStacks: number;
    version: string | null;
}
