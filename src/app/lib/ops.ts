import { agentAck, emitTopAck } from "./socket";
import { withStepUpAwareTimeout } from "./step-up-timeout";
import type { BaseRes } from "./types";
import { OPS_AUTO_SLEEP_DEFAULT_IDLE_MINUTES } from "../../../common/ops-auto-sleep";
import { OPS_PLACEMENT_AUTO_DEFAULTS } from "../../../common/ops-placement-auto";

/** Standard ceiling for ops settings, event, run and inventory requests. */
export const OPS_REQUEST_TIMEOUT_MS = 30 * 1000;
/** Update checks and prune runs can take many minutes; allow 30 minutes. */
export const OPS_TASK_TIMEOUT_MS = 30 * 60 * 1000;

/** List limits the server applies to alert events and ops runs (mirrored by the UI selector). */
export const OPS_LIST_DEFAULT_LIMIT = 50;
export const OPS_LIST_MAX_LIMIT = 200;

/** Stack names accepted as policy keys (mirrors server/services/files.ts STACK_NAME_RE). */
export const OPS_STACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type OpsPolicyMode = "off" | "notify" | "update";

export const OPS_POLICY_MODES: OpsPolicyMode[] = ["off", "notify", "update"];

export type OpsEmailSecurity = "starttls" | "tls" | "none";

export const OPS_EMAIL_SECURITY_MODES: OpsEmailSecurity[] = ["starttls", "tls", "none"];

/** Internal webhook shape with the signing secret (mirrors server/services/ops-types.ts). */
export interface OpsWebhookConfig {
    enabled: boolean;
    url: string;
    secret: string;
}

/** Internal Telegram shape with the bot token (mirrors server/services/ops-types.ts). */
export interface OpsTelegramConfig {
    enabled: boolean;
    botToken: string;
    chatId: string;
    messageThreadId: number | null;
}

/** Internal email/SMTP shape with the password (mirrors server/services/ops-types.ts). */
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

export interface OpsLogRotationConfig {
    enabled: boolean;
    maxSize: string;
    maxFiles: number;
}

export interface OpsUpdateConfig {
    checkIntervalMinutes: number;
    verifyDelaySeconds: number;
    healCooldownMinutes: number;
}

export interface OpsSelfUpdateConfig {
    enabled: boolean;
    autoApply: boolean;
    preBackup: boolean;
    checkIntervalMinutes: number;
}

