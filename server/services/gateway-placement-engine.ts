import {
    findIngressConflicts,
    findPortConflicts,
    type IngressConflict,
    type PortBinding,
    type PortConflict,
    type PortIngressEntry,
    type PortInventoryEntry,
    type PortInventoryWarning,
} from "../../common/ports";
import type { GatewayPlacementEligibility, GatewayPlacementHealth, GatewayPlacementReason } from "../../common/gateway-placement";
import type { OpsInventoryNode, OpsPlacementConfig } from "./ops-types";

/** Peer/port inventory state used by the pure planner. */
export type GatewayPlacementInventoryStatus = "local" | "online" | "offline" | "unreachable" | "unsupported";

export type GatewayPlacementCandidateReasonCode =
    | "source-node"
    | "peer-offline"
    | "peer-unreachable"
    | "inventory-missing"
    | "inventory-incomplete"
    | "scope-missing"
    | "capability-move-v2"
    | "capability-gateway"
    | "capability-gateway-move"
    | "port-inventory-unsupported"
    | "port-inventory-unreachable"
    | "target-stack-exists"
    | "target-check-failed"
    | "gateway-status-failed"
    | "gateway-disabled"
    | "gateway-route-conflict"
    | "permission-denied"
    | "threshold-cpu"
    | "threshold-memory"
    | "threshold-disk"
    | "threshold-stacks"
    | "threshold-running-stacks"
    | "port-conflict"
    | "ingress-conflict";

export type GatewayPlacementRefusalCode =
    | "placement-disabled"
    | "invalid-settings"
    | "guard-ineligible"
    | "no-eligible-candidate"
    | "stack-not-managed"
    | "stack-managed-by-impila"
    | "stack-operation-running"
    | "source-port-inventory-unavailable";

export interface GatewayPlacementCandidateReason {
    code: GatewayPlacementCandidateReasonCode;
    message: string;
    details?: Record<string, unknown>;
}

export interface GatewayPlacementRefusalReason {
    code: GatewayPlacementRefusalCode;
    message: string;
    details?: Record<string, unknown>;
}

export interface GatewayPlacementRouteImpact {
    id: string;
    role: "local" | "backend" | "entry";
    kind: "stack" | "endpoint";
    ingressMode: "hostname" | "port";
    hostnames: string[];
    listenPort: number | null;
    tlsMode: string;
    enabled: boolean;
    /** True for local/backend routes retracted on the source and re-created on the target. */
    moved: boolean;
}

export interface GatewayPlacementSourceFacts {
    nodeId: string;
    name: string;
    guard: GatewayPlacementEligibility;
    health: Record<string, GatewayPlacementHealth>;
    routes: GatewayPlacementRouteImpact[];
    gatewayAware: boolean;
    warnings: string[];
}

export interface GatewayPlacementSourcePortFacts {
    bindings: PortBinding[];
    ingress: PortIngressEntry[];
    warnings: PortInventoryWarning[];
    error: string | null;
}

export interface GatewayPlacementTargetGatewayFacts {
    checked: boolean;
    enabled: boolean | null;
    routeConflict: boolean | null;
    error: string | null;
}

export interface GatewayPlacementCandidateInput {
    nodeId: string;
    name: string;
    online: boolean;
    inventory: OpsInventoryNode | null;
    scopes: string[];
    capabilities: string[];
    supportsMoveV2: boolean;
    supportsGateway: boolean;
    supportsGatewayMove: boolean;
    supportsPortInventory: boolean;
    portInventory: {
        status: GatewayPlacementInventoryStatus;
        entries: PortInventoryEntry[];
        warnings: PortInventoryWarning[];
        ingress: PortIngressEntry[];
        error: string | null;
    };
    targetHasStack: boolean | null;
    targetCheckError: string | null;
    gateway: GatewayPlacementTargetGatewayFacts | null;
    canCreateStack: boolean;
    permissionError: string | null;
    warnings: string[];
}

