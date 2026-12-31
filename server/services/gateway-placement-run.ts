import { evaluateGatewayPlacementAnalysis } from "../../common/gateway-placement";
import type { GatewayPlacementHealth } from "../../common/gateway-placement";
import type { PeerRow } from "../db/repositories";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { STACK_NAME_RE } from "./files";
import { analyzeGatewayPlacementCompose } from "./gateway-placement";
import {
    planGatewayPlacement,
    PLACEMENT_PEER_TIMEOUT_MS,
    type GatewayPlacementCandidateInput,
    type GatewayPlacementPlan,
    type GatewayPlacementRefusalReason,
    type GatewayPlacementRouteImpact,
    type GatewayPlacementSourcePortFacts,
    type GatewayPlacementTargetGatewayFacts,
} from "./gateway-placement-engine";
import { defaultOpsConfig, getOpsConfig } from "./ops-config";
import { getOpsInventory } from "./ops-inventory";
import { notifyPlacementIssue } from "./ops-alerts";
import { recordOpsRun } from "./ops-runs";
import type { OpsInventoryNode, OpsPlacementConfig, OpsRun } from "./ops-types";
import {
    PEER_CAPABILITY_GATEWAY,
    PEER_CAPABILITY_GATEWAY_MOVE,
    PEER_CAPABILITY_MOVE_V2,
    PEER_CAPABILITY_PORT_INVENTORY,
    parseStoredPeerCapabilities,
    parseStoredPeerScopes,
} from "./peers";
import { getNodePortInventory, portBindingFromEntry, redactHostPaths } from "./port-inventory";
import { acquireStackLocks } from "./stack-locks";
import { moveStack, StackMoveError, type MoveStackResult } from "./stack-move";
import type { TerminalSink } from "./terminals";

export const PLACEMENT_AUDIT_KIND = "placement";
const MAX_AUDIT_DETAIL_LENGTH = 4000;
const MAX_AUDIT_MESSAGE_LENGTH = 240;

interface AuditLimits {
    candidates: number;
    reasonsPerCandidate: number;
    guardReasons: number;
    refusalReasons: number;
    routes: number;
    routeIds: number;
    warnings: number;
    messageLength: number;
    includeCandidateFacts: boolean;
    includeThresholds: boolean;
}

/** Progressively stricter structural bounds so the serialized audit stays valid JSON under the length cap. */
const AUDIT_LIMITS: readonly AuditLimits[] = [
    {
        candidates: 16,
        reasonsPerCandidate: 8,
        guardReasons: 8,
        refusalReasons: 8,
        routes: 8,
        routeIds: 24,
        warnings: 8,
        messageLength: 240,
        includeCandidateFacts: true,
        includeThresholds: true,
    },
    {
        candidates: 8,
        reasonsPerCandidate: 5,
        guardReasons: 5,
        refusalReasons: 5,
        routes: 4,
        routeIds: 16,
        warnings: 4,
        messageLength: 160,
        includeCandidateFacts: true,
        includeThresholds: false,
    },
    {
        candidates: 4,
        reasonsPerCandidate: 3,
        guardReasons: 3,
        refusalReasons: 3,
        routes: 0,
        routeIds: 8,
        warnings: 2,
        messageLength: 120,
        includeCandidateFacts: false,
        includeThresholds: false,
    },
    {
        candidates: 0,
        reasonsPerCandidate: 1,
        guardReasons: 1,
        refusalReasons: 1,
        routes: 0,
        routeIds: 4,
        warnings: 0,
        messageLength: 96,
        includeCandidateFacts: false,
        includeThresholds: false,
    },
];

export class GatewayPlacementError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;

    constructor(code: string, message: string, details?: Record<string, unknown>) {
        super(message);
        this.name = "GatewayPlacementError";
        this.code = code;
        this.details = details;
    }
}

export interface GatewayPlacementInput {
    stackName?: unknown;
}

export interface GatewayPlacementExecutionResult {
    stackName: string;
    source: { nodeId: string; name: string };
    target: { nodeId: string; name: string; score: number; rank: number };
    placement: GatewayPlacementPlan;
    move: MoveStackResult;
    auditRunId: number | null;
}

