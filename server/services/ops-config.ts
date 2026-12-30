import { log } from "../log";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import {
    isValidOpsEmailAddress,
    isValidOpsEmailHost,
    isValidOpsEmailPort,
    isValidOpsTelegramBotToken,
    isValidOpsTelegramChatId,
    isOpsEmailSecurity,
    OPS_EMAIL_DEFAULT_TIMEOUT_SECONDS,
    OPS_EMAIL_MAX_RECIPIENTS,
    OPS_EMAIL_MAX_TIMEOUT_SECONDS,
    OPS_EMAIL_MIN_TIMEOUT_SECONDS,
    OPS_TELEGRAM_MAX_TOKEN_LENGTH,
    parseOpsEmailRecipients,
} from "../../common/ops-alerts";
import {
    OPS_LOG_ROTATION_DEFAULT_MAX_FILES,
    OPS_LOG_ROTATION_DEFAULT_MAX_SIZE,
    OPS_LOG_ROTATION_MAX_MAX_FILES,
    OPS_LOG_ROTATION_MIN_MAX_FILES,
    isValidLogRotationMaxFiles,
    normalizeLogRotationMaxSize,
} from "../../common/log-rotation";
import {
    OPS_AUTO_SLEEP_DEFAULT_IDLE_MINUTES,
    OPS_AUTO_SLEEP_MAX_IDLE_MINUTES,
    OPS_AUTO_SLEEP_MIN_IDLE_MINUTES,
    isValidAutoSleepIdleMinutes,
} from "../../common/ops-auto-sleep";
import {
    OPS_PLACEMENT_AUTO_DEFAULTS,
    OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES,
    OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES,
    OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN,
    OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES,
    OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES,
    OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN,
    isValidAutoPlacementCooldownMinutes,
    isValidAutoPlacementIntervalMinutes,
    isValidAutoPlacementMaxMovesPerRun,
} from "../../common/ops-placement-auto";
import type { AlertChannelService, StoredAlertChannel } from "./alert-channel-store";
import { setActiveLogRotationConfig } from "./log-rotation-override";
import { resetAutoPlacementState } from "./ops-auto-placement-state";
import { resetAutoSleepState } from "./ops-auto-sleep-state";
import { syncLogRotationOverrides } from "./ops-log-rotation-sync";
import { SNAPSHOT_STACK_NAME_RE } from "./snapshot-types";
import type {
    OpsAlertThresholds,
    OpsAutoSleepConfig,
    OpsConfig,
    OpsConfigPublic,
    OpsEmailConfig,
    OpsHygieneConfig,
    OpsLogRotationConfig,
    OpsPlacementConfig,
    OpsPolicyMode,
    OpsSelfUpdateConfig,
    OpsTelegramConfig,
    OpsUpdateConfig,
    StackOpsPolicy,
} from "./ops-types";

const OPS_SETTING_KEY = "ops";
const OPS_SETTING_TYPE = "ops";
const POLICY_MODES: readonly OpsPolicyMode[] = ["off", "notify", "update"];

/**
 * Default ops configuration. Stored values are deep-merged over these defaults
 * so new fields introduced later keep working on existing databases.
 */
export function defaultOpsConfig(): OpsConfig {
    return {
        alerts: {
            webhook: { enabled: false, url: "", secret: "" },
            telegram: { enabled: false, botToken: "", chatId: "", messageThreadId: null },
            email: {
                enabled: false,
                host: "",
                port: 587,
                security: "starttls",
                username: "",
                password: "",
                from: "",
                recipients: [],
                timeoutSeconds: OPS_EMAIL_DEFAULT_TIMEOUT_SECONDS,
                tlsVerify: true,
            },
            thresholds: {
                staleBackupHours: 48,
                storeMinFreeMb: 1024,
                diskUsedPercent: 90,
                nodeOffline: true,
                containers: true,
            },
            cooldownMinutes: 360,
        },
        policies: {},
        hygiene: {
            enabled: false,
            pruneDanglingImages: true,
            pruneBuildCache: true,
            pruneOrphanVolumes: false,
            minFreePercent: 15,
            intervalHours: 24,
        },
        logRotation: {
            enabled: false,
            maxSize: OPS_LOG_ROTATION_DEFAULT_MAX_SIZE,
            maxFiles: OPS_LOG_ROTATION_DEFAULT_MAX_FILES,
        },
        updates: {
            checkIntervalMinutes: 360,
            verifyDelaySeconds: 10,
            healCooldownMinutes: 30,
        },
        selfUpdate: {
            enabled: false,
            autoApply: false,
            preBackup: true,
            checkIntervalMinutes: 1440,
        },
        placement: {
            enabled: false,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { ...OPS_PLACEMENT_AUTO_DEFAULTS },
        },
        autoSleep: {
            enabled: false,
            idleMinutes: OPS_AUTO_SLEEP_DEFAULT_IDLE_MINUTES,
        },
    };
}

function defaultStackPolicy(): StackOpsPolicy {
    return { mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: false };
}

function clonePolicy(policy: StackOpsPolicy): StackOpsPolicy {
    return {
        mode: policy.mode,
        preBackup: policy.preBackup,
        rollback: policy.rollback,
        heal: policy.heal,
        autoSleep: policy.autoSleep,
    };
}

function cloneConfig(config: OpsConfig): OpsConfig {
    const policies: Record<string, StackOpsPolicy> = {};
    for (const [name, policy] of Object.entries(config.policies)) {
        policies[name] = clonePolicy(policy);
    }
    return {
        alerts: {
            webhook: { ...config.alerts.webhook },
            telegram: { ...config.alerts.telegram },
            email: { ...config.alerts.email, recipients: [...config.alerts.email.recipients] },
            thresholds: { ...config.alerts.thresholds },
            cooldownMinutes: config.alerts.cooldownMinutes,
        },
        policies,
        hygiene: { ...config.hygiene },
        logRotation: { ...config.logRotation },
        updates: { ...config.updates },
        selfUpdate: { ...config.selfUpdate },
        placement: { ...config.placement, auto: { ...config.placement.auto } },
        autoSleep: { ...config.autoSleep },
    };
}