export interface GatewayPlacementThresholdFact {
    metric: "cpu-load-per-core" | "memory-used-percent" | "disk-free-percent" | "stacks" | "running-stacks";
    value: number;
    limit: number;
    passed: boolean;
    details: Record<string, number>;
}

export interface GatewayPlacementCandidateFacts {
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
    portConflicts: PortConflict[];
    ingressConflicts: IngressConflict[];
    portWarnings: PortInventoryWarning[];
    thresholds: GatewayPlacementThresholdFact[];
    targetHasStack: boolean | null;
    gateway: GatewayPlacementTargetGatewayFacts | null;
}

export interface GatewayPlacementCandidate {
    nodeId: string;
    name: string;
    eligible: boolean;
    /** 1-based rank among eligible candidates; null when excluded. */
    rank: number | null;
    /** Lower is better; deterministic weighted pressure rounded to 6 decimals. */
    score: number | null;
    reasons: GatewayPlacementCandidateReason[];
    facts: GatewayPlacementCandidateFacts;
    warnings: string[];
}

export interface GatewayPlacementRouteImpactSummary {
    gatewayAware: boolean;
    routes: GatewayPlacementRouteImpact[];
    movedRouteIds: string[];
    /** Enabled local/backend source routes are retracted (and drained) before the move. */
    retractedOnSource: boolean;
    /** Moved routes are health-gated and announced from the target after it starts. */
    announcedFromTarget: boolean;
}

export interface GatewayPlacementPlan {
    stackName: string;
    settings: OpsPlacementConfig;
    settingsValid: boolean;
    enabled: boolean;
    source: {
        nodeId: string;
        name: string;
        health: Record<string, GatewayPlacementHealth>;
        guard: GatewayPlacementEligibility;
    };
    routeImpact: GatewayPlacementRouteImpactSummary;
    candidates: GatewayPlacementCandidate[];
    selected: { nodeId: string; name: string; score: number; rank: number } | null;
    /** True only when placement is enabled, valid, the stack is eligible and a candidate was selected. */
    executable: boolean;
    refusalReasons: GatewayPlacementRefusalReason[];
    warnings: string[];
}

export interface GatewayPlacementPlanInput {
    stackName: string;
    settings: OpsPlacementConfig;
    source: GatewayPlacementSourceFacts;
    sourcePorts: GatewayPlacementSourcePortFacts;
    preflightReasons: GatewayPlacementRefusalReason[];
    candidates: GatewayPlacementCandidateInput[];
    warnings: string[];
}

/** Fixed pressure weights; lower weighted pressure is a better destination. */
export const PLACEMENT_PRESSURE_WEIGHTS = {
    cpu: 0.35,
    memory: 0.3,
    disk: 0.15,
    stacks: 0.1,
    runningStacks: 0.1,
} as const;

export const PLACEMENT_PEER_TIMEOUT_MS = 10_000;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
    return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
    return isFiniteNumber(value) && Number.isInteger(value) && value >= 1;
}

function round6(value: number): number {
    return Math.round(value * 1_000_000) / 1_000_000;
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

/** Validate effective placement settings; invalid settings fail closed. */
export function validatePlacementSettings(settings: OpsPlacementConfig): string[] {
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return ["placement must be an object"];
    }
    const errors: string[] = [];
    if (typeof settings.enabled !== "boolean") {
        errors.push("placement.enabled must be a boolean");
    }
    if (!isFiniteNumber(settings.maxCpuLoadPerCore) || settings.maxCpuLoadPerCore <= 0 || settings.maxCpuLoadPerCore > 100) {
        errors.push("placement.maxCpuLoadPerCore must be a number greater than 0 and at most 100");
    }
    if (!isFiniteNumber(settings.maxMemoryUsedPercent) || settings.maxMemoryUsedPercent < 0 || settings.maxMemoryUsedPercent > 100) {
        errors.push("placement.maxMemoryUsedPercent must be between 0 and 100");
    }
    if (!isFiniteNumber(settings.minDiskFreePercent) || settings.minDiskFreePercent < 0 || settings.minDiskFreePercent > 100) {
        errors.push("placement.minDiskFreePercent must be between 0 and 100");
    }
    if (!isPositiveInteger(settings.maxStacks) || settings.maxStacks > 1_000_000) {
        errors.push("placement.maxStacks must be an integer between 1 and 1000000");
    }
    if (!isNonNegativeInteger(settings.maxRunningStacks) || settings.maxRunningStacks > 1_000_000) {
        errors.push("placement.maxRunningStacks must be an integer between 0 and 1000000");
    }
    return errors;
}