/** A computed placement plan plus the local inventory facts it was planned from. */
export interface GatewayPlacementPlanningFacts {
    plan: GatewayPlacementPlan;
    localInventory: OpsInventoryNode | null;
}

export type GatewayPlacementTrigger = "manual" | "automatic";

export interface GatewayPlacementExecuteInternalOptions {
    trigger?: GatewayPlacementTrigger;
    /** Extra fail-closed check applied to the recomputed plan right before moving. */
    approve?: (facts: GatewayPlacementPlanningFacts) => boolean;
}

interface PeerCallOutcome {
    reply: Record<string, unknown> | null;
    error: string | null;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(reply: Record<string, unknown>): string {
    if (typeof reply.msg === "string" && reply.msg.length > 0) {
        return reply.msg;
    }
    if (typeof reply.message === "string" && reply.message.length > 0) {
        return reply.message;
    }
    return "Unexpected node response";
}

function safeMessage(error: unknown): string {
    return redactHostPaths(messageOf(error) || "Unknown error");
}

function clipAuditString(value: unknown, max: number): string {
    const text = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
    return text.length > max ? text.slice(0, Math.max(0, max - 3)) + "..." : text;
}

function clipAuditNullable(value: unknown, max: number): string | null {
    if (value === null || value === undefined) {
        return null;
    }
    return clipAuditString(value, max);
}

function safeAuditJson(value: unknown): string {
    try {
        return JSON.stringify(value) ?? '{"error":"unserializable detail"}';
    } catch {
        return '{"error":"unserializable detail"}';
    }
}

function boundAuditValue(value: unknown, max: number, depth = 0): unknown {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "string") {
        return clipAuditString(value, max);
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return value;
    }
    if (depth >= 2) {
        return clipAuditString(typeof value === "object" ? safeAuditJson(value) : String(value), max);
    }
    if (Array.isArray(value)) {
        return value.slice(0, 8).map((item) => boundAuditValue(item, max, depth + 1));
    }
    if (isRecord(value)) {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value).slice(0, 16)) {
            out[clipAuditString(key, 64)] = boundAuditValue(entry, max, depth + 1);
        }
        return out;
    }
    return clipAuditString(String(value), max);
}

function parseStackName(input: GatewayPlacementInput | undefined): string {
    const raw = input?.stackName;
    const stackName = typeof raw === "string" ? raw.trim() : "";
    if (!stackName || !STACK_NAME_RE.test(stackName)) {
        throw new GatewayPlacementError("validation", "Invalid stack name");
    }
    return stackName;
}

function callPeer(
    runtime: Runtime,
    endpoint: string,
    event: string,
    args: unknown[],
    timeoutMs = PLACEMENT_PEER_TIMEOUT_MS,
): Promise<PeerCallOutcome> {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve({ reply: null, error: `Timed out waiting for the ${event} response from node '${endpoint}'` });
        }, timeoutMs);
        timer.unref?.();
        const finish = (outcome: PeerCallOutcome) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(outcome);
        };
        try {
            runtime.peerManager.call(
                endpoint,
                event,
                args,
                (replyArgs: unknown[]) => {
                    const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                    if (isRecord(first)) {
                        finish({ reply: first, error: null });
                    } else {
                        finish({ reply: null, error: "Unexpected node response" });
                    }
                },
                timeoutMs,
            );
        } catch (error) {
            finish({ reply: null, error: safeMessage(error) });
        }
    });
}

interface SourceGatewayRoutes {
    routes: GatewayPlacementRouteImpact[];
    healthRoutes: ReturnType<Runtime["gateway"]["getEnabledStackRoutes"]>;
    gatewayAware: boolean;
    warnings: string[];
}