/** Admission thresholds for opt-in gateway placement (mirrors server/services/ops-types.ts). */
export interface OpsPlacementAutoConfig {
    enabled: boolean;
    intervalMinutes: number;
    cooldownMinutes: number;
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

/** Auto-sleep settings; disabled by default and only stop opted-in stacks. */
export interface OpsAutoSleepConfig {
    enabled: boolean;
    idleMinutes: number;
}

export const OPS_AUTO_SLEEP_DEFAULTS: OpsAutoSleepConfig = {
    enabled: false,
    idleMinutes: OPS_AUTO_SLEEP_DEFAULT_IDLE_MINUTES,
};

/** Placement defaults; placement stays disabled until an admin enables it. */
export const OPS_PLACEMENT_DEFAULTS: OpsPlacementConfig = {
    enabled: false,
    maxCpuLoadPerCore: 0.85,
    maxMemoryUsedPercent: 85,
    minDiskFreePercent: 15,
    maxStacks: 50,
    maxRunningStacks: 25,
    auto: { ...OPS_PLACEMENT_AUTO_DEFAULTS },
};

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

/** Webhook input accepted by setOpsConfig: omit `secret` to keep the stored one, "" clears it. */
export interface OpsWebhookInput {
    enabled: boolean;
    url: string;
    secret?: string;
}

/** Telegram input: omit `botToken` to keep the stored one, "" clears it. */
export interface OpsTelegramInput {
    enabled: boolean;
    chatId: string;
    messageThreadId: number | null;
    botToken?: string;
}

/** Email/SMTP input: omit `password` to keep the stored one, "" clears it. */
export interface OpsEmailInput {
    enabled: boolean;
    host: string;
    port: number;
    security: OpsEmailSecurity;
    username: string;
    from: string;
    recipients: string[];
    timeoutSeconds: number;
    tlsVerify: boolean;
    password?: string;
}

/** Full config payload accepted by setOpsConfig (strictly validated server-side). */
export interface OpsConfigInput {
    alerts: {
        webhook: OpsWebhookInput;
        telegram: OpsTelegramInput;
        email: OpsEmailInput;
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

export interface SelfUpdateResult {
    status: "success" | "failed";
    at: string;
    fromImageId: string | null;
    toImageId: string | null;
    fromVersion: string | null;
    toVersion: string | null;
    message: string | null;
}

export interface SelfUpdateSnapshotInfo {
    stackName: string;
    snapshotId: string;
    sizeBytes: number;
}

export interface SelfUpdatePreBackup {
    status: "success" | "failed" | "skipped";
    at: string;
    snapshots: SelfUpdateSnapshotInfo[];
    skippedReason: string | null;
    error: string | null;
    retentionDeleted: number;
    retentionError: string | null;
}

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

export type SelfUpdateAction = "check" | "apply";

export interface SelfUpdateStatusRes extends BaseRes {
    status?: SelfUpdateStatus;
}

export interface RunSelfUpdateRes extends BaseRes {
    action?: SelfUpdateAction;
    status?: SelfUpdateStatus;
}

export type OpsAlertStatus = "pending" | "sent" | "failed" | "skipped";

export type OpsAlertChannel = "webhook" | "telegram" | "email";

/** Per-channel delivery state stored with an alert event. */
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

export interface OpsAlertTestResult {
    channel: OpsAlertChannel;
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

export type OpsInventoryNodeStatus = "local" | "online" | "offline" | "unreachable";

export interface OpsInventoryNode {
    nodeId: string;
    name: string;
    status: OpsInventoryNodeStatus;
    hostname: string;
    platform: string;
    cpus: number;
    cpuModel: string;
    load1: number;
    totalMemBytes: number;
    freeMemBytes: number;
    uptimeSeconds: number;
    disk: OpsInventoryDisk[];
    stacks: number;
    runningStacks: number;
    version: string | null;
}

export interface OpsConfigRes extends BaseRes {
    config?: OpsConfigPublic;
}

export interface OpsAlertEventsRes extends BaseRes {
    events?: OpsAlertEvent[];
}

export interface OpsRunsRes extends BaseRes {
    runs?: OpsRun[];
}

export interface OpsInventoryRes extends BaseRes {
    inventory?: OpsInventoryNode[];
}

export interface TestAlertChannelRes extends BaseRes {
    delivered?: boolean;
    error?: string;
    results?: OpsAlertTestResult[];
}

export type OpsTask = "update-check" | "prune" | "log-rotation" | "placement-auto";

export interface OpsTaskInput {
    task: OpsTask;
}

export interface OpsRunTaskRes extends BaseRes {
    task?: OpsTask;
    run?: OpsRun | null;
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

export interface OpsLogRotationStatus {
    enabled: boolean;
    maxSize: string;
    maxFiles: number;
    checkedAt: string;
    stacks: OpsLogRotationStackStatus[];
}

export interface OpsLogRotationStatusRes extends BaseRes {
    status?: OpsLogRotationStatus;
}

export interface OpsListQuery {
    limit?: number;
    kind?: string;
}

function failure<T extends BaseRes>(key: string): T {
    return { ok: false, msg: key, msgi18n: true } as T;
}

/** Tolerate missing fields and plain `message` errors; never reject or return partial shapes. */
export function normalizeOpsResult<T extends BaseRes>(raw: unknown, fallbackKey = "ops.errors.failed"): T {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return failure<T>(fallbackKey);
    }
    const record = raw as T & { message?: unknown };
    if (record.ok === true) {
        return record;
    }
    const hasMsg = typeof record.msg === "string" && record.msg.trim().length > 0;
    const hasMessage = typeof record.message === "string" && record.message.trim().length > 0;
    if (!hasMsg && !hasMessage) {
        return failure<T>(fallbackKey);
    }
    const msg = hasMsg ? (record.msg as string) : (record.message as string);
    return {
        ...record,
        ok: false,
        msg,
        // `msg` from the backend already carries its own i18n flag; a plain `message` is display text.
        msgi18n: hasMsg ? record.msgi18n : false,
    };
}

/** The socket drops pending acks on disconnect; time out locally instead of spinning forever. */
export function withOpsTimeout<T extends BaseRes>(
    request: Promise<T>,
    timeoutMs = OPS_REQUEST_TIMEOUT_MS,
    fallbackKey = "ops.errors.failed",
): Promise<T> {
    return withStepUpAwareTimeout(request, {
        timeoutMs,
        onTimeout: () => failure<T>("ops.errors.timeout"),
        onError: () => failure<T>("ops.errors.generic"),
        onResult: (raw) => normalizeOpsResult<T>(raw, fallbackKey),
    });
}

/** Convert a public config back into a setOpsConfig payload without the write-only secret. */
export function opsConfigToInput(config: OpsConfigPublic): OpsConfigInput {
    return {
        alerts: {
            webhook: {
                enabled: config.alerts.webhook.enabled,
                url: config.alerts.webhook.url,
            },
            telegram: {
                enabled: config.alerts.telegram.enabled,
                chatId: config.alerts.telegram.chatId,
                messageThreadId: config.alerts.telegram.messageThreadId,
            },
            email: {
                enabled: config.alerts.email.enabled,
                host: config.alerts.email.host,
                port: config.alerts.email.port,
                security: config.alerts.email.security,
                username: config.alerts.email.username,
                from: config.alerts.email.from,
                recipients: [...config.alerts.email.recipients],
                timeoutSeconds: config.alerts.email.timeoutSeconds,
                tlsVerify: config.alerts.email.tlsVerify,
            },
            thresholds: { ...config.alerts.thresholds },
            cooldownMinutes: config.alerts.cooldownMinutes,
        },
        policies: Object.fromEntries(Object.entries(config.policies).map(([stackName, policy]) => [stackName, { ...policy }] as const)),
        hygiene: { ...config.hygiene },
        logRotation: { ...config.logRotation },
        updates: { ...config.updates },
        selfUpdate: { ...config.selfUpdate },
        placement: { ...config.placement, auto: { ...config.placement.auto } },
        autoSleep: { ...config.autoSleep },
    };
}

/** Safe defaults for a newly added per-stack policy (notify only, keep rollback safeguards). */
export function defaultStackOpsPolicy(): StackOpsPolicy {
    return {
        mode: "notify",
        preBackup: true,
        rollback: true,
        heal: false,
        autoSleep: false,
    };
}

function listPayload(query: OpsListQuery): Record<string, unknown> {
    const payload: Record<string, unknown> = {};
    if (typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit >= 1) {
        payload.limit = Math.min(OPS_LIST_MAX_LIMIT, Math.trunc(query.limit));
    }
    if (typeof query.kind === "string" && query.kind.trim().length > 0) {
        payload.kind = query.kind.trim();
    }
    return payload;
}

/**
 * Route node-local Ops events. The local node stays on the top-level channel;
 * paired nodes are addressed by node id over the agent channel.
 */
function opsAck<T extends BaseRes>(endpoint: string, event: string, ...args: unknown[]): Promise<T> {
    return endpoint ? agentAck<T>(endpoint, event, ...args) : emitTopAck<T>(event, ...args);
}

async function configRequest(event: string, endpoint: string, ...args: unknown[]): Promise<OpsConfigRes> {
    const res = await withOpsTimeout(opsAck<OpsConfigRes>(endpoint, event, ...args));
    if (!res.ok) {
        return res;
    }
    if (!res.config || typeof res.config !== "object" || Array.isArray(res.config)) {
        return failure<OpsConfigRes>("ops.errors.failed");
    }
    return res;
}

export function getOpsConfig(endpoint = ""): Promise<OpsConfigRes> {
    return configRequest("getOpsConfig", endpoint);
}

export function setOpsConfig(config: OpsConfigInput, endpoint = ""): Promise<OpsConfigRes> {
    return configRequest("setOpsConfig", endpoint, config);
}

export async function listAlertEvents(query: OpsListQuery = {}, endpoint = ""): Promise<OpsAlertEventsRes> {
    const res = await withOpsTimeout(opsAck<OpsAlertEventsRes>(endpoint, "listAlertEvents", listPayload(query)));
    if (!res.ok) {
        return res;
    }
    return { ...res, events: Array.isArray(res.events) ? res.events : [] };
}

export async function listOpsRuns(query: OpsListQuery = {}, endpoint = ""): Promise<OpsRunsRes> {
    const res = await withOpsTimeout(opsAck<OpsRunsRes>(endpoint, "listOpsRuns", listPayload(query)));
    if (!res.ok) {
        return res;
    }
    return { ...res, runs: Array.isArray(res.runs) ? res.runs : [] };
}

export async function testAlertChannel(endpoint = "", channel?: OpsAlertChannel): Promise<TestAlertChannelRes> {
    const res = channel
        ? await withOpsTimeout(opsAck<TestAlertChannelRes>(endpoint, "testAlertChannel", { channel }))
        : await withOpsTimeout(opsAck<TestAlertChannelRes>(endpoint, "testAlertChannel"));
    if (!res.ok) {
        return res;
    }
    const out: TestAlertChannelRes = { ...res, delivered: res.delivered === true };
    if (Array.isArray(res.results)) {
        out.results = res.results.filter((entry): entry is OpsAlertTestResult => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                return false;
            }
            const record = entry as unknown as Record<string, unknown>;
            return (
                (record.channel === "webhook" || record.channel === "telegram" || record.channel === "email") &&
                typeof record.ok === "boolean"
            );
        });
    }
    if (typeof res.error === "string" && res.error.length > 0) {
        out.error = res.error;
    } else {
        delete out.error;
    }
    return out;
}

export async function runOpsTask(input: OpsTaskInput, endpoint = ""): Promise<OpsRunTaskRes> {
    const res = await withOpsTimeout(opsAck<OpsRunTaskRes>(endpoint, "runOpsTask", { task: input.task }), OPS_TASK_TIMEOUT_MS);
    if (!res.ok) {
        return res;
    }
    const task: OpsTask =
        res.task === "prune" || res.task === "update-check" || res.task === "log-rotation" || res.task === "placement-auto"
            ? res.task
            : input.task;
    return { ...res, task, run: res.run ?? null };
}

export async function getOpsLogRotationStatus(endpoint = ""): Promise<OpsLogRotationStatusRes> {
    const res = await withOpsTimeout(opsAck<OpsLogRotationStatusRes>(endpoint, "getOpsLogRotationStatus"), OPS_TASK_TIMEOUT_MS);
    if (!res.ok) {
        return res;
    }
    const status = normalizeOpsLogRotationStatus(res.status);
    if (!status) {
        return failure<OpsLogRotationStatusRes>("ops.errors.logRotationStatus");
    }
    return { ...res, status };
}

export async function getSelfUpdateStatus(endpoint = ""): Promise<SelfUpdateStatusRes> {
    return withOpsTimeout(opsAck<SelfUpdateStatusRes>(endpoint, "getSelfUpdateStatus"));
}

export async function runSelfUpdate(action: SelfUpdateAction, endpoint = ""): Promise<RunSelfUpdateRes> {
    const res = await withOpsTimeout(opsAck<RunSelfUpdateRes>(endpoint, "runSelfUpdate", { action }), OPS_TASK_TIMEOUT_MS);
    if (!res.ok) {
        return res;
    }
    const resolvedAction: SelfUpdateAction = res.action === "check" || res.action === "apply" ? res.action : action;
    return { ...res, action: resolvedAction };
}

const NODE_STATUSES: ReadonlySet<string> = new Set(["local", "online", "offline", "unreachable"]);

function finiteNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function textOr(value: unknown, fallback = ""): string {
    return typeof value === "string" ? value : fallback;
}

function normalizeDisk(raw: unknown): OpsInventoryDisk | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const path = textOr(record.path);
    if (!path) {
        return null;
    }
    const totalBytes = Math.max(0, finiteNumber(record.totalBytes));
    const freeBytes = Math.max(0, finiteNumber(record.freeBytes));
    const provided = finiteNumber(record.usedPercent);
    const computed = totalBytes > 0 ? ((totalBytes - freeBytes) / totalBytes) * 100 : 0;
    const usedPercent = Math.min(100, Math.max(0, typeof record.usedPercent === "number" ? provided : computed));
    return { path, totalBytes, freeBytes, usedPercent };
}

/** Fill defaults for a single inventory node; returns null when the entry has no usable node id. */
export function normalizeInventoryNode(raw: unknown): OpsInventoryNode | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const nodeId = textOr(record.nodeId).trim();
    if (!nodeId) {
        return null;
    }
    const statusText = textOr(record.status);
    const status: OpsInventoryNodeStatus = NODE_STATUSES.has(statusText) ? (statusText as OpsInventoryNodeStatus) : "offline";
    const disk = Array.isArray(record.disk)
        ? record.disk.map(normalizeDisk).filter((entry): entry is OpsInventoryDisk => entry !== null)
        : [];
    const version = typeof record.version === "string" && record.version.length > 0 ? record.version : null;
    return {
        nodeId,
        name: textOr(record.name).trim() || nodeId,
        status,
        hostname: textOr(record.hostname),
        platform: textOr(record.platform),
        cpus: Math.max(0, Math.trunc(finiteNumber(record.cpus))),
        cpuModel: textOr(record.cpuModel),
        load1: finiteNumber(record.load1),
        totalMemBytes: Math.max(0, finiteNumber(record.totalMemBytes)),
        freeMemBytes: Math.max(0, finiteNumber(record.freeMemBytes)),
        uptimeSeconds: Math.max(0, finiteNumber(record.uptimeSeconds)),
        disk,
        stacks: Math.max(0, Math.trunc(finiteNumber(record.stacks))),
        runningStacks: Math.max(0, Math.trunc(finiteNumber(record.runningStacks))),
        version,
    };
}