function missingInventoryFields(node: OpsInventoryNode): string[] {
    const missing: string[] = [];
    if (!isFiniteNumber(node.cpus) || node.cpus <= 0) {
        missing.push("cpus");
    }
    if (!isFiniteNumber(node.load1) || node.load1 < 0) {
        missing.push("load1");
    }
    if (!isFiniteNumber(node.totalMemBytes) || node.totalMemBytes <= 0) {
        missing.push("totalMemBytes");
    }
    if (!isFiniteNumber(node.freeMemBytes) || node.freeMemBytes < 0) {
        missing.push("freeMemBytes");
    } else if (isFiniteNumber(node.totalMemBytes) && node.freeMemBytes > node.totalMemBytes) {
        missing.push("freeMemBytes");
    }
    if (!isNonNegativeInteger(node.stacks)) {
        missing.push("stacks");
    }
    if (!isNonNegativeInteger(node.runningStacks)) {
        missing.push("runningStacks");
    }
    if (!Array.isArray(node.disk) || node.disk.length === 0) {
        missing.push("disk");
    } else {
        let validDisks = true;
        for (const disk of node.disk) {
            if (
                !disk ||
                !isFiniteNumber(disk.totalBytes) ||
                disk.totalBytes <= 0 ||
                !isFiniteNumber(disk.freeBytes) ||
                disk.freeBytes < 0 ||
                disk.freeBytes > disk.totalBytes ||
                !isFiniteNumber(disk.usedPercent) ||
                disk.usedPercent < 0 ||
                disk.usedPercent > 100
            ) {
                validDisks = false;
                break;
            }
        }
        if (!validDisks) {
            missing.push("disk");
        }
    }
    return missing;
}

function diskFreePercent(node: OpsInventoryNode): number {
    let minimum = 100;
    for (const disk of node.disk) {
        const value = disk.totalBytes > 0 ? (disk.freeBytes / disk.totalBytes) * 100 : 100 - disk.usedPercent;
        if (value < minimum) {
            minimum = value;
        }
    }
    return Math.max(0, Math.min(100, minimum));
}

function computeThresholds(
    inventory: OpsInventoryNode,
    settings: OpsPlacementConfig,
): { facts: GatewayPlacementThresholdFact[]; cpuLoadPerCore: number; memoryUsedPercent: number; freeDiskPercent: number } {
    const cpuLoadPerCore = inventory.load1 / inventory.cpus;
    const memoryUsedPercent = ((inventory.totalMemBytes - inventory.freeMemBytes) / inventory.totalMemBytes) * 100;
    const freeDiskPercent = diskFreePercent(inventory);
    const projectedStacks = inventory.stacks + 1;
    const projectedRunningStacks = inventory.runningStacks + 1;
    const facts: GatewayPlacementThresholdFact[] = [
        {
            metric: "cpu-load-per-core",
            value: round6(cpuLoadPerCore),
            limit: settings.maxCpuLoadPerCore,
            passed: cpuLoadPerCore <= settings.maxCpuLoadPerCore,
            details: { load1: round6(inventory.load1), cpus: inventory.cpus },
        },
        {
            metric: "memory-used-percent",
            value: round2(memoryUsedPercent),
            limit: settings.maxMemoryUsedPercent,
            passed: memoryUsedPercent <= settings.maxMemoryUsedPercent,
            details: { totalMemBytes: inventory.totalMemBytes, freeMemBytes: inventory.freeMemBytes },
        },
        {
            metric: "disk-free-percent",
            value: round2(freeDiskPercent),
            limit: settings.minDiskFreePercent,
            passed: freeDiskPercent >= settings.minDiskFreePercent,
            details: { disks: inventory.disk.length },
        },
        {
            metric: "stacks",
            value: projectedStacks,
            limit: settings.maxStacks,
            passed: projectedStacks <= settings.maxStacks,
            details: { current: inventory.stacks, incoming: 1 },
        },
        {
            metric: "running-stacks",
            value: projectedRunningStacks,
            limit: settings.maxRunningStacks,
            passed: projectedRunningStacks <= settings.maxRunningStacks,
            details: { current: inventory.runningStacks, incoming: 1 },
        },
    ];
    return { facts, cpuLoadPerCore, memoryUsedPercent, freeDiskPercent };
}