function readSourceGatewayRoutes(runtime: Runtime, stackName: string): SourceGatewayRoutes {
    const warnings: string[] = [];
    const routes: GatewayPlacementRouteImpact[] = [];
    let healthRoutes: ReturnType<Runtime["gateway"]["getEnabledStackRoutes"]> = [];
    const gateway = runtime.gateway;
    if (!gateway || typeof gateway.getEnabledStackRoutes !== "function") {
        warnings.push("Gateway service is unavailable; route impact and live health facts cannot be read.");
        return { routes, healthRoutes, gatewayAware: false, warnings };
    }
    let enabled: ReturnType<Runtime["gateway"]["getEnabledStackRoutes"]>;
    try {
        enabled = gateway.getEnabledStackRoutes(stackName);
    } catch (error) {
        warnings.push("Failed to read enabled gateway routes: " + safeMessage(error));
        return { routes, healthRoutes, gatewayAware: false, warnings };
    }
    for (const route of enabled) {
        const role = route.role === "backend" ? "backend" : route.role === "entry" ? "entry" : "local";
        const kind = route.kind === "endpoint" ? "endpoint" : "stack";
        const moved = kind === "stack" && (role === "local" || role === "backend");
        routes.push({
            id: route.id,
            role,
            kind,
            ingressMode: route.ingressMode === "port" ? "port" : "hostname",
            hostnames: Array.isArray(route.hostnames) ? [...route.hostnames] : [],
            listenPort: typeof route.listenPort === "number" ? route.listenPort : null,
            tlsMode: String(route.tlsMode),
            enabled: route.enabled !== false,
            moved,
        });
        if (moved) {
            healthRoutes.push(route);
        }
    }
    if (routes.some((route) => route.role === "entry")) {
        warnings.push("Enabled entry route(s) on this node are not moved by placement; they mirror remote backend announcements.");
    }
    return { routes, healthRoutes, gatewayAware: healthRoutes.length > 0, warnings };
}

function localNodeIdentity(runtime: Runtime): { nodeId: string; name: string } {
    try {
        const info = runtime.nodeIdentity.getLocalInfo();
        return { nodeId: info.nodeId, name: info.name };
    } catch {
        return { nodeId: "local", name: "Local" };
    }
}

async function collectCandidateFacts(
    runtime: Runtime,
    userId: number | null,
    peer: PeerRow,
    stackName: string,
    tags: string[],
    inventory: OpsInventoryNode | null,
    gatewayAware: boolean,
): Promise<GatewayPlacementCandidateInput> {
    const nodeId = peer.node_id;
    const name = typeof peer.name === "string" && peer.name.length > 0 ? peer.name : nodeId;
    const scopes = parseStoredPeerScopes(peer.scopes);
    const capabilities = parseStoredPeerCapabilities(peer.capabilities);
    const supportsMoveV2 = capabilities.includes(PEER_CAPABILITY_MOVE_V2);
    const supportsGateway = capabilities.includes(PEER_CAPABILITY_GATEWAY);
    const supportsGatewayMove = capabilities.includes(PEER_CAPABILITY_GATEWAY_MOVE);
    const supportsPortInventory = capabilities.includes(PEER_CAPABILITY_PORT_INVENTORY);
    let online = false;
    try {
        online = runtime.peerManager.getStatus(nodeId) === "online";
    } catch {
        online = false;
    }
    let portInventory: GatewayPlacementCandidateInput["portInventory"];
    try {
        const snapshot = await getNodePortInventory(runtime, nodeId, { fresh: true });
        portInventory = {
            status: snapshot.status,
            entries: snapshot.entries,
            warnings: snapshot.warnings,
            ingress: snapshot.ingress,
            error: null,
        };
    } catch (error) {
        portInventory = {
            status: "unreachable",
            entries: [],
            warnings: [],
            ingress: [],
            error: safeMessage(error),
        };
    }
    let canCreateStack = true;
    let permissionError: string | null = null;
    if (userId !== null) {
        try {
            runtime.authz.requireStackCreate(userId, nodeId, tags);
        } catch (error) {
            canCreateStack = false;
            permissionError = safeMessage(error);
        }
    }
    let targetHasStack: boolean | null = null;
    let targetCheckError: string | null = null;
    if (online && supportsMoveV2) {
        const outcome = await callPeer(runtime, nodeId, "getStack", [stackName]);
        if (outcome.error) {
            targetCheckError = redactHostPaths(outcome.error);
        } else if (outcome.reply && outcome.reply.ok === true) {
            targetHasStack = true;
        } else {
            const error = errorText(outcome.reply ?? {});
            if (error === "Stack not found") {
                targetHasStack = false;
            } else {
                targetCheckError = redactHostPaths(error);
            }
        }
    }
    let gatewayFacts: GatewayPlacementTargetGatewayFacts | null = null;
    if (gatewayAware) {
        if (online && supportsGateway && supportsGatewayMove) {
            const outcome = await callPeer(runtime, nodeId, "getGatewayStatus", [stackName]);
            if (outcome.error) {
                gatewayFacts = { checked: true, enabled: null, routeConflict: null, error: redactHostPaths(outcome.error) };
            } else if (!outcome.reply || outcome.reply.ok !== true) {
                gatewayFacts = {
                    checked: true,
                    enabled: null,
                    routeConflict: null,
                    error: redactHostPaths(errorText(outcome.reply ?? {})),
                };
            } else {
                const status = outcome.reply.status;
                if (!isRecord(status) || !Array.isArray(status.routes)) {
                    gatewayFacts = {
                        checked: true,
                        enabled: null,
                        routeConflict: null,
                        error: "Target node returned an invalid gateway status",
                    };
                } else {
                    gatewayFacts = {
                        checked: true,
                        enabled: typeof status.enabled === "boolean" ? status.enabled : null,
                        routeConflict: status.routes.length > 0,
                        error: null,
                    };
                }
            }
        } else {
            gatewayFacts = { checked: false, enabled: null, routeConflict: null, error: null };
        }
    }
    return {
        nodeId,
        name,
        online,
        inventory,
        scopes,
        capabilities,
        supportsMoveV2,
        supportsGateway,
        supportsGatewayMove,
        supportsPortInventory,
        portInventory,
        targetHasStack,
        targetCheckError,
        gateway: gatewayFacts,
        canCreateStack,
        permissionError,
        warnings: [],
    };
}

