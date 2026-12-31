import { createHmac } from "node:crypto";
import { promises as fsAsync } from "node:fs";
import { OPS_ALERT_MAX_ERROR_LENGTH } from "../../common/ops-alerts";
import { RUNNING } from "../../common/util-common";
import { log } from "../log";
import type { AlertEventRow, SnapshotRunRow, SnapshotScheduleRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { sendEmailAlert } from "./alert-smtp";
import { redactKnownSecret, sendTelegramAlert, type AlertMessageContent } from "./alert-telegram";
import { getOpsConfig } from "./ops-config";
import { parseOpsKind, parseOpsLimit } from "./ops-runs";
import type {
    OpsAlertChannel,
    OpsAlertDelivery,
    OpsAlertEvent,
    OpsAlertSendResult,
    OpsAlertStatus,
    OpsAlertTestResult,
    OpsConfig,
} from "./ops-types";
import type { SnapshotRun } from "./snapshot-types";

const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_BATCH_LIMIT = 100;
const DOWN_CONTAINER_STATES = new Set(["unhealthy", "exited", "dead"]);
const NO_WEBHOOK_ERROR = "No alert webhook configured";
const NO_CHANNEL_ERROR = "No alert channel configured";
const INVALID_WEBHOOK_URL_ERROR = "Webhook URL must be a valid http or https URL";
const MIN_REPEAT_WINDOW_MINUTES = 60;
const MIN_REPEAT_WINDOW_MS = MIN_REPEAT_WINDOW_MINUTES * 60_000;
const MAX_ALERT_TEXT_LENGTH = 500;
const CHANNEL_ORDER: readonly OpsAlertChannel[] = ["webhook", "telegram", "email"];

/** Optional injected senders (tests use fakes; production uses real senders). */
export interface OpsAlertSenderOverrides {
    webhook?: (input: { url: string; body: string; event: string; secret: string }) => Promise<OpsAlertSendResult>;
    telegram?: (config: OpsConfig["alerts"]["telegram"], content: AlertMessageContent) => Promise<OpsAlertSendResult>;
    email?: (config: OpsConfig["alerts"]["email"], content: AlertMessageContent) => Promise<OpsAlertSendResult>;
}

function senderOverrides(runtime: Runtime): OpsAlertSenderOverrides {
    const value = (runtime as unknown as { alertSenders?: OpsAlertSenderOverrides }).alertSenders;
    return value && typeof value === "object" ? value : {};
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateAlertText(value: string, max = MAX_ALERT_TEXT_LENGTH): string {
    if (value.length <= max) {
        return value;
    }
    if (max <= 3) {
        return value.slice(0, max);
    }
    return value.slice(0, max - 3) + "...";
}

/** Bound strings and nesting in alert payloads so webhooks and rows stay small. */
function sanitizeAlertValue(value: unknown, depth = 0): unknown {
    if (typeof value === "string") {
        return truncateAlertText(value);
    }
    if (Array.isArray(value)) {
        return depth >= 5 ? [] : value.map((entry) => sanitizeAlertValue(entry, depth + 1));
    }
    if (typeof value === "object" && value !== null) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
            return value;
        }
        if (depth >= 5) {
            return null;
        }
        const result: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            result[key] = sanitizeAlertValue(entry, depth + 1);
        }
        return result;
    }
    return value;
}

function validateWebhookDestination(url: string): string | null {
    const trimmed = url.trim();
    if (!trimmed) {
        return NO_WEBHOOK_ERROR;
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return INVALID_WEBHOOK_URL_ERROR;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "Webhook URL must use http or https";
    }
    if (parsed.hostname.trim().length === 0) {
        return "Webhook URL must include a hostname";
    }
    return null;
}

function parseEventPayload(raw: string | null): unknown {
    if (raw === null) {
        return null;
    }
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        return raw;
    }
}

function toOpsAlertEvent(row: AlertEventRow): OpsAlertEvent {
    const status: OpsAlertStatus = row.status === "sent" || row.status === "failed" || row.status === "skipped" ? row.status : "pending";
    return {
        id: row.id,
        kind: row.kind,
        dedupeKey: row.dedupe_key,
        subject: row.subject,
        message: row.message,
        payload: parseEventPayload(row.payload),
        status,
        attempts: row.attempts,
        error: row.error,
        createdAt: row.created_at,
        sentAt: row.sent_at,
        deliveries: readEventDeliveries(row),
    };
}

function normalizeAlertStatus(status: string): OpsAlertStatus {
    return status === "sent" || status === "failed" || status === "skipped" ? status : "pending";
}