export function normalizeInventory(raw: unknown): OpsInventoryNode[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const nodes: OpsInventoryNode[] = [];
    for (const entry of raw) {
        const node = normalizeInventoryNode(entry);
        if (node) {
            nodes.push(node);
        }
    }
    return nodes;
}

const LOG_ROTATION_STATES: ReadonlySet<string> = new Set(["compliant", "pending", "unsupported", "skipped", "error"]);

function normalizeLogRotationContainer(raw: unknown): OpsLogRotationContainerStatus | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    return {
        name: textOr(record.name),
        service: typeof record.service === "string" && record.service.length > 0 ? record.service : null,
        driver: textOr(record.driver),
        maxSize: typeof record.maxSize === "string" ? record.maxSize : null,
        maxFiles: typeof record.maxFiles === "string" ? record.maxFiles : null,
        running: record.running === true,
        supported: record.supported === true,
        compliant: record.compliant === true,
    };
}

function normalizeLogRotationStack(raw: unknown): OpsLogRotationStackStatus | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const stackName = textOr(record.stackName).trim();
    if (!stackName) {
        return null;
    }
    const stateText = textOr(record.status);
    const status: OpsLogRotationStackState = LOG_ROTATION_STATES.has(stateText) ? (stateText as OpsLogRotationStackState) : "error";
    const overriddenServices = Array.isArray(record.overriddenServices)
        ? record.overriddenServices.filter((entry): entry is string => typeof entry === "string")
        : [];
    const unsupportedServices = Array.isArray(record.unsupportedServices)
        ? record.unsupportedServices
              .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
              .map((entry) => ({ service: textOr(entry.service), driver: textOr(entry.driver) }))
              .filter((entry) => entry.service.length > 0)
        : [];
    const containers = Array.isArray(record.containers)
        ? record.containers.map(normalizeLogRotationContainer).filter((entry): entry is OpsLogRotationContainerStatus => entry !== null)
        : [];
    return {
        stackName,
        status,
        running: record.running === true,
        services: Math.max(0, Math.trunc(finiteNumber(record.services))),
        overriddenServices,
        unsupportedServices,
        containers,
        message: typeof record.message === "string" && record.message.length > 0 ? record.message : null,
    };
}

/** Tolerate missing fields and malformed stack entries from older nodes. */
export function normalizeOpsLogRotationStatus(raw: unknown): OpsLogRotationStatus | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.enabled !== "boolean") {
        return null;
    }
    const stacks = Array.isArray(record.stacks)
        ? record.stacks.map(normalizeLogRotationStack).filter((entry): entry is OpsLogRotationStackStatus => entry !== null)
        : [];
    return {
        enabled: record.enabled,
        maxSize: textOr(record.maxSize, "10m") || "10m",
        maxFiles: Math.max(1, Math.trunc(finiteNumber(record.maxFiles)) || 3),
        checkedAt: textOr(record.checkedAt),
        stacks,
    };
}

export async function getOpsInventory(): Promise<OpsInventoryRes> {
    const res = await withOpsTimeout(emitTopAck<OpsInventoryRes>("getOpsInventory"));
    if (!res.ok) {
        return res;
    }
    return { ...res, inventory: normalizeInventory(res.inventory) };
}