function toPublicConfig(config: OpsConfig): OpsConfigPublic {
    const clone = cloneConfig(config);
    const secretSet = clone.alerts.webhook.secret.length > 0;
    return {
        alerts: {
            webhook: { enabled: clone.alerts.webhook.enabled, url: clone.alerts.webhook.url, secretSet },
            telegram: {
                enabled: clone.alerts.telegram.enabled,
                chatId: clone.alerts.telegram.chatId,
                messageThreadId: clone.alerts.telegram.messageThreadId,
                botTokenSet: clone.alerts.telegram.botToken.length > 0,
            },
            email: {
                enabled: clone.alerts.email.enabled,
                host: clone.alerts.email.host,
                port: clone.alerts.email.port,
                security: clone.alerts.email.security,
                username: clone.alerts.email.username,
                from: clone.alerts.email.from,
                recipients: [...clone.alerts.email.recipients],
                timeoutSeconds: clone.alerts.email.timeoutSeconds,
                tlsVerify: clone.alerts.email.tlsVerify,
                passwordSet: clone.alerts.email.password.length > 0,
            },
            thresholds: clone.alerts.thresholds,
            cooldownMinutes: clone.alerts.cooldownMinutes,
        },
        policies: clone.policies,
        hygiene: clone.hygiene,
        logRotation: clone.logRotation,
        updates: clone.updates,
        selfUpdate: clone.selfUpdate,
        placement: clone.placement,
        autoSleep: clone.autoSleep,
    };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function numberInRange(value: unknown, min: number, max: number): value is number {
    return isFiniteNumber(value) && value >= min && value <= max;
}

function isNonNegativeInteger(value: unknown): value is number {
    return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
    return isFiniteNumber(value) && Number.isInteger(value) && value >= 1;
}

function normalizePolicy(raw: unknown): StackOpsPolicy | null {
    if (!isPlainObject(raw)) {
        return null;
    }
    const policy = defaultStackPolicy();
    if (typeof raw.mode === "string" && (POLICY_MODES as readonly string[]).includes(raw.mode)) {
        policy.mode = raw.mode as OpsPolicyMode;
    }
    if (typeof raw.preBackup === "boolean") {
        policy.preBackup = raw.preBackup;
    }
    if (typeof raw.rollback === "boolean") {
        policy.rollback = raw.rollback;
    }
    if (typeof raw.heal === "boolean") {
        policy.heal = raw.heal;
    }
    if (typeof raw.autoSleep === "boolean") {
        policy.autoSleep = raw.autoSleep;
    }
    return policy;
}

/** Lenient normalization of a stored value: corrupt fields fall back to defaults. */
function normalizeStoredOpsConfig(raw: unknown): OpsConfig {
    const config = defaultOpsConfig();
    if (!isPlainObject(raw)) {
        return config;
    }
    if (isPlainObject(raw.alerts)) {
        if (isPlainObject(raw.alerts.webhook)) {
            const webhook = raw.alerts.webhook;
            if (typeof webhook.enabled === "boolean") {
                config.alerts.webhook.enabled = webhook.enabled;
            }
            if (typeof webhook.url === "string") {
                config.alerts.webhook.url = webhook.url;
            }
            if (typeof webhook.secret === "string") {
                config.alerts.webhook.secret = webhook.secret;
            }
        }
        if (isPlainObject(raw.alerts.thresholds)) {
            const thresholds = raw.alerts.thresholds;
            const target = config.alerts.thresholds;
            if (isFiniteNumber(thresholds.staleBackupHours) && thresholds.staleBackupHours > 0) {
                target.staleBackupHours = thresholds.staleBackupHours;
            }
            if (isFiniteNumber(thresholds.storeMinFreeMb) && thresholds.storeMinFreeMb >= 0) {
                target.storeMinFreeMb = thresholds.storeMinFreeMb;
            }
            if (numberInRange(thresholds.diskUsedPercent, 0, 100)) {
                target.diskUsedPercent = thresholds.diskUsedPercent;
            }
            if (typeof thresholds.nodeOffline === "boolean") {
                target.nodeOffline = thresholds.nodeOffline;
            }
            if (typeof thresholds.containers === "boolean") {
                target.containers = thresholds.containers;
            }
        }
        if (isFiniteNumber(raw.alerts.cooldownMinutes) && raw.alerts.cooldownMinutes >= 0) {
            config.alerts.cooldownMinutes = raw.alerts.cooldownMinutes;
        }
    }
    if (isPlainObject(raw.policies)) {
        for (const [stackName, rawPolicy] of Object.entries(raw.policies)) {
            if (!SNAPSHOT_STACK_NAME_RE.test(stackName)) {
                continue;
            }
            const policy = normalizePolicy(rawPolicy);
            if (policy) {
                config.policies[stackName] = policy;
            }
        }
    }
    if (isPlainObject(raw.hygiene)) {
        const hygiene = raw.hygiene;
        const target = config.hygiene;
        if (typeof hygiene.enabled === "boolean") {
            target.enabled = hygiene.enabled;
        }
        if (typeof hygiene.pruneDanglingImages === "boolean") {
            target.pruneDanglingImages = hygiene.pruneDanglingImages;
        }
        if (typeof hygiene.pruneBuildCache === "boolean") {
            target.pruneBuildCache = hygiene.pruneBuildCache;
        }
        if (typeof hygiene.pruneOrphanVolumes === "boolean") {
            target.pruneOrphanVolumes = hygiene.pruneOrphanVolumes;
        }
        if (numberInRange(hygiene.minFreePercent, 0, 100)) {
            target.minFreePercent = hygiene.minFreePercent;
        }
        if (isFiniteNumber(hygiene.intervalHours) && hygiene.intervalHours > 0) {
            target.intervalHours = hygiene.intervalHours;
        }
    }
    if (isPlainObject(raw.logRotation)) {
        const logRotation = raw.logRotation;
        const target = config.logRotation;
        if (typeof logRotation.enabled === "boolean") {
            target.enabled = logRotation.enabled;
        }
        const maxSize = normalizeLogRotationMaxSize(logRotation.maxSize);
        if (maxSize !== null) {
            target.maxSize = maxSize;
        }
        if (isValidLogRotationMaxFiles(logRotation.maxFiles)) {
            target.maxFiles = logRotation.maxFiles;
        }
    }
    if (isPlainObject(raw.updates)) {
        const updates = raw.updates;
        const target = config.updates;
        if (isFiniteNumber(updates.checkIntervalMinutes) && updates.checkIntervalMinutes > 0) {
            target.checkIntervalMinutes = updates.checkIntervalMinutes;
        }
        if (isFiniteNumber(updates.verifyDelaySeconds) && updates.verifyDelaySeconds >= 0) {
            target.verifyDelaySeconds = updates.verifyDelaySeconds;
        }
        if (isFiniteNumber(updates.healCooldownMinutes) && updates.healCooldownMinutes >= 0) {
            target.healCooldownMinutes = updates.healCooldownMinutes;
        }
    }
    if (isPlainObject(raw.selfUpdate)) {
        const selfUpdate = raw.selfUpdate;
        const target = config.selfUpdate;
        if (typeof selfUpdate.enabled === "boolean") {
            target.enabled = selfUpdate.enabled;
        }
        if (typeof selfUpdate.autoApply === "boolean") {
            target.autoApply = selfUpdate.autoApply;
        }
        if (typeof selfUpdate.preBackup === "boolean") {
            target.preBackup = selfUpdate.preBackup;
        }
        if (isFiniteNumber(selfUpdate.checkIntervalMinutes) && selfUpdate.checkIntervalMinutes > 0) {
            target.checkIntervalMinutes = selfUpdate.checkIntervalMinutes;
        }
    }
    if (isPlainObject(raw.placement)) {
        const placement = raw.placement;
        const target = config.placement;
        if (typeof placement.enabled === "boolean") {
            target.enabled = placement.enabled;
        }
        if (isFiniteNumber(placement.maxCpuLoadPerCore) && placement.maxCpuLoadPerCore > 0 && placement.maxCpuLoadPerCore <= 100) {
            target.maxCpuLoadPerCore = placement.maxCpuLoadPerCore;
        }
        if (numberInRange(placement.maxMemoryUsedPercent, 0, 100)) {
            target.maxMemoryUsedPercent = placement.maxMemoryUsedPercent;
        }
        if (numberInRange(placement.minDiskFreePercent, 0, 100)) {
            target.minDiskFreePercent = placement.minDiskFreePercent;
        }
        if (isPositiveInteger(placement.maxStacks) && placement.maxStacks <= 1_000_000) {
            target.maxStacks = placement.maxStacks;
        }
        if (isNonNegativeInteger(placement.maxRunningStacks) && placement.maxRunningStacks <= 1_000_000) {
            target.maxRunningStacks = placement.maxRunningStacks;
        }
        if (isPlainObject(placement.auto)) {
            const auto = placement.auto;
            const autoTarget = target.auto;
            if (typeof auto.enabled === "boolean") {
                autoTarget.enabled = auto.enabled;
            }
            if (isValidAutoPlacementIntervalMinutes(auto.intervalMinutes)) {
                autoTarget.intervalMinutes = auto.intervalMinutes;
            }
            if (isValidAutoPlacementCooldownMinutes(auto.cooldownMinutes)) {
                autoTarget.cooldownMinutes = auto.cooldownMinutes;
            }
            if (isValidAutoPlacementMaxMovesPerRun(auto.maxMovesPerRun)) {
                autoTarget.maxMovesPerRun = auto.maxMovesPerRun;
            }
        }
    }
    if (isPlainObject(raw.autoSleep)) {
        const autoSleep = raw.autoSleep;
        const target = config.autoSleep;
        if (typeof autoSleep.enabled === "boolean") {
            target.enabled = autoSleep.enabled;
        }
        if (isValidAutoSleepIdleMinutes(autoSleep.idleMinutes)) {
            target.idleMinutes = autoSleep.idleMinutes;
        }
    }
    return config;
}

function alertChannelService(runtime: Runtime): AlertChannelService | null {
    const channels = (runtime as unknown as { alertChannels?: AlertChannelService }).alertChannels;
    return channels ?? null;
}

function parseSecretPayload(secret: string | null): Record<string, unknown> {
    if (!secret) {
        return {};
    }
    try {
        const parsed = JSON.parse(secret) as unknown;
        if (isPlainObject(parsed)) {
            return parsed;
        }
    } catch {
        // corrupt or unexpected secret payload; treat as unset
    }
    return {};
}

function applyStoredChannel(config: OpsConfig, stored: StoredAlertChannel): void {
    const payload = parseSecretPayload(stored.secret);
    if (stored.channel === "webhook") {
        if (typeof payload.secret === "string") {
            config.alerts.webhook.secret = payload.secret;
        }
        return;
    }
    if (stored.channel === "telegram") {
        const target: OpsTelegramConfig = config.alerts.telegram;
        if (typeof stored.config.enabled === "boolean") {
            target.enabled = stored.config.enabled;
        }
        if (typeof stored.config.chatId === "string") {
            target.chatId = stored.config.chatId;
        }
        if (stored.config.messageThreadId === null) {
            target.messageThreadId = null;
        } else if (
            typeof stored.config.messageThreadId === "number" &&
            Number.isInteger(stored.config.messageThreadId) &&
            stored.config.messageThreadId > 0
        ) {
            target.messageThreadId = stored.config.messageThreadId;
        }
        target.botToken = typeof payload.botToken === "string" ? payload.botToken : "";
        return;
    }
    if (stored.channel === "email") {
        const target: OpsEmailConfig = config.alerts.email;
        const raw = stored.config;
        if (typeof raw.enabled === "boolean") {
            target.enabled = raw.enabled;
        }
        if (typeof raw.host === "string") {
            target.host = raw.host;
        }
        if (isValidOpsEmailPort(raw.port)) {
            target.port = raw.port;
        }
        if (isOpsEmailSecurity(raw.security)) {
            target.security = raw.security;
        }
        if (typeof raw.username === "string") {
            target.username = raw.username;
        }
        if (typeof raw.from === "string") {
            target.from = raw.from;
        }
        if (Array.isArray(raw.recipients) && raw.recipients.every((entry) => typeof entry === "string")) {
            target.recipients = [...(raw.recipients as string[])];
        }
        if (
            typeof raw.timeoutSeconds === "number" &&
            Number.isInteger(raw.timeoutSeconds) &&
            raw.timeoutSeconds >= OPS_EMAIL_MIN_TIMEOUT_SECONDS &&
            raw.timeoutSeconds <= OPS_EMAIL_MAX_TIMEOUT_SECONDS
        ) {
            target.timeoutSeconds = raw.timeoutSeconds;
        }
        if (typeof raw.tlsVerify === "boolean") {
            target.tlsVerify = raw.tlsVerify;
        }
        target.password = typeof payload.password === "string" ? payload.password : "";
    }
}

/** Settings payload without channel secrets (or channel rows, which live in ops_alert_channel). */
function storedSettingsPayload(config: OpsConfig, legacyWebhookSecret: string): Record<string, unknown> {
    const clone = cloneConfig(config);
    return {
        alerts: {
            webhook: {
                enabled: clone.alerts.webhook.enabled,
                url: clone.alerts.webhook.url,
                secret: legacyWebhookSecret,
            },
            thresholds: clone.alerts.thresholds,
            cooldownMinutes: clone.alerts.cooldownMinutes,
        },
        policies: clone.policies,
        hygiene: clone.hygiene,
        logRotation: clone.logRotation,
        updates: clone.updates,
        selfUpdate: clone.selfUpdate,
        placement: clone.placement,
        autoSleep: clone.autoSleep,
    };
}

/**
 * Move a legacy plaintext webhook secret from the ops settings JSON into the
 * encrypted channel table, then scrub it from settings. Best-effort: a failure
 * keeps the legacy value working and is logged without the secret.
 */
async function migrateLegacyWebhookSecret(
    runtime: Runtime,
    channels: AlertChannelService,
    legacySecret: string,
    config: OpsConfig,
): Promise<void> {
    const stored = channels.get("webhook");
    const storedPayload = parseSecretPayload(stored?.secret ?? null);
    if (
        channels.hasEncryptedSecret("webhook") &&
        !stored?.corrupt &&
        typeof storedPayload.secret === "string" &&
        storedPayload.secret.length > 0
    ) {
        // Encrypted row wins; scrub any plaintext left in settings.
        config.alerts.webhook.secret = storedPayload.secret;
        await runtime.settings.set(OPS_SETTING_KEY, storedSettingsPayload(config, ""), OPS_SETTING_TYPE);
        return;
    }
    try {
        channels.set("webhook", {}, JSON.stringify({ secret: legacySecret }));
        config.alerts.webhook.secret = legacySecret;
        await runtime.settings.set(OPS_SETTING_KEY, storedSettingsPayload(config, ""), OPS_SETTING_TYPE);
    } catch (error) {
        log.warn(
            "ops",
            "Failed to migrate legacy webhook secret into encrypted alert channel storage: " +
                (error instanceof Error ? error.message : String(error)),
        );
    }
}

async function loadAlertChannels(runtime: Runtime, config: OpsConfig, legacyWebhookSecret: string): Promise<void> {
    const channels = alertChannelService(runtime);
    if (!channels) {
        return;
    }
    for (const stored of channels.list()) {
        applyStoredChannel(config, stored);
    }
    if (legacyWebhookSecret.length > 0) {
        await migrateLegacyWebhookSecret(runtime, channels, legacyWebhookSecret, config);
    }
}

/** True when the encrypted webhook row currently stores this exact secret. */
function webhookSecretMatchesStored(channels: AlertChannelService, secret: string): boolean {
    const stored = channels.get("webhook");
    if (!stored || stored.corrupt) {
        return false;
    }
    return parseSecretPayload(stored.secret).secret === secret;
}

/** Internal config including channel secrets. Never return this to clients. */
export async function getOpsConfig(runtime: Runtime): Promise<OpsConfig> {
    let stored: unknown;
    try {
        stored = await runtime.settings.get(OPS_SETTING_KEY);
    } catch (error) {
        log.warn("ops", "Failed to read ops settings, using defaults: " + (error instanceof Error ? error.message : String(error)));
        const fallback = defaultOpsConfig();
        setActiveLogRotationConfig(fallback.logRotation);
        return fallback;
    }
    let parsed = stored;
    if (typeof parsed === "string") {
        // SettingsService parses JSON itself; a raw string here is corrupt.
        try {
            parsed = JSON.parse(parsed);
        } catch {
            const fallback = defaultOpsConfig();
            setActiveLogRotationConfig(fallback.logRotation);
            return fallback;
        }
    }
    const config = normalizeStoredOpsConfig(parsed);
    setActiveLogRotationConfig(config.logRotation);
    const legacyWebhookSecret = config.alerts.webhook.secret;
    await loadAlertChannels(runtime, config, legacyWebhookSecret);
    return config;
}

export async function getOpsConfigPublic(runtime: Runtime): Promise<OpsConfigPublic> {
    return toPublicConfig(await getOpsConfig(runtime));
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
    if (!isPlainObject(value)) {
        throw new ValidationError(field + " must be an object");
    }
    return value;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[], field: string): void {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(value)) {
        if (!allowedSet.has(key)) {
            throw new ValidationError("Unknown " + field + " field: " + key);
        }
    }
}