/** Parse the stored per-channel deliveries JSON; null means a legacy row. */
function parseStoredDeliveries(row: AlertEventRow): OpsAlertDelivery[] | null {
    if (row.deliveries === null || row.deliveries === undefined) {
        return null;
    }
    try {
        const parsed = JSON.parse(row.deliveries) as unknown;
        if (!Array.isArray(parsed)) {
            return null;
        }
        const result: OpsAlertDelivery[] = [];
        for (const entry of parsed) {
            if (!isPlainObject(entry)) {
                continue;
            }
            const channel = entry.channel;
            if (channel !== "webhook" && channel !== "telegram" && channel !== "email") {
                continue;
            }
            const status = normalizeAlertStatus(typeof entry.status === "string" ? entry.status : "pending");
            const attempts =
                typeof entry.attempts === "number" && Number.isFinite(entry.attempts) && entry.attempts >= 0
                    ? Math.trunc(entry.attempts)
                    : 0;
            result.push({
                channel,
                status,
                attempts,
                error: typeof entry.error === "string" ? entry.error : null,
                sentAt: typeof entry.sentAt === "string" ? entry.sentAt : null,
            });
        }
        return result;
    } catch {
        return null;
    }
}

/** Delivered state for rows written before per-channel tracking existed. */
function legacyDeliveries(row: AlertEventRow): OpsAlertDelivery[] {
    return [
        {
            channel: "webhook",
            status: normalizeAlertStatus(row.status),
            attempts: row.attempts,
            error: row.error,
            sentAt: row.sent_at,
        },
    ];
}

function readEventDeliveries(row: AlertEventRow): OpsAlertDelivery[] {
    const stored = parseStoredDeliveries(row);
    return stored !== null ? stored : legacyDeliveries(row);
}

function enabledChannels(config: OpsConfig): OpsAlertChannel[] {
    const result: OpsAlertChannel[] = [];
    for (const channel of CHANNEL_ORDER) {
        if (isChannelEnabled(config, channel)) {
            result.push(channel);
        }
    }
    return result;
}

function isChannelEnabled(config: OpsConfig, channel: OpsAlertChannel): boolean {
    if (channel === "webhook") {
        return config.alerts.webhook.enabled;
    }
    if (channel === "telegram") {
        return config.alerts.telegram.enabled;
    }
    return config.alerts.email.enabled;
}

function alertContent(row: AlertEventRow, timestamp: string): AlertMessageContent {
    return { kind: row.kind, subject: row.subject, message: row.message, timestamp };
}

function redactDeliveryError(error: string, config: OpsConfig): string {
    let value = error;
    value = redactKnownSecret(value, config.alerts.webhook.secret);
    value = redactKnownSecret(value, config.alerts.telegram.botToken);
    value = redactKnownSecret(value, config.alerts.email.password);
    return truncateAlertText(value, OPS_ALERT_MAX_ERROR_LENGTH);
}

interface WebhookEventInput {
    event: string;
    subject: string;
    message: string;
    payload: unknown;
}

function webhookBody(runtime: Runtime, input: WebhookEventInput, timestamp: string): string {
    let node: { nodeId: string; name: string } = { nodeId: "", name: "" };
    try {
        const info = runtime.nodeIdentity.getLocalInfo();
        node = { nodeId: info.nodeId, name: info.name };
    } catch {
        // Identity may be unavailable in partial runtimes; keep the field shaped.
    }
    const body: Record<string, unknown> = {
        event: input.event,
        subject: truncateAlertText(input.subject),
        message: truncateAlertText(input.message),
    };
    const payload = input.payload === undefined ? null : sanitizeAlertValue(input.payload);
    if (isPlainObject(payload) && typeof payload.stackName === "string") {
        body.stack = payload.stackName;
    }
    body.node = node;
    body.timestamp = timestamp;
    body.data = payload;
    return JSON.stringify(body);
}

function webhookHeaders(runtime: Runtime, event: string, body: string, secret: string): Record<string, string> {
    const version = typeof runtime.packageVersion === "string" && runtime.packageVersion ? runtime.packageVersion : "";
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": version ? "Impila/" + version : "Impila",
        "X-Impila-Event": event,
    };
    if (secret.length > 0) {
        const signature = createHmac("sha256", secret).update(body).digest("hex");
        headers["X-Impila-Signature"] = "sha256=" + signature;
    }
    return headers;
}

