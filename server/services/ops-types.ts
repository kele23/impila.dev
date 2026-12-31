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

export type OpsEmailSecurity = "starttls" | "tls" | "none";

export interface OpsTelegramConfig {
    enabled: boolean;
    botToken: string;
    chatId: string;
    /** Optional Telegram message thread/topic id; null posts to the main chat. */
    messageThreadId: number | null;
}

export interface OpsEmailConfig {
    enabled: boolean;
    host: string;
    port: number;
    security: OpsEmailSecurity;
    username: string;
    password: string;
    from: string;
    recipients: string[];
    timeoutSeconds: number;
    /** Verify the SMTP TLS certificate (default true; false is an explicit opt-out). */
    tlsVerify: boolean;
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
    telegram: OpsTelegramConfig;
    email: OpsEmailConfig;
    thresholds: OpsAlertThresholds;
    cooldownMinutes: number;
}

export interface StackOpsPolicy {
    mode: OpsPolicyMode;
    preBackup: boolean;
    rollback: boolean;
    heal: boolean;
    /** Opt this stack into Ops auto-sleep when the global auto-sleep gate is enabled. */
    autoSleep: boolean;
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

export interface OpsLogRotationConfig {
    enabled: boolean;
    /** Docker log option max-size, for example "10m". */
    maxSize: string;
    /** Docker log option max-file, a positive integer. */
    maxFiles: number;
}

export interface OpsSelfUpdateConfig {
    enabled: boolean;
    autoApply: boolean;
    /** Snapshot every local stack into the local backup store before replacing the Impila container. */
    preBackup: boolean;
    checkIntervalMinutes: number;
}

export interface OpsAutoSleepConfig {
    /** Global gate; off by default. Per-stack policies also need autoSleep enabled. */
    enabled: boolean;
    /** Continuous idle time before an opted-in stack is stopped. */
    idleMinutes: number;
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
/**
 * Automatic placement/rebalancing policy. Disabled by default; it only acts
 * while placement.enabled is also true. When the local node exceeds the
 * placement thresholds, eligible opted-in local stacks may be moved to a
 * better-ranked eligible peer at most maxMovesPerRun times per pass, with a
 * per-stack cooldown.
 */
export interface OpsPlacementAutoConfig {
    enabled: boolean;
    /** How often the scheduler evaluates automatic placement. */
    intervalMinutes: number;
    /** Minimum time between automatic moves of the same stack. */
    cooldownMinutes: number;
    /** Maximum placement executions in one automatic pass. */
    maxMovesPerRun: number;
}

export interface OpsPlacementConfig {
    enabled: boolean;
    maxCpuLoadPerCore: number;
    maxMemoryUsedPercent: number;
    minDiskFreePercent: number;
    maxStacks: number;
    maxRunningStacks: number;
    auto: OpsPlacementAutoConfig;
}

export interface OpsConfig {
    alerts: OpsAlertConfig;
    policies: Record<string, StackOpsPolicy>;
    hygiene: OpsHygieneConfig;
    logRotation: OpsLogRotationConfig;
    updates: OpsUpdateConfig;
    selfUpdate: OpsSelfUpdateConfig;
    placement: OpsPlacementConfig;
    autoSleep: OpsAutoSleepConfig;
}

export interface OpsWebhookPublic {
    enabled: boolean;
    url: string;
    secretSet: boolean;
}

export interface OpsTelegramPublic {
    enabled: boolean;
    chatId: string;
    messageThreadId: number | null;
    botTokenSet: boolean;
}

export interface OpsEmailPublic {
    enabled: boolean;
    host: string;
    port: number;
    security: OpsEmailSecurity;
    username: string;
    from: string;
    recipients: string[];
    timeoutSeconds: number;
    tlsVerify: boolean;
    passwordSet: boolean;
}

export interface OpsConfigPublic {
    alerts: {
        webhook: OpsWebhookPublic;
        telegram: OpsTelegramPublic;
        email: OpsEmailPublic;
        thresholds: OpsAlertThresholds;
        cooldownMinutes: number;
    };
    policies: Record<string, StackOpsPolicy>;
    hygiene: OpsHygieneConfig;
    logRotation: OpsLogRotationConfig;
    updates: OpsUpdateConfig;
    selfUpdate: OpsSelfUpdateConfig;
    placement: OpsPlacementConfig;
    autoSleep: OpsAutoSleepConfig;
}

export type OpsLogRotationStackState = "compliant" | "pending" | "unsupported" | "skipped" | "error";

export interface OpsLogRotationContainerStatus {
    name: string;
    service: string | null;
    driver: string;
    maxSize: string | null;
    maxFiles: string | null;
    running: boolean;
    supported: boolean;
    compliant: boolean;
}

export interface OpsLogRotationStackStatus {
    stackName: string;
    status: OpsLogRotationStackState;
    running: boolean;
    services: number;
    overriddenServices: string[];
    unsupportedServices: Array<{ service: string; driver: string }>;
    containers: OpsLogRotationContainerStatus[];
    message: string | null;
}

/** Compliance report for container log rotation across local managed stacks. */
export interface OpsLogRotationStatus {
    enabled: boolean;
    maxSize: string;
    maxFiles: number;
    checkedAt: string;
    stacks: OpsLogRotationStackStatus[];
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

export type OpsAlertChannel = "webhook" | "telegram" | "email";

/** Per-channel delivery state recorded with an alert event. */
export interface OpsAlertDelivery {
    channel: OpsAlertChannel;
    status: OpsAlertStatus;
    attempts: number;
    error: string | null;
    sentAt: string | null;
}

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
    deliveries: OpsAlertDelivery[];
}

/** Result of a test delivery for one channel. */
export interface OpsAlertTestResult {
    channel: OpsAlertChannel;
    ok: boolean;
    error?: string;
}

/** Result of sending one notification over one channel. */
export interface OpsAlertSendResult {
    ok: boolean;
    error?: string;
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