function requireBoolean(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") {
        throw new ValidationError(field + " must be a boolean");
    }
    return value;
}

function requireString(value: unknown, field: string): string {
    if (typeof value !== "string") {
        throw new ValidationError(field + " must be a string");
    }
    return value;
}

function requireNumber(value: unknown, field: string, min: number, max: number, exclusiveMin = false): number {
    if (!isFiniteNumber(value)) {
        throw new ValidationError(field + " must be a number");
    }
    if (exclusiveMin ? value <= min : value < min) {
        throw new ValidationError(field + (exclusiveMin ? " must be greater than " : " must be at least ") + min);
    }
    if (value > max) {
        throw new ValidationError(field + " must be at most " + max);
    }
    return value;
}

function requireInteger(value: unknown, field: string, min: number, max: number): number {
    if (!isFiniteNumber(value)) {
        throw new ValidationError(field + " must be a number");
    }
    if (!Number.isInteger(value)) {
        throw new ValidationError(field + " must be an integer");
    }
    if (value < min) {
        throw new ValidationError(field + " must be at least " + min);
    }
    if (value > max) {
        throw new ValidationError(field + " must be at most " + max);
    }
    return value;
}

function validateWebhookUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) {
        throw new ValidationError("Webhook URL must use http or https");
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ValidationError("Webhook URL must use http or https");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ValidationError("Webhook URL must use http or https");
    }
    if (parsed.hostname.trim().length === 0) {
        throw new ValidationError("Webhook URL must include a hostname");
    }
}