async function postWebhook(
    runtime: Runtime,
    url: string,
    body: string,
    event: string,
    secret: string,
): Promise<{ ok: boolean; error?: string }> {
    const validationError = validateWebhookDestination(url);
    if (validationError) {
        return { ok: false, error: validationError };
    }
    // Webhooks are configured by the local admin for self-hosted deployments,
    // so private, loopback and LAN destinations are intentionally allowed. Do
    // not follow redirects: refusing them stops a redirecting endpoint from
    // pivoting the signed POST to another internal target.
    try {
        const response = await fetch(url.trim(), {
            method: "POST",
            headers: webhookHeaders(runtime, event, body, secret),
            body,
            redirect: "error",
            signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (!response.ok) {
            return { ok: false, error: "Webhook returned HTTP " + response.status };
        }
        return { ok: true };
    } catch (error) {
        return { ok: false, error: messageOf(error) };
    }
}

async function deliverOneChannel(
    runtime: Runtime,
    channel: OpsAlertChannel,
    config: OpsConfig,
    row: AlertEventRow,
    timestamp: string,
): Promise<{ status: OpsAlertStatus; error: string | null; sentAt: string | null }> {
    const overrides = senderOverrides(runtime);
    const content = alertContent(row, timestamp);
    let result: OpsAlertSendResult;
    try {
        if (channel === "webhook") {
            const url = config.alerts.webhook.url.trim();
            const payload = parseEventPayload(row.payload);
            const body = webhookBody(runtime, { event: row.kind, subject: row.subject, message: row.message, payload }, timestamp);
            result = overrides.webhook
                ? await overrides.webhook({ url, body, event: row.kind, secret: config.alerts.webhook.secret })
                : await postWebhook(runtime, url, body, row.kind, config.alerts.webhook.secret);
        } else if (channel === "telegram") {
            result = overrides.telegram
                ? await overrides.telegram(config.alerts.telegram, content)
                : await sendTelegramAlert(config.alerts.telegram, content);
        } else {
            result = overrides.email
                ? await overrides.email(config.alerts.email, content)
                : await sendEmailAlert(config.alerts.email, content);
        }
    } catch (error) {
        result = { ok: false, error: messageOf(error) };
    }
    if (result.ok) {
        return { status: "sent", error: null, sentAt: timestamp };
    }
    return {
        status: "failed",
        error: redactDeliveryError(result.error ?? "Alert delivery failed", config),
        sentAt: null,
    };
}

function aggregateDeliveries(deliveries: OpsAlertDelivery[]): {
    status: OpsAlertStatus;
    attempts: number;
    error: string | null;
    sentAt: string | null;
} {
    if (deliveries.length === 0) {
        return { status: "skipped", attempts: 0, error: NO_CHANNEL_ERROR, sentAt: null };
    }
    const failed = deliveries.filter((entry) => entry.status === "failed");
    const pending = deliveries.filter((entry) => entry.status === "pending");
    const sent = deliveries.filter((entry) => entry.status === "sent");
    let status: OpsAlertStatus;
    if (failed.length > 0) {
        status = "failed";
    } else if (pending.length > 0) {
        status = "pending";
    } else if (sent.length > 0) {
        status = "sent";
    } else {
        status = "skipped";
    }
    const retryable = deliveries.filter((entry) => entry.status === "failed" || entry.status === "pending");
    const attempts =
        retryable.length > 0
            ? Math.min(...retryable.map((entry) => entry.attempts))
            : Math.max(...deliveries.map((entry) => entry.attempts), 0);
    let error: string | null = null;
    if (failed.length > 0) {
        const errors = [...new Set(failed.map((entry) => entry.error).filter((entry): entry is string => Boolean(entry)))];
        error = errors.length > 0 ? truncateAlertText(errors.join("; ")) : "Alert delivery failed";
    } else if (status === "skipped") {
        const errors = [...new Set(deliveries.map((entry) => entry.error).filter((entry): entry is string => Boolean(entry)))];
        error = errors[0] ?? NO_CHANNEL_ERROR;
    }
    let sentAt: string | null = null;
    if (status === "sent") {
        for (const entry of sent) {
            if (entry.sentAt && (sentAt === null || entry.sentAt > sentAt)) {
                sentAt = entry.sentAt;
            }
        }
    }
    return { status, attempts, error, sentAt };
}

function rowWithDeliveries(
    row: AlertEventRow,
    patch: { status: string; attempts: number; error: string | null; sentAt: string | null; deliveries: OpsAlertDelivery[] },
): AlertEventRow {
    return {
        ...row,
        status: patch.status,
        attempts: patch.attempts,
        error: patch.error,
        sent_at: patch.sentAt,
        deliveries: JSON.stringify(patch.deliveries),
    };
}

async function attemptDelivery(runtime: Runtime, row: AlertEventRow, config: OpsConfig, now: Date): Promise<AlertEventRow> {
    const timestamp = now.toISOString();
    const stored = parseStoredDeliveries(row);
    let deliveries: OpsAlertDelivery[];
    if (stored === null) {
        const channels = enabledChannels(config);
        if (channels.length === 0) {
            const patch = { status: "skipped", attempts: row.attempts, error: NO_CHANNEL_ERROR, sentAt: null, deliveries: [] };
            const updated = runtime.alertEvents.update(row.id, patch);
            return updated ?? rowWithDeliveries(row, patch);
        }
        // Legacy rows only tracked one webhook attempt counter; start each
        // enabled channel from that counter so retry caps stay compatible.
        deliveries = channels.map((channel) => ({
            channel,
            status: "pending" as const,
            attempts: row.attempts,
            error: null,
            sentAt: null,
        }));
    } else {
        deliveries = stored.map((entry) => ({ ...entry }));
    }
    for (const delivery of deliveries) {
        if (delivery.status !== "failed" && delivery.status !== "pending") {
            continue;
        }
        if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) {
            continue;
        }
        if (!isChannelEnabled(config, delivery.channel)) {
            delivery.status = "skipped";
            delivery.error = "Alert channel is disabled";
            delivery.sentAt = null;
            continue;
        }
        delivery.attempts += 1;
        const result = await deliverOneChannel(runtime, delivery.channel, config, row, timestamp);
        delivery.status = result.status;
        delivery.error = result.error;
        delivery.sentAt = result.sentAt;
    }
    const aggregate = aggregateDeliveries(deliveries);
    const patch = {
        status: aggregate.status,
        attempts: aggregate.attempts,
        error: aggregate.error,
        sentAt: aggregate.sentAt,
        deliveries,
    };
    const updated = runtime.alertEvents.update(row.id, patch);
    return updated ?? rowWithDeliveries(row, patch);
}

async function recordAlertAt(
    runtime: Runtime,
    input: {
        kind: string;
        dedupeKey: string;
        subject: string;
        message: string;
        payload?: unknown;
        cooldownMinutes?: number;
    },
    now: Date,
): Promise<OpsAlertEvent | null> {
    try {
        const config = await getOpsConfig(runtime);
        const configuredCooldown = input.cooldownMinutes !== undefined ? input.cooldownMinutes : config.alerts.cooldownMinutes;
        const cooldownMinutes = Math.max(Number.isFinite(configuredCooldown) ? configuredCooldown : 0, MIN_REPEAT_WINDOW_MINUTES);
        const latest = runtime.alertEvents.latestByDedupeKey(input.dedupeKey);
        if (latest) {
            const createdMs = Date.parse(latest.created_at);
            if (Number.isFinite(createdMs)) {
                const ageMs = now.getTime() - createdMs;
                // Failed deliveries that exhausted their retries may raise a fresh
                // event after 60 minutes even when the cooldown window is longer.
                const exhaustedFailure = latest.status === "failed" && latest.attempts >= MAX_DELIVERY_ATTEMPTS;
                const retryBypass = exhaustedFailure && ageMs >= MIN_REPEAT_WINDOW_MS;
                if (ageMs < cooldownMinutes * 60_000 && !retryBypass) {
                    return null;
                }
            }
        }
        const createdAt = now.toISOString();
        const subject = truncateAlertText(input.subject);
        const message = truncateAlertText(input.message);
        const payload = input.payload === undefined ? undefined : sanitizeAlertValue(input.payload);
        let row = runtime.alertEvents.insert({
            kind: input.kind,
            dedupeKey: input.dedupeKey,
            subject,
            message,
            payload,
            status: "pending",
            attempts: 0,
            createdAt,
        });
        row = await attemptDelivery(runtime, row, config, now);
        return toOpsAlertEvent(row);
    } catch (error) {
        log.error("ops", "Failed to record alert " + input.kind + ": " + messageOf(error));
        return null;
    }
}

/**
 * Record and immediately deliver one alert event. Returns null when the dedupe
 * key was already alerted inside the suppression window: at least 60 minutes,
 * or the configured cooldown when longer. Failed events that exhausted their
 * retries stop suppressing a fresh alert after 60 minutes. Skipped events
 * still suppress within the window.
 * Delivery failures never throw; they are stored on the event row.
 */
export async function recordOpsAlert(
    runtime: Runtime,
    input: {
        kind: string;
        dedupeKey: string;
        subject: string;
        message: string;
        payload?: unknown;
        cooldownMinutes?: number;
    },
): Promise<OpsAlertEvent | null> {
    return recordAlertAt(runtime, input, new Date());
}

export function listAlertEvents(runtime: Runtime, options: { limit?: unknown; kind?: unknown } = {}): OpsAlertEvent[] {
    const limit = parseOpsLimit(options.limit);
    const kind = parseOpsKind(options.kind);
    return runtime.alertEvents.list({ limit, kind }).map(toOpsAlertEvent);
}

async function readSpace(path: string): Promise<{ totalBytes: number; freeBytes: number } | null> {
    try {
        const stats = await fsAsync.statfs(path);
        const bsize = Number(stats.bsize);
        const totalBytes = Number(stats.blocks) * bsize;
        const rawFree = (stats as unknown as { bavail?: number | bigint; bfree?: number | bigint }).bavail;
        const freeBlocks = rawFree !== undefined ? Number(rawFree) : Number(stats.bfree);
        const freeBytes = freeBlocks * bsize;
        if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0) {
            return null;
        }
        return { totalBytes, freeBytes };
    } catch (error) {
        log.debug("ops", "Failed to read disk space for " + path + ": " + messageOf(error));
        return null;
    }
}

