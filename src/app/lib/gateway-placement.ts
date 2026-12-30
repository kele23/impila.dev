import { emitTopAck } from "./socket";
import { OPS_PLACEMENT_DEFAULTS, withOpsTimeout } from "./ops";
import type { OpsPlacementConfig } from "./ops";
import type { BaseRes } from "./types";
import {
    OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES,
    OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES,
    OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN,
    OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES,
    OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES,
    OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN,
} from "../../../common/ops-placement-auto";

/** Placement preview reads peer inventories and can wait on several peers. */
export const PLACEMENT_PREVIEW_TIMEOUT_MS = 120 * 1000;
/** Executing a placement moves a stack (files and volumes) and waits on the gateway health gate. */
export const PLACEMENT_EXECUTE_TIMEOUT_MS = 30 * 60 * 1000;

export const PLACEMENT_RUN_KIND = "placement";
export const PLACEMENT_ALERT_KINDS = ["placement-refused", "placement-failed", "gateway-move-refused", "gateway-move-failed"] as const;

export type PlacementAlertKind = (typeof PLACEMENT_ALERT_KINDS)[number];

export interface PlacementGuardReason {
    code: string;
    service: string | null;
    message: string;
    details?: Record<string, unknown>;
}

export interface PlacementMarker {
    service: string;
    value: string;
    raw: string | null;
    source: string;
    movable: boolean;
}

export interface PlacementVolume {
    service: string;
    kind: string;
    source: string | null;
    target: string | null;
    stateful: boolean;
}

export interface PlacementServiceEligibility {
    service: string;
    eligible: boolean;
    marker: PlacementMarker;
    volumes: PlacementVolume[];
    reasons: PlacementGuardReason[];
}

export interface PlacementGuard {
    eligible: boolean;
    reasons: PlacementGuardReason[];
    services: PlacementServiceEligibility[];
    marker: {
        stack: { value: string; raw: string | null };
        services: PlacementMarker[];
        issues: { code: string; scope: string; service: string | null; field: string; value: string; message: string }[];
    };
}

export interface PlacementHealthFact {
    replicas: number;
    alternativeHealthyTargets: number;
}

export interface PlacementThresholdFact {
    metric: string;
    value: number;
    limit: number;
    passed: boolean;
    details?: Record<string, number>;
}

export interface PlacementRouteImpact {
    id: string;
    role: string;
    kind: string;
    ingressMode: string;
    hostnames: string[];
    listenPort: number | null;
    tlsMode: string;
    enabled: boolean;
    moved: boolean;
}

export interface PlacementRouteImpactSummary {
    gatewayAware: boolean;
    routes: PlacementRouteImpact[];
    movedRouteIds: string[];
    retractedOnSource: boolean;
    announcedFromTarget: boolean;
}

export interface PlacementCandidateReason {
    code: string;
    message: string;
    details?: Record<string, unknown>;
}

export interface PlacementCandidateFacts {
    inventoryComplete: boolean;
    cpus: number | null;
    load1: number | null;
    cpuLoadPerCore: number | null;
    totalMemBytes: number | null;
    freeMemBytes: number | null;
    memoryUsedPercent: number | null;
    diskFreePercent: number | null;
    stacks: number | null;
    runningStacks: number | null;
    version: string | null;
    scopes: string[];
    capabilities: string[];
    thresholds: PlacementThresholdFact[];
    targetHasStack: boolean | null;
    gateway: { checked: boolean; enabled: boolean | null; routeConflict: boolean | null; error: string | null } | null;
    portConflicts: unknown[];
    ingressConflicts: unknown[];
}

export interface PlacementCandidate {
    nodeId: string;
    name: string;
    eligible: boolean;
    rank: number | null;
    score: number | null;
    reasons: PlacementCandidateReason[];
    facts: PlacementCandidateFacts;
    warnings: string[];
}

export interface PlacementRefusalReason {
    code: string;
    message: string;
    details?: Record<string, unknown>;
}