function applyTelegramInput(target: OpsTelegramConfig, raw: unknown): void {
    const telegram = requireObject(raw, "alerts.telegram");
    rejectUnknownKeys(telegram, ["enabled", "botToken", "botTokenSet", "chatId", "messageThreadId"], "alerts.telegram");
    if (telegram.botTokenSet !== undefined) {
        requireBoolean(telegram.botTokenSet, "alerts.telegram.botTokenSet");
    }
    if (telegram.enabled !== undefined) {
        target.enabled = requireBoolean(telegram.enabled, "alerts.telegram.enabled");
    }
    if (telegram.botToken !== undefined) {
        const token = requireString(telegram.botToken, "alerts.telegram.botToken").trim();
        if (token.length > OPS_TELEGRAM_MAX_TOKEN_LENGTH) {
            throw new ValidationError("alerts.telegram.botToken must be at most " + OPS_TELEGRAM_MAX_TOKEN_LENGTH + " characters");
        }
        if (token.length > 0 && !isValidOpsTelegramBotToken(token)) {
            throw new ValidationError("alerts.telegram.botToken must be a valid Telegram bot token");
        }
        // An empty string clears the stored token.
        target.botToken = token;
    }
    if (telegram.chatId !== undefined) {
        let chatId: string;
        if (typeof telegram.chatId === "number" && Number.isInteger(telegram.chatId)) {
            chatId = String(telegram.chatId);
        } else {
            chatId = requireString(telegram.chatId, "alerts.telegram.chatId").trim();
        }
        if (chatId.length > 0 && !isValidOpsTelegramChatId(chatId)) {
            throw new ValidationError("alerts.telegram.chatId must be a numeric chat id or @channel username");
        }
        target.chatId = chatId;
    }
    if (telegram.messageThreadId !== undefined) {
        if (telegram.messageThreadId === null) {
            target.messageThreadId = null;
        } else {
            target.messageThreadId = requireInteger(telegram.messageThreadId, "alerts.telegram.messageThreadId", 1, 10_000_000_000);
        }
    }
    if (target.enabled) {
        if (!target.botToken) {
            throw new ValidationError("alerts.telegram.botToken is required when Telegram alerts are enabled");
        }
        if (!target.chatId) {
            throw new ValidationError("alerts.telegram.chatId is required when Telegram alerts are enabled");
        }
    }
}