async function evaluateBackupStale(runtime: Runtime, thresholds: OpsConfig["alerts"]["thresholds"], now: Date): Promise<void> {
    let schedules: SnapshotScheduleRow[];
    try {
        schedules = runtime.snapshotSchedules.list();
    } catch (error) {
        log.warn("ops", "Failed to list backup schedules: " + messageOf(error));
        return;
    }
    for (const schedule of schedules) {
        if (!schedule.enabled) {
            continue;
        }
        let last: SnapshotRunRow | undefined;
        try {
            last = runtime.snapshotRuns.latestSuccessByStack(schedule.stack_name);
        } catch (error) {
            log.warn("ops", "Failed to read last backup for " + schedule.stack_name + ": " + messageOf(error));
            continue;
        }
        const lastSuccessAt = last ? (last.finished_at ?? last.started_at) : null;
        // A schedule that never produced a successful run is stale once its own
        // creation time is older than the threshold.
        const referenceTime = lastSuccessAt ?? schedule.created_at;
        const referenceMs = Date.parse(referenceTime);
        if (!Number.isFinite(referenceMs)) {
            continue;
        }
        const ageHours = (now.getTime() - referenceMs) / 3_600_000;
        if (ageHours <= thresholds.staleBackupHours) {
            continue;
        }
        const roundedAge = Math.round(ageHours * 10) / 10;
        const message = lastSuccessAt
            ? "Last successful backup for stack " +
              schedule.stack_name +
              " is " +
              roundedAge +
              "h old (threshold " +
              thresholds.staleBackupHours +
              "h)"
            : "No successful backup for stack " +
              schedule.stack_name +
              " since the schedule was created " +
              roundedAge +
              "h ago (threshold " +
              thresholds.staleBackupHours +
              "h)";
        await recordAlertAt(
            runtime,
            {
                kind: "backup-stale",
                dedupeKey: "backup-stale:" + schedule.stack_name,
                subject: schedule.stack_name,
                message,
                payload: {
                    stackName: schedule.stack_name,
                    lastSuccessAt,
                    ageHours: roundedAge,
                    thresholdHours: thresholds.staleBackupHours,
                },
            },
            now,
        );
    }
}