function candidatePressure(
    inventory: OpsInventoryNode,
    settings: OpsPlacementConfig,
    cpuLoadPerCore: number,
    memoryUsedPercent: number,
    freeDiskPercent: number,
): number {
    return pressureFromMetrics(
        {
            cpuLoadPerCore,
            memoryUsedPercent,
            diskFreePercent: freeDiskPercent,
            stacks: inventory.stacks,
            runningStacks: inventory.runningStacks,
        },
        settings,
    );
}

export interface GatewayPlacementPressureMetrics {
    cpuLoadPerCore: number;
    memoryUsedPercent: number;
    diskFreePercent: number;
    stacks: number;
    runningStacks: number;
}

export interface GatewayPlacementNodePressure extends GatewayPlacementPressureMetrics {
    pressure: number;
    thresholds: GatewayPlacementThresholdFact[];
    /** Threshold facts that fail admission for an incoming stack on this node. */
    breachedThresholds: GatewayPlacementThresholdFact[];
}

function pressureFromMetrics(metrics: GatewayPlacementPressureMetrics, settings: OpsPlacementConfig): number {
    const cpu = Math.max(0, metrics.cpuLoadPerCore);
    const memory = Math.max(0, metrics.memoryUsedPercent) / 100;
    const disk = Math.max(0, 100 - metrics.diskFreePercent) / 100;
    const stacks = metrics.stacks / Math.max(1, settings.maxStacks);
    const running = metrics.runningStacks / Math.max(1, settings.maxRunningStacks);
    const score =
        PLACEMENT_PRESSURE_WEIGHTS.cpu * cpu +
        PLACEMENT_PRESSURE_WEIGHTS.memory * memory +
        PLACEMENT_PRESSURE_WEIGHTS.disk * disk +
        PLACEMENT_PRESSURE_WEIGHTS.stacks * stacks +
        PLACEMENT_PRESSURE_WEIGHTS.runningStacks * running;
    return round6(score);
}

/** Deterministic weighted pressure for arbitrary node metrics; lower is better. */
export function computeGatewayPlacementPressure(metrics: GatewayPlacementPressureMetrics, settings: OpsPlacementConfig): number {
    return pressureFromMetrics(metrics, settings);
}

/**
 * Evaluate a node's admission thresholds and weighted pressure from Ops
 * inventory. Returns null when inventory facts are missing or malformed so
 * callers fail closed instead of treating missing facts as zero load.
 */