function applyEmailInput(target: OpsEmailConfig, raw: unknown): void {
    const email = requireObject(raw, "alerts.email");
    rejectUnknownKeys(
        email,
        ["enabled", "host", "port", "security", "username", "password", "passwordSet", "from", "recipients", "timeoutSeconds", "tlsVerify"],
        "alerts.email",
    );
    if (email.passwordSet !== undefined) {
        requireBoolean(email.passwordSet, "alerts.email.passwordSet");
    }
    if (email.enabled !== undefined) {
        target.enabled = requireBoolean(email.enabled, "alerts.email.enabled");
    }
    if (email.host !== undefined) {
        const host = requireString(email.host, "alerts.email.host").trim();
        if (host.length > 0 && !isValidOpsEmailHost(host)) {
            throw new ValidationError("alerts.email.host must be a valid hostname or IP address");
        }
        target.host = host;
    }
    if (email.port !== undefined) {
        if (!isValidOpsEmailPort(email.port)) {
            throw new ValidationError("alerts.email.port must be an integer from 1 to 65535");
        }
        target.port = email.port;
    }
    if (email.security !== undefined) {
        if (!isOpsEmailSecurity(email.security)) {
            throw new ValidationError("alerts.email.security must be starttls, tls or none");
        }
        target.security = email.security;
    }
    if (email.username !== undefined) {
        const username = requireString(email.username, "alerts.email.username").trim();
        if (username.length > 255 || /[\r\n\0]/.test(username)) {
            throw new ValidationError("alerts.email.username must be at most 255 characters without control characters");
        }
        target.username = username;
    }
    if (email.password !== undefined) {
        const password = requireString(email.password, "alerts.email.password");
        if (password.length > 1024 || /[\r\n\0]/.test(password)) {
            throw new ValidationError("alerts.email.password must be at most 1024 characters without control characters");
        }
        // An empty string clears the stored password.
        target.password = password;
    }
    if (email.from !== undefined) {
        const from = requireString(email.from, "alerts.email.from").trim();
        if (from.length > 0 && !isValidOpsEmailAddress(from)) {
            throw new ValidationError("alerts.email.from must be a valid email address");
        }
        target.from = from;
    }
    if (email.recipients !== undefined) {
        if (!Array.isArray(email.recipients) && typeof email.recipients !== "string") {
            throw new ValidationError("alerts.email.recipients must be a list of email addresses");
        }
        if (Array.isArray(email.recipients) && email.recipients.some((entry) => typeof entry !== "string")) {
            throw new ValidationError("alerts.email.recipients must be a list of email addresses");
        }
        const recipients = parseOpsEmailRecipients(email.recipients);
        if (recipients.length > OPS_EMAIL_MAX_RECIPIENTS) {
            throw new ValidationError("alerts.email.recipients must contain at most " + OPS_EMAIL_MAX_RECIPIENTS + " addresses");
        }
        if (recipients.some((entry) => !isValidOpsEmailAddress(entry))) {
            throw new ValidationError("alerts.email.recipients must contain valid email addresses");
        }
        target.recipients = recipients;
    }
    if (email.timeoutSeconds !== undefined) {
        target.timeoutSeconds = requireInteger(
            email.timeoutSeconds,
            "alerts.email.timeoutSeconds",
            OPS_EMAIL_MIN_TIMEOUT_SECONDS,
            OPS_EMAIL_MAX_TIMEOUT_SECONDS,
        );
    }
    if (email.tlsVerify !== undefined) {
        target.tlsVerify = requireBoolean(email.tlsVerify, "alerts.email.tlsVerify");
    }
    if (target.enabled) {
        if (!target.host) {
            throw new ValidationError("alerts.email.host is required when email alerts are enabled");
        }
        if (!target.from) {
            throw new ValidationError("alerts.email.from is required when email alerts are enabled");
        }
        if (target.recipients.length === 0) {
            throw new ValidationError("alerts.email.recipients requires at least one address when email alerts are enabled");
        }
        if (target.username && !target.password) {
            throw new ValidationError("alerts.email.password is required when a username is set");
        }
    }
}