async function evaluateStoreLowSpace(runtime: Runtime, thresholds: OpsConfig["alerts"]["thresholds"], now: Date): Promise<void> {
    const space = await readSpace(runtime.config.backupDir);
    if (!space) {
        return;
    }
    const thresholdBytes = thresholds.storeMinFreeMb * 1024 * 1024;
    if (space.freeBytes >= thresholdBytes) {
        return;
    }
    const freeMb = Math.round((space.freeBytes / (1024 * 1024)) * 10) / 10;
    const freePercent = Math.round((space.freeBytes / space.totalBytes) * 1000) / 10;
    await recordAlertAt(
        runtime,
        {
            kind: "store-low-space",
            dedupeKey: "store-low-space",
            subject: "Backup store",
            message: "Backup store free space is " + freeMb + " MB (threshold " + thresholds.storeMinFreeMb + " MB)",
            payload: {
                label: "backup",
                totalBytes: space.totalBytes,
                freeBytes: space.freeBytes,
                freePercent,
                freeMb,
                thresholdMb: thresholds.storeMinFreeMb,
            },
        },
        now,
    );
}

async function evaluateHostDisk(runtime: Runtime, thresholds: OpsConfig["alerts"]["thresholds"], now: Date): Promise<void> {
    const space = await readSpace(runtime.config.dataDir);
    if (!space) {
        return;
    }
    const usedPercent = ((space.totalBytes - space.freeBytes) / space.totalBytes) * 100;
    if (usedPercent < thresholds.diskUsedPercent) {
        return;
    }
    const freePercent = Math.round((space.freeBytes / space.totalBytes) * 1000) / 10;
    const roundedUsedPercent = Math.round(usedPercent * 10) / 10;
    await recordAlertAt(
        runtime,
        {
            kind: "host-disk",
            dedupeKey: "host-disk",
            subject: "Host disk",
            message: "Data directory disk usage is " + roundedUsedPercent + "% (threshold " + thresholds.diskUsedPercent + "%)",
            payload: {
                label: "data",
                totalBytes: space.totalBytes,
                freeBytes: space.freeBytes,
                freePercent,
                usedPercent: roundedUsedPercent,
                thresholdPercent: thresholds.diskUsedPercent,
            },
        },
        now,
    );
}