async function buildGatewayPlacementPlan(
    runtime: Runtime,
    userId: number | null,
    stackName: string,
): Promise<GatewayPlacementPlanningFacts> {
    let config;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.warn("gateway-placement", "Failed to read Ops config, placement stays disabled: " + safeMessage(error));
        config = defaultOpsConfig();
    }
    const settings: OpsPlacementConfig = config.placement ?? defaultOpsConfig().placement;
    let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
    try {
        stack = await runtime.stackService.getStack(stackName);
    } catch (error) {
        throw new GatewayPlacementError("not_found", messageOf(error) || "Stack not found");
    }
    const warnings: string[] = [];
    const preflightReasons: GatewayPlacementRefusalReason[] = [];
    if (stack.isManagedByDockge === false) {
        preflightReasons.push({ code: "stack-not-managed", message: "Stack files are not managed in the stacks directory." });
    }
    if (stack.managedKind) {
        preflightReasons.push({ code: "stack-managed-by-impila", message: "Stacks managed by Impila cannot be placed." });
    }
    if (typeof stack.getOperation === "function" && stack.getOperation("")) {
        preflightReasons.push({ code: "stack-operation-running", message: "A stack operation is already running on the source node." });
    }
    const analysis = analyzeGatewayPlacementCompose(stack.composeYAML);
    const services = analysis.services.map((service) => service.service);
    const gatewayRoutes = readSourceGatewayRoutes(runtime, stackName);
    warnings.push(...gatewayRoutes.warnings);
    let health: Record<string, GatewayPlacementHealth> = {};
    if (services.length > 0) {
        const gateway = runtime.gateway;
        if (gateway && typeof gateway.collectMovePlacementFacts === "function") {
            try {
                health = await gateway.collectMovePlacementFacts(stackName, services, gatewayRoutes.healthRoutes);
            } catch (error) {
                warnings.push("Live health facts unavailable: " + safeMessage(error));
                health = {};
            }
        } else {
            warnings.push("Live health facts unavailable: gateway service unavailable");
            health = {};
        }
    }
    const guard = evaluateGatewayPlacementAnalysis(analysis, health);
    const localIdentity = localNodeIdentity(runtime);
    let inventoryNodes: OpsInventoryNode[] = [];
    try {
        inventoryNodes = await getOpsInventory(runtime);
    } catch (error) {
        warnings.push("Ops inventory unavailable: " + safeMessage(error));
        inventoryNodes = [];
    }
    const localInventory =
        inventoryNodes.find((node) => node.status === "local") ??
        inventoryNodes.find((node) => node.nodeId === localIdentity.nodeId) ??
        null;
    const sourceNodeId = localInventory?.nodeId ?? localIdentity.nodeId;
    const sourceNodeName = localInventory?.name ?? localIdentity.name;
    const sourcePorts: GatewayPlacementSourcePortFacts = { bindings: [], ingress: [], warnings: [], error: null };
    try {
        const snapshot = await getNodePortInventory(runtime, "", { fresh: true });
        if (snapshot.status !== "local") {
            sourcePorts.error = "Source port inventory status is " + snapshot.status;
        } else {
            const entries = snapshot.entries.filter((entry) => entry.stackName === stackName && entry.declared !== false);
            sourcePorts.bindings = entries.map(portBindingFromEntry);
            sourcePorts.ingress = snapshot.ingress.filter((entry) => entry.stackName === stackName);
            sourcePorts.warnings = snapshot.warnings.filter((warning) => warning.stackName === stackName);
        }
    } catch (error) {
        sourcePorts.error = safeMessage(error);
    }
    let tags: string[] = [];
    try {
        tags = runtime.authz.getStackTags("", stackName);
    } catch {
        tags = [];
    }
    let peers: PeerRow[] = [];
    try {
        peers = runtime.peers.list();
    } catch (error) {
        warnings.push("Failed to list paired nodes: " + safeMessage(error));
    }
    const inventoryByNode = new Map<string, OpsInventoryNode>();
    for (const node of inventoryNodes) {
        if (node.status !== "local") {
            inventoryByNode.set(node.nodeId, node);
        }
    }
    const seenPeers = new Set<string>();
    const uniquePeers = peers.filter((peer) => {
        if (seenPeers.has(peer.node_id)) {
            return false;
        }
        seenPeers.add(peer.node_id);
        return true;
    });
    const candidateInputs = await Promise.all(
        uniquePeers.map(async (peer) => {
            if (peer.node_id === sourceNodeId) {
                return {
                    nodeId: peer.node_id,
                    name: typeof peer.name === "string" && peer.name.length > 0 ? peer.name : peer.node_id,
                    online: true,
                    inventory: localInventory,
                    scopes: parseStoredPeerScopes(peer.scopes),
                    capabilities: parseStoredPeerCapabilities(peer.capabilities),
                    supportsMoveV2: false,
                    supportsGateway: false,
                    supportsGatewayMove: false,
                    supportsPortInventory: false,
                    portInventory: { status: "unsupported" as const, entries: [], warnings: [], ingress: [], error: null },
                    targetHasStack: null,
                    targetCheckError: null,
                    gateway: null,
                    canCreateStack: false,
                    permissionError: null,
                    warnings: [],
                } satisfies GatewayPlacementCandidateInput;
            }
            return collectCandidateFacts(
                runtime,
                userId,
                peer,
                stackName,
                tags,
                inventoryByNode.get(peer.node_id) ?? null,
                gatewayRoutes.gatewayAware,
            );
        }),
    );
    const plan = planGatewayPlacement({
        stackName,
        settings,
        source: {
            nodeId: sourceNodeId,
            name: sourceNodeName,
            guard,
            health,
            routes: gatewayRoutes.routes,
            gatewayAware: gatewayRoutes.gatewayAware,
            warnings: [],
        },
        sourcePorts,
        preflightReasons,
        candidates: candidateInputs,
        warnings,
    });
    return { plan, localInventory };
}