function validatePolicy(value: unknown, field: string, previousAutoSleep: boolean): StackOpsPolicy {
    const raw = requireObject(value, field);
    rejectUnknownKeys(raw, ["mode", "preBackup", "rollback", "heal", "autoSleep"], field);
    if (raw.mode === undefined) {
        throw new ValidationError(field + ".mode is required");
    }
    if (typeof raw.mode !== "string" || !(POLICY_MODES as readonly string[]).includes(raw.mode)) {
        throw new ValidationError(field + ".mode must be off, notify or update");
    }
    if (raw.preBackup === undefined) {
        throw new ValidationError(field + ".preBackup is required");
    }
    if (raw.rollback === undefined) {
        throw new ValidationError(field + ".rollback is required");
    }
    if (raw.heal === undefined) {
        throw new ValidationError(field + ".heal is required");
    }
    // Older clients and MCP payloads omit autoSleep: keep the stored opt-in
    // instead of silently clearing it; an explicit false still disables it.
    const autoSleep = raw.autoSleep === undefined ? previousAutoSleep : requireBoolean(raw.autoSleep, field + ".autoSleep");
    return {
        mode: raw.mode as OpsPolicyMode,
        preBackup: requireBoolean(raw.preBackup, field + ".preBackup"),
        rollback: requireBoolean(raw.rollback, field + ".rollback"),
        heal: requireBoolean(raw.heal, field + ".heal"),
        autoSleep,
    };
}

function applyAlertsInput(target: OpsConfig, raw: unknown): void {
    const alerts = requireObject(raw, "alerts");
    rejectUnknownKeys(alerts, ["webhook", "telegram", "email", "thresholds", "cooldownMinutes"], "alerts");
    if (alerts.webhook !== undefined) {
        const webhook = requireObject(alerts.webhook, "alerts.webhook");
        // secretSet is a read-only public field; accept it so a fetched public
        // config can be sent back unchanged. The write-only secret stays authoritative.
        rejectUnknownKeys(webhook, ["enabled", "url", "secret", "secretSet"], "alerts.webhook");
        if (webhook.secretSet !== undefined) {
            requireBoolean(webhook.secretSet, "alerts.webhook.secretSet");
        }
        if (webhook.enabled !== undefined) {
            target.alerts.webhook.enabled = requireBoolean(webhook.enabled, "alerts.webhook.enabled");
        }
        if (webhook.url !== undefined) {
            target.alerts.webhook.url = requireString(webhook.url, "alerts.webhook.url").trim();
        }
        if (webhook.secret !== undefined) {
            // undefined keeps the existing secret; an empty string clears it.
            target.alerts.webhook.secret = requireString(webhook.secret, "alerts.webhook.secret");
        }
        if (target.alerts.webhook.enabled) {
            validateWebhookUrl(target.alerts.webhook.url);
        }
    }
    if (alerts.telegram !== undefined) {
        applyTelegramInput(target.alerts.telegram, alerts.telegram);
    }
    if (alerts.email !== undefined) {
        applyEmailInput(target.alerts.email, alerts.email);
    }
    if (alerts.thresholds !== undefined) {
        const thresholds = requireObject(alerts.thresholds, "alerts.thresholds");
        rejectUnknownKeys(
            thresholds,
            ["staleBackupHours", "storeMinFreeMb", "diskUsedPercent", "nodeOffline", "containers"],
            "alerts.thresholds",
        );
        const targetThresholds: OpsAlertThresholds = target.alerts.thresholds;
        if (thresholds.staleBackupHours !== undefined) {
            targetThresholds.staleBackupHours = requireNumber(
                thresholds.staleBackupHours,
                "alerts.thresholds.staleBackupHours",
                0,
                8760,
                true,
            );
        }
        if (thresholds.storeMinFreeMb !== undefined) {
            targetThresholds.storeMinFreeMb = requireNumber(thresholds.storeMinFreeMb, "alerts.thresholds.storeMinFreeMb", 0, 10_000_000);
        }
        if (thresholds.diskUsedPercent !== undefined) {
            targetThresholds.diskUsedPercent = requireNumber(thresholds.diskUsedPercent, "alerts.thresholds.diskUsedPercent", 0, 100);
        }
        if (thresholds.nodeOffline !== undefined) {
            targetThresholds.nodeOffline = requireBoolean(thresholds.nodeOffline, "alerts.thresholds.nodeOffline");
        }
        if (thresholds.containers !== undefined) {
            targetThresholds.containers = requireBoolean(thresholds.containers, "alerts.thresholds.containers");
        }
    }
    if (alerts.cooldownMinutes !== undefined) {
        target.alerts.cooldownMinutes = requireNumber(alerts.cooldownMinutes, "alerts.cooldownMinutes", 0, 10_000_000);
    }
}

function applyHygieneInput(target: OpsConfig, raw: unknown): void {
    const hygiene = requireObject(raw, "hygiene");
    rejectUnknownKeys(
        hygiene,
        ["enabled", "pruneDanglingImages", "pruneBuildCache", "pruneOrphanVolumes", "minFreePercent", "intervalHours"],
        "hygiene",
    );
    const config: OpsHygieneConfig = target.hygiene;
    if (hygiene.enabled !== undefined) {
        config.enabled = requireBoolean(hygiene.enabled, "hygiene.enabled");
    }
    if (hygiene.pruneDanglingImages !== undefined) {
        config.pruneDanglingImages = requireBoolean(hygiene.pruneDanglingImages, "hygiene.pruneDanglingImages");
    }
    if (hygiene.pruneBuildCache !== undefined) {
        config.pruneBuildCache = requireBoolean(hygiene.pruneBuildCache, "hygiene.pruneBuildCache");
    }
    if (hygiene.pruneOrphanVolumes !== undefined) {
        config.pruneOrphanVolumes = requireBoolean(hygiene.pruneOrphanVolumes, "hygiene.pruneOrphanVolumes");
    }
    if (hygiene.minFreePercent !== undefined) {
        config.minFreePercent = requireNumber(hygiene.minFreePercent, "hygiene.minFreePercent", 0, 100);
    }
    if (hygiene.intervalHours !== undefined) {
        config.intervalHours = requireNumber(hygiene.intervalHours, "hygiene.intervalHours", 0, 8760, true);
    }
}