export interface GatewayPlacementPlan {
    stackName: string;
    settings: OpsPlacementConfig;
    settingsValid: boolean;
    enabled: boolean;
    source: {
        nodeId: string;
        name: string;
        health: Record<string, PlacementHealthFact>;
        guard: PlacementGuard;
    };
    routeImpact: PlacementRouteImpactSummary;
    candidates: PlacementCandidate[];
    selected: { nodeId: string; name: string; score: number; rank: number } | null;
    executable: boolean;
    refusalReasons: PlacementRefusalReason[];
    warnings: string[];
}

export interface GatewayPlacementPreviewRes extends BaseRes {
    placement?: GatewayPlacementPlan;
}

export interface GatewayPlacementExecuteRes extends BaseRes {
    code?: string;
    reasons?: PlacementRefusalReason[];
    rollback?: string;
    stackName?: string;
    source?: { nodeId: string; name: string };
    target?: { nodeId: string; name: string; score: number; rank: number };
    placement?: GatewayPlacementPlan;
    move?: { stackName?: string; source?: string; target?: string; mode?: "v2" | "legacy" };
    auditRunId?: number | null;
}

export interface GatewayPlacementErrorRes extends BaseRes {
    code?: string;
    reasons?: PlacementRefusalReason[];
    rollback?: string;
    auditRunId?: number | null;
}

export interface PlacementFormValues {
    enabled: boolean;
    maxCpuLoadPerCore: string;
    maxMemoryUsedPercent: string;
    minDiskFreePercent: string;
    maxStacks: string;
    maxRunningStacks: string;
    autoEnabled: boolean;
    autoIntervalMinutes: string;
    autoCooldownMinutes: string;
    autoMaxMovesPerRun: string;
}

export type PlacementField = Exclude<keyof PlacementFormValues, "enabled" | "autoEnabled">;

export interface PlacementFormValidation {
    values: OpsPlacementConfig | null;
    errors: Partial<Record<PlacementField, string>>;
}

export interface PlacementPreviewSummary {
    status: "executable" | "blocked" | "disabled";
    selected: { nodeId: string; name: string; score: number; rank: number } | null;
    guardEligible: boolean;
    refusalCodes: string[];
    candidateCount: number;
    eligibleCount: number;
    routeCount: number;
    warningCount: number;
}

export interface PlacementHealthRow {
    service: string;
    replicas: number | null;
    alternativeHealthyTargets: number | null;
}

export interface PlacementErrorView {
    titleKey: string;
    rollback: string | null;
    reasons: PlacementRefusalReason[];
    auditRunId: number | null;
}

export interface PlacementRunDetailSummary {
    outcome: string | null;
    trigger: string | null;
    automatic: boolean;
    targetNodeId: string | null;
    targetName: string | null;
    error: string | null;
    rollback: string | null;
    refusalCodes: string[];
    truncated: boolean;
    raw: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
    return typeof value === "string" ? value : fallback;
}