interface OpsStackLike {
    status?: number;
    _status?: number;
    getServiceStatusList?: () => Promise<Map<string, unknown[]>>;
}

async function evaluateContainers(runtime: Runtime, now: Date): Promise<void> {
    let stacks: Map<string, OpsStackLike>;
    try {
        stacks = (await runtime.stackService.getStackList()) as unknown as Map<string, OpsStackLike>;
    } catch (error) {
        log.warn("ops", "Failed to list stacks for container alerts: " + messageOf(error));
        return;
    }
    if (!stacks || typeof stacks.entries !== "function") {
        return;
    }
    for (const [stackName, stack] of stacks) {
        const status = typeof stack.status === "number" ? stack.status : stack._status;
        if (status !== RUNNING) {
            continue;
        }
        if (typeof stack.getServiceStatusList !== "function") {
            continue;
        }
        let statusMap: Map<string, unknown[]>;
        try {
            statusMap = await stack.getServiceStatusList();
        } catch (error) {
            log.warn("ops", "Failed to read service status for " + stackName + ": " + messageOf(error));
            continue;
        }
        if (!statusMap || typeof statusMap.entries !== "function") {
            continue;
        }
        for (const [service, containers] of statusMap) {
            if (!Array.isArray(containers)) {
                continue;
            }
            for (const entry of containers) {
                if (!isPlainObject(entry)) {
                    continue;
                }
                const containerStatus = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
                if (!DOWN_CONTAINER_STATES.has(containerStatus)) {
                    continue;
                }
                const containerName = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : service;
                await recordAlertAt(
                    runtime,
                    {
                        kind: "container-down",
                        dedupeKey: "container-down:" + stackName + ":" + service + ":" + containerName,
                        subject: stackName + "/" + service,
                        message:
                            "Container " + containerName + " in stack " + stackName + " (service " + service + ") is " + containerStatus,
                        payload: { stackName, service, containerName, status: containerStatus },
                    },
                    now,
                );
            }
        }
    }
}

async function evaluateNodeOffline(runtime: Runtime, now: Date): Promise<void> {
    let peers: Array<{ node_id: string; name: string; remote_name: string | null }>;
    try {
        peers = runtime.peers.list() as unknown as Array<{ node_id: string; name: string; remote_name: string | null }>;
    } catch (error) {
        log.warn("ops", "Failed to list peers for offline alerts: " + messageOf(error));
        return;
    }
    for (const peer of peers) {
        let status: string;
        try {
            status = runtime.peerManager.getStatus(peer.node_id);
        } catch {
            continue;
        }
        if (status !== "offline") {
            continue;
        }
        const name = peer.name || peer.remote_name || peer.node_id;
        await recordAlertAt(
            runtime,
            {
                kind: "node-offline",
                dedupeKey: "node-offline:" + peer.node_id,
                subject: name,
                message: "Paired node " + name + " is offline",
                payload: { nodeId: peer.node_id, name },
            },
            now,
        );
    }
}

/**
 * Retry earlier deliveries then evaluate every alert source. Individual
 * sources and deliveries are isolated so one failure never blocks the rest.
 */