function applyUpdatesInput(target: OpsConfig, raw: unknown): void {
    const updates = requireObject(raw, "updates");
    rejectUnknownKeys(updates, ["checkIntervalMinutes", "verifyDelaySeconds", "healCooldownMinutes"], "updates");
    const config: OpsUpdateConfig = target.updates;
    if (updates.checkIntervalMinutes !== undefined) {
        config.checkIntervalMinutes = requireNumber(updates.checkIntervalMinutes, "updates.checkIntervalMinutes", 0, 525_600, true);
    }
    if (updates.verifyDelaySeconds !== undefined) {
        config.verifyDelaySeconds = requireNumber(updates.verifyDelaySeconds, "updates.verifyDelaySeconds", 0, 86_400);
    }
    if (updates.healCooldownMinutes !== undefined) {
        config.healCooldownMinutes = requireNumber(updates.healCooldownMinutes, "updates.healCooldownMinutes", 0, 525_600);
    }
}

function applyLogRotationInput(target: OpsConfig, raw: unknown): void {
    const logRotation = requireObject(raw, "logRotation");
    rejectUnknownKeys(logRotation, ["enabled", "maxSize", "maxFiles"], "logRotation");
    const config: OpsLogRotationConfig = target.logRotation;
    if (logRotation.enabled !== undefined) {
        config.enabled = requireBoolean(logRotation.enabled, "logRotation.enabled");
    }
    if (logRotation.maxSize !== undefined) {
        if (typeof logRotation.maxSize !== "string") {
            throw new ValidationError("logRotation.maxSize must be a string");
        }
        const normalized = normalizeLogRotationMaxSize(logRotation.maxSize);
        if (normalized === null) {
            throw new ValidationError("logRotation.maxSize must be a Docker size from 1m to 100g (for example 10m)");
        }
        config.maxSize = normalized;
    }
    if (logRotation.maxFiles !== undefined) {
        config.maxFiles = requireInteger(
            logRotation.maxFiles,
            "logRotation.maxFiles",
            OPS_LOG_ROTATION_MIN_MAX_FILES,
            OPS_LOG_ROTATION_MAX_MAX_FILES,
        );
    }
}

function applySelfUpdateInput(target: OpsConfig, raw: unknown): void {
    const selfUpdate = requireObject(raw, "selfUpdate");
    rejectUnknownKeys(selfUpdate, ["enabled", "autoApply", "preBackup", "checkIntervalMinutes"], "selfUpdate");
    const config: OpsSelfUpdateConfig = target.selfUpdate;
    if (selfUpdate.enabled !== undefined) {
        config.enabled = requireBoolean(selfUpdate.enabled, "selfUpdate.enabled");
    }
    if (selfUpdate.autoApply !== undefined) {
        config.autoApply = requireBoolean(selfUpdate.autoApply, "selfUpdate.autoApply");
    }
    if (selfUpdate.preBackup !== undefined) {
        config.preBackup = requireBoolean(selfUpdate.preBackup, "selfUpdate.preBackup");
    }
    if (selfUpdate.checkIntervalMinutes !== undefined) {
        config.checkIntervalMinutes = requireNumber(selfUpdate.checkIntervalMinutes, "selfUpdate.checkIntervalMinutes", 5, 525_600);
    }
}

function applyPlacementInput(target: OpsConfig, raw: unknown): void {
    const placement = requireObject(raw, "placement");
    rejectUnknownKeys(
        placement,
        ["enabled", "maxCpuLoadPerCore", "maxMemoryUsedPercent", "minDiskFreePercent", "maxStacks", "maxRunningStacks", "auto"],
        "placement",
    );
    const config: OpsPlacementConfig = target.placement;
    if (placement.enabled !== undefined) {
        config.enabled = requireBoolean(placement.enabled, "placement.enabled");
    }
    if (placement.maxCpuLoadPerCore !== undefined) {
        config.maxCpuLoadPerCore = requireNumber(placement.maxCpuLoadPerCore, "placement.maxCpuLoadPerCore", 0, 100, true);
    }
    if (placement.maxMemoryUsedPercent !== undefined) {
        config.maxMemoryUsedPercent = requireNumber(placement.maxMemoryUsedPercent, "placement.maxMemoryUsedPercent", 0, 100);
    }
    if (placement.minDiskFreePercent !== undefined) {
        config.minDiskFreePercent = requireNumber(placement.minDiskFreePercent, "placement.minDiskFreePercent", 0, 100);
    }
    if (placement.maxStacks !== undefined) {
        config.maxStacks = requireInteger(placement.maxStacks, "placement.maxStacks", 1, 1_000_000);
    }
    if (placement.maxRunningStacks !== undefined) {
        config.maxRunningStacks = requireInteger(placement.maxRunningStacks, "placement.maxRunningStacks", 0, 1_000_000);
    }
    if (placement.auto !== undefined) {
        const auto = requireObject(placement.auto, "placement.auto");
        rejectUnknownKeys(auto, ["enabled", "intervalMinutes", "cooldownMinutes", "maxMovesPerRun"], "placement.auto");
        if (auto.enabled !== undefined) {
            config.auto.enabled = requireBoolean(auto.enabled, "placement.auto.enabled");
        }
        if (auto.intervalMinutes !== undefined) {
            config.auto.intervalMinutes = requireInteger(
                auto.intervalMinutes,
                "placement.auto.intervalMinutes",
                OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES,
                OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES,
            );
        }
        if (auto.cooldownMinutes !== undefined) {
            config.auto.cooldownMinutes = requireInteger(
                auto.cooldownMinutes,
                "placement.auto.cooldownMinutes",
                OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES,
                OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES,
            );
        }
        if (auto.maxMovesPerRun !== undefined) {
            config.auto.maxMovesPerRun = requireInteger(
                auto.maxMovesPerRun,
                "placement.auto.maxMovesPerRun",
                OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN,
                OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN,
            );
        }
    }
}

function applyAutoSleepInput(target: OpsConfig, raw: unknown): void {
    const autoSleep = requireObject(raw, "autoSleep");
    rejectUnknownKeys(autoSleep, ["enabled", "idleMinutes"], "autoSleep");
    const config: OpsAutoSleepConfig = target.autoSleep;
    if (autoSleep.enabled !== undefined) {
        config.enabled = requireBoolean(autoSleep.enabled, "autoSleep.enabled");
    }
    if (autoSleep.idleMinutes !== undefined) {
        if (!isValidAutoSleepIdleMinutes(autoSleep.idleMinutes)) {
            if (!isFiniteNumber(autoSleep.idleMinutes)) {
                throw new ValidationError("autoSleep.idleMinutes must be a number");
            }
            if (!Number.isInteger(autoSleep.idleMinutes)) {
                throw new ValidationError("autoSleep.idleMinutes must be an integer");
            }
            if (autoSleep.idleMinutes < OPS_AUTO_SLEEP_MIN_IDLE_MINUTES) {
                throw new ValidationError("autoSleep.idleMinutes must be at least " + OPS_AUTO_SLEEP_MIN_IDLE_MINUTES);
            }
            throw new ValidationError("autoSleep.idleMinutes must be at most " + OPS_AUTO_SLEEP_MAX_IDLE_MINUTES);
        }
        config.idleMinutes = autoSleep.idleMinutes;
    }
}