function refusalMessage(plan: GatewayPlacementPlan): string {
    const reasons = plan.refusalReasons.map((reason) => `[${reason.code}] ${reason.message}`).join("; ");
    let message = `Placement refused for stack '${plan.stackName}': ${reasons || "no eligible target"}`;
    if (!plan.source.guard.eligible && plan.source.guard.reasons.length > 0) {
        const guard = plan.source.guard.reasons
            .map((reason) => `[${reason.code}${reason.service ? " " + reason.service : ""}] ${reason.message}`)
            .join("; ");
        message += " Guard: " + guard;
    }
    return message;
}

function buildAuditPayload(plan: GatewayPlacementPlan, extra: Record<string, unknown>, limits: AuditLimits): Record<string, unknown> {
    const candidatesTruncated = plan.candidates.length > limits.candidates;
    const routesTruncated = plan.routeImpact.routes.length > limits.routes;
    const movedRoutesTruncated = plan.routeImpact.movedRouteIds.length > limits.routeIds;
    const guardReasonsTruncated = plan.source.guard.reasons.length > limits.guardReasons;
    const refusalReasonsTruncated = plan.refusalReasons.length > limits.refusalReasons;
    const warningsTruncated = plan.warnings.length > limits.warnings;
    const truncated =
        candidatesTruncated ||
        routesTruncated ||
        movedRoutesTruncated ||
        guardReasonsTruncated ||
        refusalReasonsTruncated ||
        warningsTruncated ||
        !limits.includeCandidateFacts ||
        !limits.includeThresholds;
    return {
        stackName: clipAuditString(plan.stackName, 128),
        source: {
            nodeId: clipAuditString(plan.source.nodeId, 128),
            name: clipAuditString(plan.source.name, 128),
        },
        settings: plan.settings,
        enabled: plan.enabled,
        executable: plan.executable,
        selected: plan.selected
            ? {
                  nodeId: clipAuditString(plan.selected.nodeId, 128),
                  name: clipAuditString(plan.selected.name, 128),
                  score: plan.selected.score,
                  rank: plan.selected.rank,
              }
            : null,
        routeImpact: {
            gatewayAware: plan.routeImpact.gatewayAware,
            routeCount: plan.routeImpact.routes.length,
            routesTruncated,
            movedRouteCount: plan.routeImpact.movedRouteIds.length,
            movedRouteIds: plan.routeImpact.movedRouteIds.slice(0, limits.routeIds).map((id) => clipAuditString(id, 128)),
            routes: plan.routeImpact.routes.slice(0, limits.routes).map((route) => ({
                id: clipAuditString(route.id, 128),
                role: route.role,
                kind: route.kind,
                ingressMode: route.ingressMode,
                hostnames: route.hostnames.slice(0, 4).map((host) => clipAuditString(host, 128)),
                listenPort: route.listenPort,
                tlsMode: clipAuditString(route.tlsMode, 32),
                enabled: route.enabled,
                moved: route.moved,
            })),
            retractedOnSource: plan.routeImpact.retractedOnSource,
            announcedFromTarget: plan.routeImpact.announcedFromTarget,
        },
        guard: {
            eligible: plan.source.guard.eligible,
            reasonCount: plan.source.guard.reasons.length,
            reasonsTruncated: guardReasonsTruncated,
            reasons: plan.source.guard.reasons.slice(0, limits.guardReasons).map((reason) => ({
                code: reason.code,
                service: clipAuditNullable(reason.service, 128),
                message: clipAuditString(reason.message, limits.messageLength),
            })),
        },
        candidatesTotal: plan.candidates.length,
        candidatesTruncated,
        candidates: plan.candidates.slice(0, limits.candidates).map((candidate) => ({
            nodeId: clipAuditString(candidate.nodeId, 128),
            name: clipAuditString(candidate.name, 128),
            eligible: candidate.eligible,
            rank: candidate.rank,
            score: candidate.score,
            reasons: candidate.reasons.slice(0, limits.reasonsPerCandidate).map((reason) => ({
                code: reason.code,
                message: clipAuditString(reason.message, limits.messageLength),
            })),
            ...(limits.includeCandidateFacts
                ? {
                      facts: {
                          cpuLoadPerCore: candidate.facts.cpuLoadPerCore,
                          memoryUsedPercent: candidate.facts.memoryUsedPercent,
                          diskFreePercent: candidate.facts.diskFreePercent,
                          stacks: candidate.facts.stacks,
                          runningStacks: candidate.facts.runningStacks,
                          ...(limits.includeThresholds ? { thresholds: candidate.facts.thresholds.slice(0, 8) } : {}),
                      },
                  }
                : {}),
        })),
        refusalReasonCount: plan.refusalReasons.length,
        refusalReasonsTruncated,
        refusalReasons: plan.refusalReasons.slice(0, limits.refusalReasons).map((reason) => ({
            code: reason.code,
            message: clipAuditString(reason.message, limits.messageLength),
        })),
        warningCount: plan.warnings.length,
        warningsTruncated,
        warnings: plan.warnings.slice(0, limits.warnings).map((warning) => clipAuditString(warning, limits.messageLength)),
        truncated,
        ...extra,
    };
}