export function evaluateGatewayPlacementNodePressure(
    inventory: OpsInventoryNode,
    settings: OpsPlacementConfig,
): GatewayPlacementNodePressure | null {
    if (missingInventoryFields(inventory).length > 0) {
        return null;
    }
    const computed = computeThresholds(inventory, settings);
    return {
        cpuLoadPerCore: round6(computed.cpuLoadPerCore),
        memoryUsedPercent: round2(computed.memoryUsedPercent),
        diskFreePercent: round2(computed.freeDiskPercent),
        stacks: inventory.stacks,
        runningStacks: inventory.runningStacks,
        pressure: pressureFromMetrics(
            {
                cpuLoadPerCore: computed.cpuLoadPerCore,
                memoryUsedPercent: computed.memoryUsedPercent,
                diskFreePercent: computed.freeDiskPercent,
                stacks: inventory.stacks,
                runningStacks: inventory.runningStacks,
            },
            settings,
        ),
        thresholds: computed.facts,
        breachedThresholds: computed.facts.filter((fact) => !fact.passed),
    };
}

function emptyFacts(candidate: GatewayPlacementCandidateInput): GatewayPlacementCandidateFacts {
    return {
        inventoryComplete: false,
        cpus: null,
        load1: null,
        cpuLoadPerCore: null,
        totalMemBytes: null,
        freeMemBytes: null,
        memoryUsedPercent: null,
        diskFreePercent: null,
        stacks: null,
        runningStacks: null,
        version: candidate.inventory?.version ?? null,
        scopes: [...candidate.scopes],
        capabilities: [...candidate.capabilities],
        portConflicts: [],
        ingressConflicts: [],
        portWarnings: [...candidate.portInventory.warnings],
        thresholds: [],
        targetHasStack: candidate.targetHasStack,
        gateway: candidate.gateway ? { ...candidate.gateway } : null,
    };
}