/**
 * Persist non-secret channel config and encrypted secrets when the input
 * touched them. Omitted secret fields preserve the stored secret; an empty
 * string clears it. Returns true when encrypted channel storage is in use (so
 * the settings payload must not carry any secret).
 */
function persistAlertChannels(runtime: Runtime, config: OpsConfig, rawAlerts: Record<string, unknown> | null): boolean {
    const channels = alertChannelService(runtime);
    const rawWebhook = rawAlerts && isPlainObject(rawAlerts.webhook) ? rawAlerts.webhook : null;
    const rawTelegram = rawAlerts && isPlainObject(rawAlerts.telegram) ? rawAlerts.telegram : null;
    const rawEmail = rawAlerts && isPlainObject(rawAlerts.email) ? rawAlerts.email : null;
    if (!channels) {
        if (rawTelegram || rawEmail) {
            throw new ValidationError("Alert channel storage is unavailable");
        }
        return false;
    }
    if (rawWebhook && rawWebhook.secret !== undefined) {
        const secret = config.alerts.webhook.secret;
        channels.set("webhook", {}, secret.length > 0 ? JSON.stringify({ secret }) : null);
    }
    if (rawTelegram) {
        const token = config.alerts.telegram.botToken;
        const secret = rawTelegram.botToken === undefined ? undefined : token.length > 0 ? JSON.stringify({ botToken: token }) : null;
        channels.set(
            "telegram",
            {
                enabled: config.alerts.telegram.enabled,
                chatId: config.alerts.telegram.chatId,
                messageThreadId: config.alerts.telegram.messageThreadId,
            },
            secret,
        );
    }
    if (rawEmail) {
        const password = config.alerts.email.password;
        const secret = rawEmail.password === undefined ? undefined : password.length > 0 ? JSON.stringify({ password }) : null;
        channels.set(
            "email",
            {
                enabled: config.alerts.email.enabled,
                host: config.alerts.email.host,
                port: config.alerts.email.port,
                security: config.alerts.email.security,
                username: config.alerts.email.username,
                from: config.alerts.email.from,
                recipients: config.alerts.email.recipients,
                timeoutSeconds: config.alerts.email.timeoutSeconds,
                tlsVerify: config.alerts.email.tlsVerify,
            },
            secret,
        );
    }
    return true;
}

/**
 * Validate and persist ops configuration. Provided sections/fields override the
 * stored values; omitted fields keep their current value. Returns the public
 * config (secret masked).
 */
export async function setOpsConfig(runtime: Runtime, input: unknown): Promise<OpsConfigPublic> {
    if (!isPlainObject(input)) {
        throw new ValidationError("Ops config must be an object");
    }
    rejectUnknownKeys(input, ["alerts", "policies", "hygiene", "logRotation", "updates", "selfUpdate", "placement", "autoSleep"], "config");
    const next = cloneConfig(await getOpsConfig(runtime));
    const previousPlacement = JSON.stringify(next.placement);
    if (input.alerts !== undefined) {
        applyAlertsInput(next, input.alerts);
    }
    if (input.policies !== undefined) {
        const rawPolicies = requireObject(input.policies, "policies");
        const previousPolicies = next.policies;
        const policies: Record<string, StackOpsPolicy> = {};
        for (const [stackName, rawPolicy] of Object.entries(rawPolicies)) {
            if (!SNAPSHOT_STACK_NAME_RE.test(stackName)) {
                throw new ValidationError("Invalid stack name in policies: " + stackName);
            }
            policies[stackName] = validatePolicy(rawPolicy, "policies." + stackName, previousPolicies[stackName]?.autoSleep === true);
        }
        next.policies = policies;
    }
    if (input.hygiene !== undefined) {
        applyHygieneInput(next, input.hygiene);
    }
    if (input.logRotation !== undefined) {
        applyLogRotationInput(next, input.logRotation);
    }
    if (input.updates !== undefined) {
        applyUpdatesInput(next, input.updates);
    }
    if (input.selfUpdate !== undefined) {
        applySelfUpdateInput(next, input.selfUpdate);
    }
    if (input.placement !== undefined) {
        applyPlacementInput(next, input.placement);
    }
    if (input.autoSleep !== undefined) {
        applyAutoSleepInput(next, input.autoSleep);
    }
    // Disabling auto-sleep clears tracked idle windows immediately; re-enabling
    // starts every stack from a fresh observation window.
    if (!next.autoSleep.enabled) {
        resetAutoSleepState(runtime);
    }
    // Automatic placement cooldowns reset on any placement config change and
    // whenever automatic placement or placement itself is disabled.
    if (previousPlacement !== JSON.stringify(next.placement) || !next.placement.enabled || !next.placement.auto.enabled) {
        resetAutoPlacementState(runtime);
    }
    const rawAlerts = isPlainObject(input.alerts) ? input.alerts : null;
    const channels = alertChannelService(runtime);
    const encryptedChannels = persistAlertChannels(runtime, next, rawAlerts);
    // Only scrub the webhook secret from settings when the encrypted row really
    // holds it; a failed legacy migration keeps the plaintext value working.
    const webhookSecretEncrypted =
        encryptedChannels &&
        channels !== null &&
        next.alerts.webhook.secret.length > 0 &&
        webhookSecretMatchesStored(channels, next.alerts.webhook.secret);
    const legacyWebhookSecret = webhookSecretEncrypted ? "" : next.alerts.webhook.secret;
    await runtime.settings.set(OPS_SETTING_KEY, storedSettingsPayload(next, legacyWebhookSecret), OPS_SETTING_TYPE);
    setActiveLogRotationConfig(next.logRotation);
    if (input.logRotation !== undefined) {
        try {
            await syncLogRotationOverrides(runtime, next.logRotation);
        } catch (error) {
            log.warn(
                "ops",
                "Failed to sync log rotation overrides after config change: " + (error instanceof Error ? error.message : String(error)),
            );
        }
    }
    return toPublicConfig(next);
}
