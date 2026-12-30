import { log } from "../log";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { SNAPSHOT_STACK_NAME_RE } from "./snapshot-types";
import type {
    OpsAlertThresholds,
    OpsConfig,
    OpsConfigPublic,
    OpsHygieneConfig,
    OpsPlacementConfig,
    OpsPolicyMode,
    OpsSelfUpdateConfig,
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
        },
    };
}

function defaultStackPolicy(): StackOpsPolicy {
    return { mode: "notify", preBackup: true, rollback: true, heal: false };
}

function clonePolicy(policy: StackOpsPolicy): StackOpsPolicy {
    return { mode: policy.mode, preBackup: policy.preBackup, rollback: policy.rollback, heal: policy.heal };
}

function cloneConfig(config: OpsConfig): OpsConfig {
    const policies: Record<string, StackOpsPolicy> = {};
    for (const [name, policy] of Object.entries(config.policies)) {
        policies[name] = clonePolicy(policy);
    }
    return {
        alerts: {
            webhook: { ...config.alerts.webhook },
            thresholds: { ...config.alerts.thresholds },
            cooldownMinutes: config.alerts.cooldownMinutes,
        },
        policies,
        hygiene: { ...config.hygiene },
        updates: { ...config.updates },
        selfUpdate: { ...config.selfUpdate },
        placement: { ...config.placement },
    };
}

function toPublicConfig(config: OpsConfig): OpsConfigPublic {
    const clone = cloneConfig(config);
    const secretSet = clone.alerts.webhook.secret.length > 0;
    return {
        alerts: {
            webhook: { enabled: clone.alerts.webhook.enabled, url: clone.alerts.webhook.url, secretSet },
            thresholds: clone.alerts.thresholds,
            cooldownMinutes: clone.alerts.cooldownMinutes,
        },
        policies: clone.policies,
        hygiene: clone.hygiene,
        updates: clone.updates,
        selfUpdate: clone.selfUpdate,
        placement: clone.placement,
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
    }
    return config;
}

/** Internal config including the webhook secret. Never return this to clients. */
export async function getOpsConfig(runtime: Runtime): Promise<OpsConfig> {
    let stored: unknown;
    try {
        stored = await runtime.settings.get(OPS_SETTING_KEY);
    } catch (error) {
        log.warn("ops", "Failed to read ops settings, using defaults: " + (error instanceof Error ? error.message : String(error)));
        return defaultOpsConfig();
    }
    let parsed = stored;
    if (typeof parsed === "string") {
        // SettingsService parses JSON itself; a raw string here is corrupt.
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return defaultOpsConfig();
        }
    }
    return normalizeStoredOpsConfig(parsed);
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

function validatePolicy(value: unknown, field: string): StackOpsPolicy {
    const raw = requireObject(value, field);
    rejectUnknownKeys(raw, ["mode", "preBackup", "rollback", "heal"], field);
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
    return {
        mode: raw.mode as OpsPolicyMode,
        preBackup: requireBoolean(raw.preBackup, field + ".preBackup"),
        rollback: requireBoolean(raw.rollback, field + ".rollback"),
        heal: requireBoolean(raw.heal, field + ".heal"),
    };
}

function applyAlertsInput(target: OpsConfig, raw: unknown): void {
    const alerts = requireObject(raw, "alerts");
    rejectUnknownKeys(alerts, ["webhook", "thresholds", "cooldownMinutes"], "alerts");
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
        ["enabled", "maxCpuLoadPerCore", "maxMemoryUsedPercent", "minDiskFreePercent", "maxStacks", "maxRunningStacks"],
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
    rejectUnknownKeys(input, ["alerts", "policies", "hygiene", "updates", "selfUpdate", "placement"], "config");
    const next = cloneConfig(await getOpsConfig(runtime));
    if (input.alerts !== undefined) {
        applyAlertsInput(next, input.alerts);
    }
    if (input.policies !== undefined) {
        const rawPolicies = requireObject(input.policies, "policies");
        const policies: Record<string, StackOpsPolicy> = {};
        for (const [stackName, rawPolicy] of Object.entries(rawPolicies)) {
            if (!SNAPSHOT_STACK_NAME_RE.test(stackName)) {
                throw new ValidationError("Invalid stack name in policies: " + stackName);
            }
            policies[stackName] = validatePolicy(rawPolicy, "policies." + stackName);
        }
        next.policies = policies;
    }
    if (input.hygiene !== undefined) {
        applyHygieneInput(next, input.hygiene);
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
    await runtime.settings.set(OPS_SETTING_KEY, next, OPS_SETTING_TYPE);
    return toPublicConfig(next);
}