function evaluateCandidate(
    input: GatewayPlacementPlanInput,
    settings: OpsPlacementConfig,
    candidate: GatewayPlacementCandidateInput,
): GatewayPlacementCandidate {
    const reasons: GatewayPlacementCandidateReason[] = [];
    const facts = emptyFacts(candidate);
    const addReason = (code: GatewayPlacementCandidateReasonCode, message: string, details?: Record<string, unknown>) => {
        reasons.push(details ? { code, message, details } : { code, message });
    };

    if (candidate.nodeId === input.source.nodeId) {
        addReason("source-node", `Node '${candidate.name}' is the placement source and cannot be selected.`);
        return {
            nodeId: candidate.nodeId,
            name: candidate.name,
            eligible: false,
            rank: null,
            score: null,
            reasons,
            facts,
            warnings: [...candidate.warnings],
        };
    }

    const inventory = candidate.inventory;
    const status = inventory?.status;
    if (status === "unreachable") {
        addReason("peer-unreachable", `Node '${candidate.name}' advertised inventory but did not return usable facts.`);
        return {
            nodeId: candidate.nodeId,
            name: candidate.name,
            eligible: false,
            rank: null,
            score: null,
            reasons,
            facts,
            warnings: [...candidate.warnings],
        };
    }
    if (!candidate.online || status === "offline") {
        addReason("peer-offline", `Node '${candidate.name}' is offline.`);
        return {
            nodeId: candidate.nodeId,
            name: candidate.name,
            eligible: false,
            rank: null,
            score: null,
            reasons,
            facts,
            warnings: [...candidate.warnings],
        };
    }
    if (!inventory) {
        addReason("inventory-missing", `Node '${candidate.name}' returned no capacity inventory; missing facts fail closed.`);
        return {
            nodeId: candidate.nodeId,
            name: candidate.name,
            eligible: false,
            rank: null,
            score: null,
            reasons,
            facts,
            warnings: [...candidate.warnings],
        };
    }

    facts.version = inventory.version ?? null;
    const missing = missingInventoryFields(inventory);
    if (missing.length > 0) {
        addReason(
            "inventory-incomplete",
            `Node '${candidate.name}' is missing capacity inventory facts (${missing.join(", ")}); missing facts fail closed.`,
            { missing },
        );
    } else {
        facts.inventoryComplete = true;
        facts.cpus = inventory.cpus;
        facts.load1 = inventory.load1;
        facts.totalMemBytes = inventory.totalMemBytes;
        facts.freeMemBytes = inventory.freeMemBytes;
        facts.stacks = inventory.stacks;
        facts.runningStacks = inventory.runningStacks;
        const computed = computeThresholds(inventory, settings);
        facts.thresholds = computed.facts;
        facts.cpuLoadPerCore = round6(computed.cpuLoadPerCore);
        facts.memoryUsedPercent = round2(computed.memoryUsedPercent);
        facts.diskFreePercent = round2(computed.freeDiskPercent);
        if (computed.cpuLoadPerCore > settings.maxCpuLoadPerCore) {
            addReason(
                "threshold-cpu",
                `Node '${candidate.name}' CPU load per core ${round2(computed.cpuLoadPerCore)} exceeds the maximum ${settings.maxCpuLoadPerCore}.`,
                { value: round6(computed.cpuLoadPerCore), limit: settings.maxCpuLoadPerCore },
            );
        }
        if (computed.memoryUsedPercent > settings.maxMemoryUsedPercent) {
            addReason(
                "threshold-memory",
                `Node '${candidate.name}' memory usage ${round2(computed.memoryUsedPercent)}% exceeds the maximum ${settings.maxMemoryUsedPercent}%.`,
                { value: round2(computed.memoryUsedPercent), limit: settings.maxMemoryUsedPercent },
            );
        }
        if (computed.freeDiskPercent < settings.minDiskFreePercent) {
            addReason(
                "threshold-disk",
                `Node '${candidate.name}' minimum disk free space ${round2(computed.freeDiskPercent)}% is below the required ${settings.minDiskFreePercent}%.`,
                { value: round2(computed.freeDiskPercent), limit: settings.minDiskFreePercent },
            );
        }
        if (inventory.stacks + 1 > settings.maxStacks) {
            addReason(
                "threshold-stacks",
                `Node '${candidate.name}' would have ${inventory.stacks + 1} compose stacks, exceeding the maximum ${settings.maxStacks}.`,
                { value: inventory.stacks + 1, current: inventory.stacks, limit: settings.maxStacks },
            );
        }
        if (inventory.runningStacks + 1 > settings.maxRunningStacks) {
            addReason(
                "threshold-running-stacks",
                `Node '${candidate.name}' would have ${inventory.runningStacks + 1} running stacks/targets, exceeding the maximum ${settings.maxRunningStacks}.`,
                { value: inventory.runningStacks + 1, current: inventory.runningStacks, limit: settings.maxRunningStacks },
            );
        }
    }

    if (!candidate.scopes.includes("admin")) {
        addReason("scope-missing", `Node '${candidate.name}' does not grant the admin peer scope required for placement.`, {
            missing: ["admin"],
        });
    }
    if (!candidate.supportsMoveV2) {
        addReason("capability-move-v2", `Node '${candidate.name}' does not advertise move-v2; placement requires the snapshot move flow.`);
    }
    if (input.source.gatewayAware) {
        if (!candidate.supportsGateway) {
            addReason(
                "capability-gateway",
                `Node '${candidate.name}' does not advertise the managed gateway capability required to host the moved routes.`,
            );
        }
        if (!candidate.supportsGatewayMove) {
            addReason(
                "capability-gateway-move",
                `Node '${candidate.name}' does not advertise gateway-move-v1 required to activate the moved routes.`,
            );
        }
    }

    if (!candidate.supportsPortInventory) {
        addReason(
            "port-inventory-unsupported",
            `Node '${candidate.name}' does not support port-inventory-v1; port and ingress conflicts cannot be verified.`,
        );
    } else if (candidate.portInventory.status !== "online" || candidate.portInventory.error) {
        addReason(
            "port-inventory-unreachable",
            `Node '${candidate.name}' port inventory is unavailable (${candidate.portInventory.error ?? candidate.portInventory.status}); conflicts cannot be verified.`,
            { status: candidate.portInventory.status, ...(candidate.portInventory.error ? { error: candidate.portInventory.error } : {}) },
        );
    } else {
        const conflicts = findPortConflicts(input.sourcePorts.bindings, candidate.portInventory.entries, {
            excludeStack: input.stackName,
        });
        const ingressConflicts = findIngressConflicts(input.sourcePorts.ingress, candidate.portInventory.ingress, {
            excludeStack: input.stackName,
        });
        facts.portConflicts = conflicts;
        facts.ingressConflicts = ingressConflicts;
        if (conflicts.length > 0) {
            addReason(
                "port-conflict",
                `Node '${candidate.name}' has ${conflicts.length} host port conflict(s) with stack '${input.stackName}'.`,
                { conflicts },
            );
        }
        if (ingressConflicts.length > 0) {
            addReason(
                "ingress-conflict",
                `Node '${candidate.name}' has ${ingressConflicts.length} ingress hostname conflict(s) with stack '${input.stackName}'.`,
                { ingressConflicts },
            );
        }
    }

    if (candidate.supportsMoveV2) {
        if (candidate.targetCheckError) {
            addReason(
                "target-check-failed",
                `Node '${candidate.name}' target stack state could not be verified: ${candidate.targetCheckError}`,
                { error: candidate.targetCheckError },
            );
        } else if (candidate.targetHasStack === true) {
            addReason("target-stack-exists", `Node '${candidate.name}' already has a stack named '${input.stackName}'.`);
        } else if (candidate.targetHasStack !== false) {
            addReason(
                "target-check-failed",
                `Node '${candidate.name}' target stack state could not be verified; missing facts fail closed.`,
            );
        }
    }

    if (input.source.gatewayAware && candidate.supportsGateway && candidate.supportsGatewayMove) {
        const gateway = candidate.gateway;
        if (!gateway || !gateway.checked) {
            addReason("gateway-status-failed", `Node '${candidate.name}' gateway status could not be verified; missing facts fail closed.`);
        } else if (gateway.error) {
            addReason("gateway-status-failed", `Node '${candidate.name}' gateway status failed: ${gateway.error}`, {
                error: gateway.error,
            });
        } else if (gateway.enabled === false) {
            addReason("gateway-disabled", `Node '${candidate.name}' has the Impila gateway disabled.`);
        } else if (gateway.enabled !== true) {
            addReason(
                "gateway-status-failed",
                `Node '${candidate.name}' gateway enabled state could not be verified; missing facts fail closed.`,
            );
        } else if (gateway.routeConflict === true) {
            addReason("gateway-route-conflict", `Node '${candidate.name}' already has a gateway route for stack '${input.stackName}'.`);
        } else if (gateway.routeConflict === null) {
            addReason(
                "gateway-status-failed",
                `Node '${candidate.name}' gateway route state could not be verified; missing facts fail closed.`,
            );
        }
    }

    if (!candidate.canCreateStack) {
        addReason(
            "permission-denied",
            `You cannot create stack '${input.stackName}' on node '${candidate.name}'${candidate.permissionError ? ": " + candidate.permissionError : "."}`,
            candidate.permissionError ? { error: candidate.permissionError } : undefined,
        );
    }

    let eligible = reasons.length === 0;
    let score: number | null = null;
    if (eligible && facts.inventoryComplete) {
        score = candidatePressure(inventory, settings, facts.cpuLoadPerCore ?? 0, facts.memoryUsedPercent ?? 0, facts.diskFreePercent ?? 0);
    }
    if (reasons.length > 0) {
        eligible = false;
    }
    return {
        nodeId: candidate.nodeId,
        name: candidate.name,
        eligible,
        rank: null,
        score,
        reasons,
        facts,
        warnings: [...candidate.warnings],
    };
}