function asText(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function asFinite(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableFinite(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asNullableInteger(value: unknown): number | null {
    return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Default form values from stored placement settings. */
export function placementConfigToForm(config: OpsPlacementConfig | null | undefined): PlacementFormValues {
    const source = config ?? OPS_PLACEMENT_DEFAULTS;
    const auto = source.auto ?? OPS_PLACEMENT_DEFAULTS.auto;
    return {
        enabled: source.enabled === true,
        maxCpuLoadPerCore: String(source.maxCpuLoadPerCore),
        maxMemoryUsedPercent: String(source.maxMemoryUsedPercent),
        minDiskFreePercent: String(source.minDiskFreePercent),
        maxStacks: String(source.maxStacks),
        maxRunningStacks: String(source.maxRunningStacks),
        autoEnabled: auto.enabled === true,
        autoIntervalMinutes: String(auto.intervalMinutes),
        autoCooldownMinutes: String(auto.cooldownMinutes),
        autoMaxMovesPerRun: String(auto.maxMovesPerRun),
    };
}

function parseDecimal(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : null;
}

function parseInteger(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    return Number.isFinite(value) && Number.isInteger(value) ? value : null;
}

/**
 * Validate the placement settings form with the same bounds the server enforces.
 * Error values are field keys; the component shows `ops.placement.errors.<field>`.
 */
export function validatePlacementForm(form: PlacementFormValues): PlacementFormValidation {
    const errors: Partial<Record<PlacementField, string>> = {};
    const cpu = parseDecimal(form.maxCpuLoadPerCore);
    if (cpu === null || cpu <= 0 || cpu > 100) {
        errors.maxCpuLoadPerCore = "maxCpuLoadPerCore";
    }
    const memory = parseDecimal(form.maxMemoryUsedPercent);
    if (memory === null || memory < 0 || memory > 100) {
        errors.maxMemoryUsedPercent = "maxMemoryUsedPercent";
    }
    const disk = parseDecimal(form.minDiskFreePercent);
    if (disk === null || disk < 0 || disk > 100) {
        errors.minDiskFreePercent = "minDiskFreePercent";
    }
    const stacks = parseInteger(form.maxStacks);
    if (stacks === null || stacks < 1 || stacks > 1_000_000) {
        errors.maxStacks = "maxStacks";
    }
    const running = parseInteger(form.maxRunningStacks);
    if (running === null || running < 0 || running > 1_000_000) {
        errors.maxRunningStacks = "maxRunningStacks";
    }
    const autoInterval = parseInteger(form.autoIntervalMinutes);
    if (
        autoInterval === null ||
        autoInterval < OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES ||
        autoInterval > OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES
    ) {
        errors.autoIntervalMinutes = "autoIntervalMinutes";
    }
    const autoCooldown = parseInteger(form.autoCooldownMinutes);
    if (
        autoCooldown === null ||
        autoCooldown < OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES ||
        autoCooldown > OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES
    ) {
        errors.autoCooldownMinutes = "autoCooldownMinutes";
    }
    const autoMaxMoves = parseInteger(form.autoMaxMovesPerRun);
    if (
        autoMaxMoves === null ||
        autoMaxMoves < OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN ||
        autoMaxMoves > OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN
    ) {
        errors.autoMaxMovesPerRun = "autoMaxMovesPerRun";
    }
    if (
        Object.keys(errors).length > 0 ||
        cpu === null ||
        memory === null ||
        disk === null ||
        stacks === null ||
        running === null ||
        autoInterval === null ||
        autoCooldown === null ||
        autoMaxMoves === null
    ) {
        return { values: null, errors };
    }
    return {
        values: {
            enabled: form.enabled === true,
            maxCpuLoadPerCore: cpu,
            maxMemoryUsedPercent: memory,
            minDiskFreePercent: disk,
            maxStacks: stacks,
            maxRunningStacks: running,
            auto: {
                enabled: form.autoEnabled === true,
                intervalMinutes: autoInterval,
                cooldownMinutes: autoCooldown,
                maxMovesPerRun: autoMaxMoves,
            },
        },
        errors,
    };
}

function normalizeGuardReason(raw: Record<string, unknown>): PlacementGuardReason {
    return {
        code: asString(raw.code, "unknown"),
        service: asText(raw.service),
        message: asString(raw.message, asString(raw.code, "unknown")),
        ...(isRecord(raw.details) ? { details: raw.details } : {}),
    };
}

function normalizeMarker(raw: unknown, fallbackService = ""): PlacementMarker {
    const record = isRecord(raw) ? raw : {};
    return {
        service: asString(record.service, fallbackService),
        value: asString(record.value, "unmarked"),
        raw: asText(record.raw),
        source: asString(record.source, "none"),
        movable: record.movable === true,
    };
}

function normalizeGuard(raw: unknown): PlacementGuard {
    const record = isRecord(raw) ? raw : {};
    const markerRecord = isRecord(record.marker) ? record.marker : {};
    const stackMarker = isRecord(markerRecord.stack) ? markerRecord.stack : {};
    const services = asRecordArray(record.services).map((entry) => ({
        service: asString(entry.service, ""),
        eligible: entry.eligible === true,
        marker: normalizeMarker(entry.marker, asString(entry.service, "")),
        volumes: asRecordArray(entry.volumes).map((volume) => ({
            service: asString(volume.service, ""),
            kind: asString(volume.kind, "unknown"),
            source: asText(volume.source),
            target: asText(volume.target),
            stateful: volume.stateful === true,
        })),
        reasons: asRecordArray(entry.reasons).map(normalizeGuardReason),
    }));
    return {
        eligible: record.eligible === true,
        reasons: asRecordArray(record.reasons).map(normalizeGuardReason),
        services,
        marker: {
            stack: {
                value: asString(stackMarker.value, "unmarked"),
                raw: asText(stackMarker.raw),
            },
            services: asRecordArray(markerRecord.services).map((entry) => normalizeMarker(entry, asString(entry.service, ""))),
            issues: asRecordArray(markerRecord.issues).map((issue) => ({
                code: asString(issue.code, ""),
                scope: asString(issue.scope, ""),
                service: asText(issue.service),
                field: asString(issue.field, ""),
                value: asString(issue.value, ""),
                message: asString(issue.message, ""),
            })),
        },
    };
}

function normalizeHealth(raw: unknown): Record<string, PlacementHealthFact> {
    const result: Record<string, PlacementHealthFact> = {};
    if (!isRecord(raw)) {
        return result;
    }
    for (const [service, value] of Object.entries(raw)) {
        if (!isRecord(value)) {
            continue;
        }
        result[service] = {
            replicas: asFinite(value.replicas, 0),
            alternativeHealthyTargets: asFinite(value.alternativeHealthyTargets, 0),
        };
    }
    return result;
}

function normalizeRouteImpact(raw: unknown): PlacementRouteImpactSummary {
    const record = isRecord(raw) ? raw : {};
    return {
        gatewayAware: record.gatewayAware === true,
        routes: asRecordArray(record.routes).map((route) => ({
            id: asString(route.id, ""),
            role: asString(route.role, "local"),
            kind: asString(route.kind, "stack"),
            ingressMode: asString(route.ingressMode, "hostname"),
            hostnames: asStringArray(route.hostnames),
            listenPort: asNullableInteger(route.listenPort),
            tlsMode: asString(route.tlsMode, ""),
            enabled: route.enabled === true,
            moved: route.moved === true,
        })),
        movedRouteIds: asStringArray(record.movedRouteIds),
        retractedOnSource: record.retractedOnSource === true,
        announcedFromTarget: record.announcedFromTarget === true,
    };
}

function normalizeThresholdFact(raw: Record<string, unknown>): PlacementThresholdFact {
    return {
        metric: asString(raw.metric, "unknown"),
        value: asFinite(raw.value, 0),
        limit: asFinite(raw.limit, 0),
        passed: raw.passed === true,
        ...(isRecord(raw.details) ? { details: raw.details as Record<string, number> } : {}),
    };
}

function normalizeCandidateReason(raw: Record<string, unknown>): PlacementCandidateReason {
    return {
        code: asString(raw.code, "unknown"),
        message: asString(raw.message, asString(raw.code, "unknown")),
        ...(isRecord(raw.details) ? { details: raw.details } : {}),
    };
}

function normalizeCandidate(raw: Record<string, unknown>): PlacementCandidate {
    const facts = isRecord(raw.facts) ? raw.facts : {};
    const gateway = isRecord(facts.gateway)
        ? {
              checked: facts.gateway.checked === true,
              enabled: typeof facts.gateway.enabled === "boolean" ? facts.gateway.enabled : null,
              routeConflict: typeof facts.gateway.routeConflict === "boolean" ? facts.gateway.routeConflict : null,
              error: asText(facts.gateway.error),
          }
        : null;
    return {
        nodeId: asString(raw.nodeId, ""),
        name: asString(raw.name, asString(raw.nodeId, "")),
        eligible: raw.eligible === true,
        rank: asNullableInteger(raw.rank),
        score: asNullableFinite(raw.score),
        reasons: asRecordArray(raw.reasons).map(normalizeCandidateReason),
        warnings: asStringArray(raw.warnings),
        facts: {
            inventoryComplete: facts.inventoryComplete === true,
            cpus: asNullableFinite(facts.cpus),
            load1: asNullableFinite(facts.load1),
            cpuLoadPerCore: asNullableFinite(facts.cpuLoadPerCore),
            totalMemBytes: asNullableFinite(facts.totalMemBytes),
            freeMemBytes: asNullableFinite(facts.freeMemBytes),
            memoryUsedPercent: asNullableFinite(facts.memoryUsedPercent),
            diskFreePercent: asNullableFinite(facts.diskFreePercent),
            stacks: asNullableInteger(facts.stacks),
            runningStacks: asNullableInteger(facts.runningStacks),
            version: asText(facts.version),
            scopes: asStringArray(facts.scopes),
            capabilities: asStringArray(facts.capabilities),
            thresholds: asRecordArray(facts.thresholds).map(normalizeThresholdFact),
            targetHasStack: typeof facts.targetHasStack === "boolean" ? facts.targetHasStack : null,
            gateway,
            portConflicts: Array.isArray(facts.portConflicts) ? facts.portConflicts : [],
            ingressConflicts: Array.isArray(facts.ingressConflicts) ? facts.ingressConflicts : [],
        },
    };
}

function normalizePlacementSettings(raw: unknown): OpsPlacementConfig {
    const record = isRecord(raw) ? raw : {};
    const autoRaw = isRecord(record.auto) ? record.auto : {};
    return {
        enabled: record.enabled === true,
        maxCpuLoadPerCore: asFinite(record.maxCpuLoadPerCore, OPS_PLACEMENT_DEFAULTS.maxCpuLoadPerCore),
        maxMemoryUsedPercent: asFinite(record.maxMemoryUsedPercent, OPS_PLACEMENT_DEFAULTS.maxMemoryUsedPercent),
        minDiskFreePercent: asFinite(record.minDiskFreePercent, OPS_PLACEMENT_DEFAULTS.minDiskFreePercent),
        maxStacks: asFinite(record.maxStacks, OPS_PLACEMENT_DEFAULTS.maxStacks),
        maxRunningStacks: asFinite(record.maxRunningStacks, OPS_PLACEMENT_DEFAULTS.maxRunningStacks),
        auto: {
            enabled: autoRaw.enabled === true,
            intervalMinutes: asFinite(autoRaw.intervalMinutes, OPS_PLACEMENT_DEFAULTS.auto.intervalMinutes),
            cooldownMinutes: asFinite(autoRaw.cooldownMinutes, OPS_PLACEMENT_DEFAULTS.auto.cooldownMinutes),
            maxMovesPerRun: asFinite(autoRaw.maxMovesPerRun, OPS_PLACEMENT_DEFAULTS.auto.maxMovesPerRun),
        },
    };
}

/** Tolerate missing optional fields in a placement plan; returns null only for a non-object payload. */
export function normalizePlacementPlan(raw: unknown): GatewayPlacementPlan | null {
    if (!isRecord(raw)) {
        return null;
    }
    const source = isRecord(raw.source) ? raw.source : {};
    const selected = isRecord(raw.selected)
        ? {
              nodeId: asString(raw.selected.nodeId, ""),
              name: asString(raw.selected.name, asString(raw.selected.nodeId, "")),
              score: asFinite(raw.selected.score, 0),
              rank: asFinite(raw.selected.rank, 0),
          }
        : null;
    return {
        stackName: asString(raw.stackName, ""),
        settings: normalizePlacementSettings(raw.settings),
        settingsValid: raw.settingsValid !== false,
        enabled: raw.enabled === true,
        source: {
            nodeId: asString(source.nodeId, ""),
            name: asString(source.name, asString(source.nodeId, "")),
            health: normalizeHealth(source.health),
            guard: normalizeGuard(source.guard),
        },
        routeImpact: normalizeRouteImpact(raw.routeImpact),
        candidates: asRecordArray(raw.candidates).map(normalizeCandidate),
        selected,
        executable: raw.executable === true,
        refusalReasons: asRecordArray(raw.refusalReasons).map((reason) => ({
            code: asString(reason.code, "unknown"),
            message: asString(reason.message, asString(reason.code, "unknown")),
            ...(isRecord(reason.details) ? { details: reason.details } : {}),
        })),
        warnings: asStringArray(raw.warnings),
    };
}

/** Read-only placement preview for a local stack (admin-only WS event). */
export async function previewGatewayPlacement(stackName: string): Promise<GatewayPlacementPreviewRes> {
    const res = await withOpsTimeout(
        emitTopAck<GatewayPlacementPreviewRes>("previewGatewayPlacement", { stackName }),
        PLACEMENT_PREVIEW_TIMEOUT_MS,
        "ops.placement.errors.previewFailed",
    );
    if (!res.ok) {
        return res;
    }
    const placement = normalizePlacementPlan(res.placement);
    if (!placement) {
        return { ok: false, msg: "ops.placement.errors.previewFailed", msgi18n: true };
    }
    return { ...res, placement };
}

/** Execute placement for a local stack; the server records an audit run for every outcome. */
export async function executeGatewayPlacement(stackName: string): Promise<GatewayPlacementExecuteRes> {
    const raw = await withOpsTimeout(
        emitTopAck<GatewayPlacementExecuteRes>("executeGatewayPlacement", { stackName }),
        PLACEMENT_EXECUTE_TIMEOUT_MS,
        "ops.placement.errors.executeFailed",
    );
    if (!raw.ok) {
        return raw;
    }
    const placement = normalizePlacementPlan(raw.placement);
    if (!placement) {
        return { ok: false, msg: "ops.placement.errors.executeFailed", msgi18n: true };
    }
    return {
        ...raw,
        stackName: asString(raw.stackName, stackName),
        placement,
        auditRunId: typeof raw.auditRunId === "number" ? raw.auditRunId : null,
    };
}

/** Human-readable summary data for the preview header. */
export function placementPreviewSummary(plan: GatewayPlacementPlan): PlacementPreviewSummary {
    const status: PlacementPreviewSummary["status"] = !plan.enabled ? "disabled" : plan.executable ? "executable" : "blocked";
    return {
        status,
        selected: plan.selected,
        guardEligible: plan.source.guard.eligible,
        refusalCodes: plan.refusalReasons.map((reason) => reason.code),
        candidateCount: plan.candidates.length,
        eligibleCount: plan.candidates.filter((candidate) => candidate.eligible).length,
        routeCount: plan.routeImpact.routes.length,
        warningCount: plan.warnings.length,
    };
}

/** Eligible candidates ranked by rank; excluded candidates follow alphabetically by name. */
export function sortPlacementCandidates(candidates: PlacementCandidate[]): PlacementCandidate[] {
    return [...candidates].sort((a, b) => {
        if (a.eligible !== b.eligible) {
            return a.eligible ? -1 : 1;
        }
        if (a.eligible && b.eligible) {
            const rankA = a.rank ?? Number.MAX_SAFE_INTEGER;
            const rankB = b.rank ?? Number.MAX_SAFE_INTEGER;
            if (rankA !== rankB) {
                return rankA - rankB;
            }
        }
        return a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId);
    });
}

/** One row per service showing the live facts the guard evaluates; missing entries stay null. */
export function placementHealthRows(plan: GatewayPlacementPlan): PlacementHealthRow[] {
    const services = plan.source.guard.services;
    const names = services.length > 0 ? services.map((service) => service.service) : Object.keys(plan.source.health);
    return names.map((service) => {
        const fact = plan.source.health[service];
        return {
            service,
            replicas: fact ? fact.replicas : null,
            alternativeHealthyTargets: fact ? fact.alternativeHealthyTargets : null,
        };
    });
}

export function placementMetricLabelKey(metric: string): string {
    switch (metric) {
        case "cpu-load-per-core":
            return "ops.placement.thresholds.cpu";
        case "memory-used-percent":
            return "ops.placement.thresholds.memory";
        case "disk-free-percent":
            return "ops.placement.thresholds.disk";
        case "stacks":
            return "ops.placement.thresholds.stacks";
        case "running-stacks":
            return "ops.placement.thresholds.runningStacks";
        default:
            return "ops.placement.thresholds.other";
    }
}

export function formatPlacementMetricValue(metric: string, value: number): string {
    if (!Number.isFinite(value)) {
        return "—";
    }
    if (metric === "cpu-load-per-core") {
        return value.toFixed(2);
    }
    if (metric === "memory-used-percent" || metric === "disk-free-percent") {
        return (Math.round(value * 10) / 10).toString() + "%";
    }
    return String(value);
}

export function formatPlacementScore(score: number | null): string {
    if (score === null || !Number.isFinite(score)) {
        return "—";
    }
    return score.toFixed(3);
}

/**
 * View model for a failed/refused placement execute reply. Refusals and busy errors
 * never ran a move and therefore never show a rollback; failed moves prefer the
 * server-provided rollback summary and only fall back to message classification for
 * older servers. The audit run id is surfaced for every execute outcome when present.
 */
export function placementErrorView(res: GatewayPlacementErrorRes): PlacementErrorView {
    const code = typeof res.code === "string" ? res.code : "";
    const titleKey =
        code === "placement-refused"
            ? "ops.placement.executeRefusedTitle"
            : code === "busy"
              ? "ops.placement.executeBusyTitle"
              : "ops.placement.executeFailedTitle";
    let rollback: string | null = null;
    if (code === "placement-failed") {
        if (typeof res.rollback === "string" && res.rollback.length > 0) {
            rollback = res.rollback;
        } else if (typeof res.msg === "string" && res.msg.length > 0) {
            rollback = placementRollbackFromMessage(res.msg);
        }
    }
    return {
        titleKey,
        rollback,
        reasons: Array.isArray(res.reasons) ? res.reasons : [],
        auditRunId: typeof res.auditRunId === "number" ? res.auditRunId : null,
    };
}

/** Settings save is blocked while another save or placement execution is running. */
export function placementFormBusy(state: { disabled: boolean; saving: boolean; executing: boolean }): boolean {
    return state.disabled || state.saving || state.executing;
}

/** Mirror the server's rollback summary classification for move/placement errors. */
export function placementRollbackFromMessage(message: string): "restored" | "rollback-failed" | "uncertain" | "reported-in-error" {
    if (/rollback also failed/i.test(message)) {
        return "rollback-failed";
    }
    if (/target state is uncertain|check the target/i.test(message)) {
        return "uncertain";
    }
    if (/restored|restarted/i.test(message)) {
        return "restored";
    }
    return "reported-in-error";
}

/** Translation key for a rollback summary value, or null for an unknown value. */
export function placementRollbackKey(value: string): string | null {
    if (value === "restored" || value === "rollback-failed" || value === "uncertain" || value === "reported-in-error") {
        return "ops.placement.rollback." + value;
    }
    return null;
}

/** Parse the bounded JSON audit detail recorded with a placement run. */
export function placementRunDetailSummary(detail: string | null | undefined): PlacementRunDetailSummary {
    const raw = typeof detail === "string" && detail.length > 0 ? detail : null;
    const empty: PlacementRunDetailSummary = {
        outcome: null,
        trigger: null,
        automatic: false,
        targetNodeId: null,
        targetName: null,
        error: null,
        rollback: null,
        refusalCodes: [],
        truncated: false,
        raw,
    };
    if (!raw) {
        return empty;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return empty;
    }
    if (!isRecord(parsed)) {
        return empty;
    }
    const target = isRecord(parsed.target) ? parsed.target : isRecord(parsed.selected) ? parsed.selected : {};
    const refusalCodes = asRecordArray(parsed.refusalReasons)
        .map((reason) => asText(reason.code))
        .filter((code): code is string => code !== null);
    return {
        outcome: asText(parsed.outcome),
        trigger: asText(parsed.trigger),
        automatic: parsed.trigger === "automatic",
        targetNodeId: asText(target.nodeId),
        targetName: asText(target.name),
        error: asText(parsed.error),
        rollback: asText(parsed.rollback),
        refusalCodes,
        truncated: parsed.truncated === true,
        raw,
    };
}