export async function runOpsAlertEvaluation(runtime: Runtime, now: Date): Promise<void> {
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.error("ops", "Failed to load ops configuration for alert evaluation: " + messageOf(error));
        return;
    }
    try {
        const retryable = runtime.alertEvents.listRetryable(MAX_DELIVERY_ATTEMPTS, RETRY_BATCH_LIMIT);
        for (const row of retryable) {
            try {
                await attemptDelivery(runtime, row, config, now);
            } catch (error) {
                log.warn("ops", "Failed to retry alert event " + row.id + ": " + messageOf(error));
            }
        }
    } catch (error) {
        log.warn("ops", "Failed to list retryable alert events: " + messageOf(error));
    }
    const thresholds = config.alerts.thresholds;
    try {
        await evaluateBackupStale(runtime, thresholds, now);
    } catch (error) {
        log.warn("ops", "Backup staleness evaluation failed: " + messageOf(error));
    }
    try {
        await evaluateStoreLowSpace(runtime, thresholds, now);
    } catch (error) {
        log.warn("ops", "Store free space evaluation failed: " + messageOf(error));
    }
    try {
        await evaluateHostDisk(runtime, thresholds, now);
    } catch (error) {
        log.warn("ops", "Host disk evaluation failed: " + messageOf(error));
    }
    if (thresholds.containers) {
        try {
            await evaluateContainers(runtime, now);
        } catch (error) {
            log.warn("ops", "Container evaluation failed: " + messageOf(error));
        }
    }
    if (thresholds.nodeOffline) {
        try {
            await evaluateNodeOffline(runtime, now);
        } catch (error) {
            log.warn("ops", "Node offline evaluation failed: " + messageOf(error));
        }
    }
}

export async function notifyBackupFailed(runtime: Runtime, run: SnapshotRun): Promise<void> {
    try {
        await recordAlertAt(
            runtime,
            {
                kind: "backup-failed",
                dedupeKey: "backup-failed:" + run.id,
                subject: run.stackName,
                message: "Backup failed for stack " + run.stackName + (run.error ? ": " + run.error : ""),
                payload: {
                    stackName: run.stackName,
                    runId: run.id,
                    trigger: run.trigger,
                    target: run.target,
                    snapshotId: run.snapshotId,
                    error: run.error,
                },
                cooldownMinutes: 0,
            },
            new Date(),
        );
    } catch (error) {
        log.warn("ops", "Failed to notify backup failure for stack " + run.stackName + ": " + messageOf(error));
    }
}

export interface PlacementIssueAlertInput {
    stackName: string;
    status: "refused" | "failed";
    message: string;
    target?: { nodeId: string; name?: string | null } | null;
    reasons?: string[];
    rollback?: string | null;
    auditRunId?: number | null;
    trigger?: "manual" | "automatic";
}

/**
 * Record and deliver an alert for a refused or failed opt-in placement.
 * Repeated outcomes for the same stack are suppressed by the standard
 * dedupe/cooldown window so a broken policy does not spam the webhook.
 */
export async function notifyPlacementIssue(runtime: Runtime, input: PlacementIssueAlertInput): Promise<void> {
    try {
        const kind = input.status === "refused" ? "placement-refused" : "placement-failed";
        const label = input.trigger === "automatic" ? "Automatic placement" : "Placement";
        const reasons = Array.isArray(input.reasons)
            ? input.reasons.filter((reason): reason is string => typeof reason === "string" && reason.length > 0)
            : [];
        const targetLabel = input.target ? input.target.name || input.target.nodeId : null;
        const parts: string[] = [];
        if (input.status === "refused") {
            parts.push(
                label +
                    " refused for stack " +
                    input.stackName +
                    (reasons.length > 0 ? " (" + reasons.join(", ") + ")" : "") +
                    ": " +
                    input.message,
            );
        } else {
            parts.push(label + " failed for stack " + input.stackName + (targetLabel ? " on " + targetLabel : "") + ": " + input.message);
            if (input.rollback) {
                parts.push("Rollback: " + input.rollback + ".");
            }
        }
        await recordAlertAt(
            runtime,
            {
                kind,
                dedupeKey: kind + ":" + input.stackName,
                subject: input.stackName,
                message: parts.join(" "),
                payload: {
                    stackName: input.stackName,
                    outcome: input.status,
                    trigger: input.trigger ?? null,
                    target: input.target ?? null,
                    reasons,
                    rollback: input.rollback ?? null,
                    auditRunId: input.auditRunId ?? null,
                },
            },
            new Date(),
        );
    } catch (error) {
        log.warn("ops", "Failed to notify placement outcome for stack " + input.stackName + ": " + messageOf(error));
    }
}

export interface GatewayMoveIssueAlertInput {
    stackName: string;
    source: string;
    target: string;
    status: "refused" | "failed";
    message: string;
    rollback?: string | null;
    routes?: string[];
}

/**
 * Record and deliver an alert for a gateway-aware move/drain refusal or failure.
 * Stacks without enabled gateway routes never reach this path.
 */