function auditPayload(plan: GatewayPlacementPlan, extra: Record<string, unknown> = {}): string {
    const boundedExtra = boundAuditValue(extra, MAX_AUDIT_MESSAGE_LENGTH) as Record<string, unknown>;
    for (let index = 0; index < AUDIT_LIMITS.length; index += 1) {
        const limits = AUDIT_LIMITS[index] as AuditLimits;
        const payload = buildAuditPayload(plan, boundedExtra, limits);
        if (index > 0) {
            payload.truncated = true;
        }
        const text = safeAuditJson(payload);
        if (text.length <= MAX_AUDIT_DETAIL_LENGTH) {
            return text;
        }
    }
    const fallback = safeAuditJson({
        truncated: true,
        outcome: typeof boundedExtra.outcome === "string" ? boundedExtra.outcome : null,
        stackName: clipAuditString(plan.stackName, 128),
        selected: plan.selected ? { nodeId: clipAuditString(plan.selected.nodeId, 128) } : null,
        refusalReasonCodes: plan.refusalReasons.slice(0, 5).map((reason) => reason.code),
        warningCount: plan.warnings.length,
    });
    return fallback.length <= MAX_AUDIT_DETAIL_LENGTH ? fallback : '{"truncated":true}';
}

function recordPlacementRun(
    runtime: Runtime,
    input: { stackName: string; status: string; detail: string; startedAt: string; finishedAt: string },
): OpsRun | null {
    try {
        return recordOpsRun(runtime, {
            kind: PLACEMENT_AUDIT_KIND,
            stackName: input.stackName,
            status: input.status,
            detail: input.detail,
            startedAt: input.startedAt,
            finishedAt: input.finishedAt,
        });
    } catch (error) {
        log.error("gateway-placement", `Failed to record placement audit run for stack ${input.stackName}: ${messageOf(error)}`);
        return null;
    }
}