function compareNodeIds(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/** Pure placement planner: evaluate thresholds/conflicts and rank eligible destinations. */
export function planGatewayPlacement(input: GatewayPlacementPlanInput): GatewayPlacementPlan {
    const settings = input.settings;
    const settingsErrors = validatePlacementSettings(settings);
    const settingsValid = settingsErrors.length === 0;
    const source = input.source;
    const sourceWarnings = [
        ...source.warnings,
        ...input.warnings,
        ...input.sourcePorts.warnings.map((warning) => `Port inventory (${warning.stackName}): ${warning.message}`),
    ];
    const candidates = input.candidates.map((candidate) => evaluateCandidate(input, settings, candidate));
    const eligibleCandidates = candidates.filter((candidate) => candidate.eligible);
    eligibleCandidates.sort((left, right) => {
        const leftScore = left.score ?? 0;
        const rightScore = right.score ?? 0;
        if (leftScore !== rightScore) {
            return leftScore < rightScore ? -1 : 1;
        }
        return compareNodeIds(left.nodeId, right.nodeId);
    });
    eligibleCandidates.forEach((candidate, index) => {
        candidate.rank = index + 1;
    });
    const excludedCandidates = candidates.filter((candidate) => !candidate.eligible).sort((a, b) => compareNodeIds(a.nodeId, b.nodeId));
    const orderedCandidates = [...eligibleCandidates, ...excludedCandidates];
    const top = eligibleCandidates[0] ?? null;

    const refusalReasons: GatewayPlacementRefusalReason[] = [];
    if (!settingsValid) {
        refusalReasons.push({
            code: "invalid-settings",
            message: `Placement settings are invalid: ${settingsErrors.join("; ")}`,
            details: { errors: settingsErrors },
        });
    }
    if (settings.enabled !== true) {
        refusalReasons.push({
            code: "placement-disabled",
            message: "Placement is disabled in Ops settings; enable it before running a placement.",
        });
    }
    if (!source.guard.eligible) {
        const summary = source.guard.reasons.map((reason: GatewayPlacementReason) => reason.code).join(", ");
        refusalReasons.push({
            code: "guard-ineligible",
            message: `Stack '${input.stackName}' is not eligible for placement${summary ? ": " + summary : "."}`,
            details: { reasons: source.guard.reasons },
        });
    }
    for (const reason of input.preflightReasons) {
        refusalReasons.push(reason);
    }
    if (input.sourcePorts.error) {
        refusalReasons.push({
            code: "source-port-inventory-unavailable",
            message: `Source port inventory is unavailable: ${input.sourcePorts.error}`,
            details: { error: input.sourcePorts.error },
        });
    }
    if (eligibleCandidates.length === 0) {
        refusalReasons.push({
            code: "no-eligible-candidate",
            message: "No paired peer node satisfies the placement requirements.",
            details: { evaluated: candidates.length },
        });
    }

    const routeImpact: GatewayPlacementRouteImpactSummary = {
        gatewayAware: source.gatewayAware,
        routes: source.routes.map((route) => ({ ...route, hostnames: [...route.hostnames] })),
        movedRouteIds: source.routes.filter((route) => route.moved).map((route) => route.id),
        retractedOnSource: source.gatewayAware,
        announcedFromTarget: source.gatewayAware,
    };
    const selected = top && top.score !== null ? { nodeId: top.nodeId, name: top.name, score: top.score, rank: 1 } : null;
    const executable =
        settingsValid &&
        settings.enabled === true &&
        source.guard.eligible &&
        input.preflightReasons.length === 0 &&
        input.sourcePorts.error === null &&
        selected !== null;
    const warnings = Array.from(new Set(sourceWarnings));
    return {
        stackName: input.stackName,
        settings: { ...settings },
        settingsValid,
        enabled: settings.enabled === true,
        source: {
            nodeId: source.nodeId,
            name: source.name,
            health: { ...source.health },
            guard: source.guard,
        },
        routeImpact,
        candidates: orderedCandidates,
        selected,
        executable,
        refusalReasons,
        warnings,
    };
}