export async function notifyGatewayMoveIssue(runtime: Runtime, input: GatewayMoveIssueAlertInput): Promise<void> {
    try {
        const kind = input.status === "refused" ? "gateway-move-refused" : "gateway-move-failed";
        const routes = Array.isArray(input.routes)
            ? input.routes.filter((route): route is string => typeof route === "string" && route.length > 0)
            : [];
        const sourceLabel = input.source || "this node";
        const targetLabel = input.target || "unknown node";
        const direction = input.status === "refused" ? "refused" : "failed";
        let message =
            "Gateway-aware move of stack " +
            input.stackName +
            " from " +
            sourceLabel +
            " to " +
            targetLabel +
            " " +
            direction +
            ": " +
            input.message;
        if (input.rollback) {
            message += " Rollback: " + input.rollback + ".";
        }
        await recordAlertAt(
            runtime,
            {
                kind,
                dedupeKey: kind + ":" + input.stackName,
                subject: input.stackName,
                message,
                payload: {
                    stackName: input.stackName,
                    source: input.source || null,
                    target: input.target || null,
                    outcome: input.status,
                    error: input.message,
                    rollback: input.rollback ?? null,
                    routes,
                },
            },
            new Date(),
        );
    } catch (error) {
        log.warn("ops", "Failed to notify gateway-aware move outcome for stack " + input.stackName + ": " + messageOf(error));
    }
}

/** Deliver a test payload to the configured URL even when alerts are disabled. */
export async function testOpsWebhook(runtime: Runtime, now: Date = new Date()): Promise<{ ok: boolean; error?: string }> {
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        return { ok: false, error: messageOf(error) };
    }
    const url = config.alerts.webhook.url.trim();
    if (url.length === 0) {
        return { ok: false, error: NO_WEBHOOK_ERROR };
    }
    const body = webhookBody(
        runtime,
        {
            event: "test",
            subject: "Impila test alert",
            message: "This is a test alert from Impila.",
            payload: { test: true },
        },
        now.toISOString(),
    );
    return postWebhook(runtime, url, body, "test", config.alerts.webhook.secret);
}

export interface TestAlertChannelOutcome {
    delivered: boolean;
    results: OpsAlertTestResult[];
    error?: string;
}

function parseTestChannel(value: unknown): OpsAlertChannel | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (value === "webhook" || value === "telegram" || value === "email") {
        return value;
    }
    throw new ValidationError("Alert channel must be webhook, telegram or email");
}

function configuredTestChannels(config: OpsConfig): OpsAlertChannel[] {
    const channels: OpsAlertChannel[] = [];
    if (config.alerts.webhook.url.trim().length > 0) {
        channels.push("webhook");
    }
    if (config.alerts.telegram.botToken.trim().length > 0 && config.alerts.telegram.chatId.trim().length > 0) {
        channels.push("telegram");
    }
    if (
        config.alerts.email.host.trim().length > 0 &&
        config.alerts.email.from.trim().length > 0 &&
        config.alerts.email.recipients.length > 0
    ) {
        channels.push("email");
    }
    return channels;
}

/**
 * Send a test notification to one channel, or to every configured channel
 * when no channel is selected. Always uses saved configuration (even when a
 * channel is disabled), creates no alert event row and redacts secrets from
 * every returned error.
 */
export async function testAlertChannel(
    runtime: Runtime,
    options: { channel?: unknown } = {},
    now: Date = new Date(),
): Promise<TestAlertChannelOutcome> {
    const requested = parseTestChannel(options.channel);
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        return { delivered: false, results: [], error: messageOf(error) };
    }
    const channels = requested ? [requested] : configuredTestChannels(config);
    if (channels.length === 0) {
        return { delivered: false, results: [], error: NO_CHANNEL_ERROR };
    }
    const timestamp = now.toISOString();
    const testRow = {
        id: 0,
        kind: "test",
        dedupe_key: "test",
        subject: "Impila test alert",
        message: "This is a test alert from Impila.",
        payload: JSON.stringify({ test: true }),
        status: "pending",
        attempts: 0,
        error: null,
        created_at: timestamp,
        sent_at: null,
        deliveries: null,
    } as AlertEventRow;
    const results: OpsAlertTestResult[] = [];
    for (const channel of channels) {
        const outcome = await deliverOneChannel(runtime, channel, config, testRow, timestamp);
        const result: OpsAlertTestResult = { channel, ok: outcome.status === "sent" };
        if (outcome.status !== "sent" && outcome.error) {
            result.error = outcome.error;
        }
        results.push(result);
    }
    const failed = results.find((entry) => !entry.ok);
    const outcome: TestAlertChannelOutcome = { delivered: failed === undefined, results };
    if (failed?.error) {
        outcome.error = failed.error;
    }
    return outcome;
}