/** Read-only placement preview: collects live facts and plans a destination without mutating state. */
export async function previewGatewayPlacement(
    runtime: Runtime,
    userId: number,
    input: GatewayPlacementInput,
): Promise<GatewayPlacementPlan> {
    const stackName = parseStackName(input);
    runtime.authz.requireUser(userId);
    runtime.authz.requireAdmin(userId);
    runtime.authz.requireStackAccess(userId, "", stackName, "manage");
    const { plan } = await buildGatewayPlacementPlan(runtime, userId, stackName);
    log.debug(
        "gateway-placement",
        `Preview for stack ${stackName}: executable=${plan.executable} selected=${plan.selected?.nodeId ?? "none"} refusals=${plan.refusalReasons.map((reason) => reason.code).join(",")}`,
    );
    return plan;
}

/**
 * Recompute a placement plan for the internal automatic pass. Automatic runs
 * have no browser session: the admin who enabled automatic placement
 * authorizes the pass, so destination create-permission checks are skipped,
 * while every capacity, capability, scope, target and gateway fact is still
 * enforced fail-closed by the planner.
 */
export async function planGatewayPlacementForSystem(runtime: Runtime, stackName: string): Promise<GatewayPlacementPlanningFacts> {
    const name = parseStackName({ stackName });
    return buildGatewayPlacementPlan(runtime, null, name);
}

