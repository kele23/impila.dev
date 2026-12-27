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

export interface OpsConfig {
    alerts: OpsAlertConfig;
    policies: Record<string, StackOpsPolicy>;
    hygiene: OpsHygieneConfig;
    updates: OpsUpdateConfig;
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