async function executeGatewayPlacementCore(
    runtime: Runtime,
    sink: TerminalSink,
    userId: number | null,
    stackName: string,
    options: GatewayPlacementExecuteInternalOptions,
): Promise<GatewayPlacementExecutionResult | null> {
    const trigger: GatewayPlacementTrigger = options.trigger ?? "manual";
    let releaseLock: () => void;
    try {
        releaseLock = acquireStackLocks(["placement:" + stackName]);
    } catch {
        throw new GatewayPlacementError("busy", `Another placement is already in progress for stack ${stackName}`, { stackName });
    }
    const startedAt = new Date().toISOString();
    try {
        const built = await buildGatewayPlacementPlan(runtime, userId, stackName);
        const plan = built.plan;
        if (!plan.executable || !plan.selected) {
            const finishedAt = new Date().toISOString();
            const message = refusalMessage(plan);
            const run = recordPlacementRun(runtime, {
                stackName,
                status: "refused",
                detail: auditPayload(plan, { outcome: "refused", trigger }),
                startedAt,
                finishedAt,
            });
            log.warn("gateway-placement", `Refused placement for stack ${stackName}: ${message}`);
            await notifyPlacementIssue(runtime, {
                stackName,
                status: "refused",
                message,
                reasons: plan.refusalReasons.map((reason) => reason.code),
                auditRunId: run?.id ?? null,
                trigger,
            });
            throw new GatewayPlacementError("placement-refused", message, {
                stackName,
                reasons: plan.refusalReasons,
                plan,
                auditRunId: run?.id ?? null,
            });
        }
        if (options.approve && !options.approve(built)) {
            log.debug("gateway-placement", `Skipped ${trigger} placement for stack ${stackName}: safety check failed`);
            return null;
        }
        const target = plan.selected;
        let move: MoveStackResult;
        try {
            move = await moveStack(
                runtime,
                sink,
                userId,
                { stackName, source: "", target: target.nodeId },
                { suppressGatewayAlerts: true },
            );
        } catch (error) {
            const finishedAt = new Date().toISOString();
            const message = error instanceof Error ? error.message : String(error);
            const run = recordPlacementRun(runtime, {
                stackName,
                status: "failed",
                detail: auditPayload(plan, {
                    outcome: "failed",
                    trigger,
                    target,
                    error: message,
                    rollback: rollbackSummary(message),
                }),
                startedAt,
                finishedAt,
            });
            log.error("gateway-placement", `Placement of stack ${stackName} to node ${target.nodeId} failed: ${message}`);
            await notifyPlacementIssue(runtime, {
                stackName,
                status: "failed",
                message,
                target,
                rollback: rollbackSummary(message),
                auditRunId: run?.id ?? null,
                trigger,
            });
            throw new GatewayPlacementError("placement-failed", message, {
                stackName,
                target,
                reasons: plan.refusalReasons,
                auditRunId: run?.id ?? null,
                rollback: rollbackSummary(message),
                ...(error instanceof StackMoveError ? { cause: "move" } : {}),
            });
        }
        const finishedAt = new Date().toISOString();
        const run = recordPlacementRun(runtime, {
            stackName,
            status: "success",
            detail: auditPayload(plan, {
                outcome: "success",
                trigger,
                target,
                move: { mode: move.mode ?? "legacy", source: move.source, target: move.target },
            }),
            startedAt,
            finishedAt,
        });
        log.info(
            "gateway-placement",
            `Placed stack ${stackName} on node ${target.nodeId} (${target.name}), score ${target.score}, route(s) ${plan.routeImpact.movedRouteIds.join(", ") || "none"}`,
        );
        return {
            stackName,
            source: { nodeId: plan.source.nodeId, name: plan.source.name },
            target,
            placement: plan,
            move,
            auditRunId: run?.id ?? null,
        };
    } finally {
        releaseLock();
    }
}

/**
 * Execute a placement for the internal automatic pass. Uses the same
 * per-stack placement lock, plan recomputation, audit run and rollback/alert
 * path as the manual execute; returns null when the recomputed plan no longer
 * passes the automatic safety check (for example the node recovered or the
 * destination no longer improves headroom).
 */
export async function executeGatewayPlacementForSystem(
    runtime: Runtime,
    sink: TerminalSink,
    stackName: string,
    options: { approve?: (facts: GatewayPlacementPlanningFacts) => boolean } = {},
): Promise<GatewayPlacementExecutionResult | null> {
    const name = parseStackName({ stackName });
    return executeGatewayPlacementCore(runtime, sink, null, name, {
        trigger: "automatic",
        approve: options.approve,
    });
}

/** Execute a placement through the gateway-aware move flow, recording an Ops audit run. */
export async function executeGatewayPlacement(
    runtime: Runtime,
    sink: TerminalSink,
    userId: number,
    input: GatewayPlacementInput,
): Promise<GatewayPlacementExecutionResult> {
    const stackName = parseStackName(input);
    runtime.authz.requireUser(userId);
    runtime.authz.requireAdmin(userId);
    runtime.authz.requireStackAccess(userId, "", stackName, "manage");
    const result = await executeGatewayPlacementCore(runtime, sink, userId, stackName, { trigger: "manual" });
    if (!result) {
        throw new GatewayPlacementError("placement-failed", `Placement for stack '${stackName}' was skipped.`);
    }
    return result;
}

function rollbackSummary(message: string): string {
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
