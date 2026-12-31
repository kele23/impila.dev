import { validateOpsPlacementAutoSettings } from "../../common/ops-placement-auto";
import { log } from "../log";
import type { Runtime } from "../runtime";
import {
    computeGatewayPlacementPressure,
    evaluateGatewayPlacementNodePressure,
    validatePlacementSettings,
} from "./gateway-placement-engine";
import {
    executeGatewayPlacementForSystem,
    GatewayPlacementError,
    planGatewayPlacementForSystem,
    type GatewayPlacementPlanningFacts,
} from "./gateway-placement-run";
import { analyzeGatewayPlacementCompose } from "./gateway-placement";
import { getOpsConfig } from "./ops-config";
import { getOpsInventory } from "./ops-inventory";
import { autoPlacementStateFor, resetAutoPlacementState } from "./ops-auto-placement-state";
import type { OpsConfig, OpsInventoryNode, OpsPlacementConfig } from "./ops-types";
import { isStackLocked } from "./stack-locks";
import type { TerminalSink } from "./terminals";

/** Maximum local stacks evaluated during one automatic placement pass. */
export const OPS_AUTO_PLACEMENT_MAX_EVALUATIONS = 10;
/** Wall-clock budget for one automatic placement pass. */
export const OPS_AUTO_PLACEMENT_MAX_RUN_MS = 60_000;

/** Sink for automated stack operations; their output is not attached to a browser session. */
const OPS_SINK: TerminalSink = {
    id: "ops",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

/** Minimal view of the Stack object used by automatic placement. */
interface AutoPlacementStack {
    path: string;
    composeYAML: string;
    isManagedByDockge: boolean;
    managedKind?: string | null;
    getOperation(endpoint: string): unknown;
}

export interface OpsAutoPlacementResult {
    /** True only when both placement and placement.auto are enabled. */
    enabled: boolean;
    /** True when the local Ops inventory exceeds at least one placement threshold. */
    triggered: boolean;
    evaluated: number;
    attempts: number;
    moved: number;
    failed: number;
    refused: number;
    skipped: number;
}

function emptyResult(): OpsAutoPlacementResult {
    return {
        enabled: false,
        triggered: false,
        evaluated: 0,
        attempts: 0,
        moved: 0,
        failed: 0,
        refused: 0,
        skipped: 0,
    };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Automatic destination safety check. Requires all of:
 * - the local node still exceeds at least one admission threshold;
 * - the recomputed plan is executable with an eligible selected candidate;
 * - the selected destination's pre-move pressure is strictly lower than the
 *   local pressure, and its pressure after adding the incoming stack (counts
 *   conservatively +1 stack and +1 running stack) is still strictly lower.
 * The post-move comparison prevents ping-pong to a node that would become at
 * least as pressured as the source was before the move.
 */
export function autoPlacementDestinationImproves(facts: GatewayPlacementPlanningFacts): boolean {
    const { plan, localInventory } = facts;
    if (!plan.executable || !plan.selected || !localInventory) {
        return false;
    }
    const source = evaluateGatewayPlacementNodePressure(localInventory, plan.settings);
    if (!source || source.breachedThresholds.length === 0) {
        return false;
    }
    const selected = plan.candidates.find((candidate) => candidate.nodeId === plan.selected?.nodeId);
    if (!selected || !selected.eligible || !selected.facts.inventoryComplete) {
        return false;
    }
    if (selected.score === null || selected.score >= source.pressure) {
        return false;
    }
    const projected = computeGatewayPlacementPressure(
        {
            cpuLoadPerCore: selected.facts.cpuLoadPerCore ?? 0,
            memoryUsedPercent: selected.facts.memoryUsedPercent ?? 0,
            diskFreePercent: selected.facts.diskFreePercent ?? 0,
            stacks: (selected.facts.stacks ?? 0) + 1,
            runningStacks: (selected.facts.runningStacks ?? 0) + 1,
        },
        plan.settings,
    );
    return projected < source.pressure;
}

/**
 * Under-lock automatic safety check: the recomputed plan carries fresh Ops
 * settings, so re-check that automatic placement is still enabled with the
 * same auto policy (interval/cooldown/max moves) and valid bounds that this
 * pass started with. Disabling or reconfiguring automatic placement mid-pass
 * therefore fails closed before any move.
 */
function autoPlacementApproval(facts: GatewayPlacementPlanningFacts, expectedAuto: OpsPlacementConfig["auto"]): boolean {
    const fresh = facts.plan.settings.auto;
    if (!fresh || fresh.enabled !== true || validateOpsPlacementAutoSettings(fresh).length > 0) {
        return false;
    }
    if (
        fresh.intervalMinutes !== expectedAuto.intervalMinutes ||
        fresh.cooldownMinutes !== expectedAuto.cooldownMinutes ||
        fresh.maxMovesPerRun !== expectedAuto.maxMovesPerRun
    ) {
        return false;
    }
    return autoPlacementDestinationImproves(facts);
}

function cooldownRemainingMs(
    state: { lastMoves: Map<string, number> },
    stackName: string,
    nowMs: number,
    cooldownMinutes: number,
): boolean {
    const last = state.lastMoves.get(stackName);
    if (last === undefined) {
        return false;
    }
    return nowMs - last < cooldownMinutes * 60_000;
}

function stackBusy(runtime: Runtime, stack: AutoPlacementStack, stackName: string): boolean {
    if (isStackLocked(stackName) || isStackLocked("placement:" + stackName)) {
        return true;
    }
    if (typeof stack.getOperation === "function" && stack.getOperation("")) {
        return true;
    }
    const path = typeof stack.path === "string" ? stack.path : "";
    const terminals = runtime.terminalService as { hasActiveTerminalForPath?: (stackPath: string) => boolean } | undefined;
    if (!terminals || typeof terminals.hasActiveTerminalForPath !== "function") {
        // Missing terminal service facts fail closed instead of treating the stack as idle.
        return true;
    }
    if (path && terminals.hasActiveTerminalForPath(path)) {
        return true;
    }
    return false;
}

function optInMarkerOk(composeYAML: string): boolean {
    const analysis = analyzeGatewayPlacementCompose(composeYAML);
    if (!analysis.parsed || analysis.services.length === 0 || analysis.marker.issues.length > 0) {
        return false;
    }
    return analysis.marker.services.every((service) => service.movable);
}

async function runAutomaticPass(runtime: Runtime, config: OpsConfig, now: Date, result: OpsAutoPlacementResult): Promise<void> {
    const placement: OpsPlacementConfig = config.placement;
    const auto = placement.auto;
    result.triggered = true;
    const state = autoPlacementStateFor(runtime);
    let stackList: Map<string, unknown>;
    try {
        stackList = (await runtime.stackService.getStackList()) as Map<string, unknown>;
    } catch (error) {
        log.warn("ops", "Automatic placement skipped: failed to list stacks: " + messageOf(error));
        return;
    }
    // Drop cooldown entries for stacks that no longer exist so state stays bounded.
    for (const tracked of Array.from(state.lastMoves.keys())) {
        if (!stackList.has(tracked)) {
            state.lastMoves.delete(tracked);
        }
    }
    const nowMs = now.getTime();
    const startedAt = Date.now();
    const stackNames = Array.from(stackList.keys()).sort();
    // Rotate the starting point after the stack planned last pass so later or
    // previously rejected stacks get their turn instead of the same prefix.
    let startIndex = 0;
    if (state.cursor) {
        const previous = stackNames.indexOf(state.cursor);
        startIndex = previous >= 0 ? (previous + 1) % stackNames.length : 0;
    }
    const orderedStackNames = startIndex > 0 ? [...stackNames.slice(startIndex), ...stackNames.slice(0, startIndex)] : stackNames;
    let executableEvaluations = 0;
    let lastPlannedStack: string | null = null;
    for (const stackName of orderedStackNames) {
        if (result.attempts >= auto.maxMovesPerRun) {
            break;
        }
        if (executableEvaluations >= OPS_AUTO_PLACEMENT_MAX_EVALUATIONS) {
            log.warn(
                "ops",
                "Automatic placement stopped after evaluating " + OPS_AUTO_PLACEMENT_MAX_EVALUATIONS + " executable placement plans",
            );
            break;
        }
        if (Date.now() - startedAt >= OPS_AUTO_PLACEMENT_MAX_RUN_MS) {
            log.warn("ops", "Automatic placement stopped after reaching its per-run time budget");
            break;
        }
        if (cooldownRemainingMs(state, stackName, nowMs, auto.cooldownMinutes)) {
            result.skipped += 1;
            continue;
        }
        let stack: AutoPlacementStack;
        try {
            stack = (await runtime.stackService.getStack(stackName)) as unknown as AutoPlacementStack;
        } catch {
            continue;
        }
        if (stack.isManagedByDockge === false || stack.managedKind) {
            continue;
        }
        if (stackBusy(runtime, stack, stackName)) {
            result.skipped += 1;
            continue;
        }
        if (typeof stack.composeYAML !== "string" || !optInMarkerOk(stack.composeYAML)) {
            continue;
        }
        result.evaluated += 1;
        lastPlannedStack = stackName;
        let planned: GatewayPlacementPlanningFacts;
        try {
            planned = await planGatewayPlacementForSystem(runtime, stackName);
        } catch (error) {
            log.debug("ops", "Automatic placement plan failed for stack " + stackName + ": " + messageOf(error));
            continue;
        }
        if (!planned.plan.executable || !planned.plan.selected) {
            continue;
        }
        // Only executable plans consume the per-pass evaluation budget, so
        // guard-ineligible/unmarked stacks cannot starve later candidates.
        executableEvaluations += 1;
        if (!autoPlacementApproval(planned, auto)) {
            result.skipped += 1;
            continue;
        }
        // Re-check locks/active operations after planning: a manual move, update,
        // snapshot, drain or placement may have started while peers were queried.
        if (stackBusy(runtime, stack, stackName)) {
            result.skipped += 1;
            continue;
        }
        try {
            const execution = await executeGatewayPlacementForSystem(runtime, OPS_SINK, stackName, {
                approve: (facts) => autoPlacementApproval(facts, auto),
            });
            if (!execution) {
                result.skipped += 1;
                continue;
            }
            state.lastMoves.set(stackName, nowMs);
            result.attempts += 1;
            result.moved += 1;
        } catch (error) {
            if (error instanceof GatewayPlacementError) {
                if (error.code === "busy") {
                    result.skipped += 1;
                    continue;
                }
                state.lastMoves.set(stackName, nowMs);
                result.attempts += 1;
                if (error.code === "placement-refused") {
                    result.refused += 1;
                } else {
                    result.failed += 1;
                }
                continue;
            }
            log.warn("ops", "Automatic placement failed for stack " + stackName + ": " + messageOf(error));
            state.lastMoves.set(stackName, nowMs);
            result.attempts += 1;
            result.failed += 1;
        }
    }
    if (lastPlannedStack) {
        state.cursor = lastPlannedStack;
    }
}

/** Per-runtime in-flight guard shared by the scheduler and manual runs. */
const activePasses = new WeakSet<object>();

/**
 * Evaluate automatic placement once. Fails closed when disabled, when
 * settings or local inventory facts are invalid/missing, or when no local stack
 * is eligible. Never throws. Disabling either gate clears tracked cooldowns.
 */
export async function runOpsAutoPlacement(runtime: Runtime, now: Date = new Date()): Promise<OpsAutoPlacementResult> {
    const result = emptyResult();
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.warn("ops", "Automatic placement skipped: failed to load Ops config: " + messageOf(error));
        return result;
    }
    const placement = config.placement;
    const auto = placement?.auto;
    result.enabled = placement?.enabled === true && auto?.enabled === true;
    if (!result.enabled) {
        resetAutoPlacementState(runtime);
        return result;
    }
    const errors = [...validatePlacementSettings(placement), ...validateOpsPlacementAutoSettings(auto)];
    if (errors.length > 0) {
        log.warn("ops", "Automatic placement skipped: invalid placement settings: " + errors.join("; "));
        return result;
    }
    if (activePasses.has(runtime)) {
        return result;
    }
    activePasses.add(runtime);
    try {
        let inventoryNodes: OpsInventoryNode[];
        try {
            inventoryNodes = await getOpsInventory(runtime);
        } catch (error) {
            log.warn("ops", "Automatic placement skipped: Ops inventory unavailable: " + messageOf(error));
            return result;
        }
        const localInventory = inventoryNodes.find((node) => node.status === "local") ?? null;
        if (!localInventory) {
            log.warn("ops", "Automatic placement skipped: local Ops inventory is missing");
            return result;
        }
        const pressure = evaluateGatewayPlacementNodePressure(localInventory, placement);
        if (!pressure) {
            log.warn("ops", "Automatic placement skipped: local Ops inventory is incomplete");
            return result;
        }
        if (pressure.breachedThresholds.length === 0) {
            return result;
        }
        await runAutomaticPass(runtime, config, now, result);
        return result;
    } finally {
        activePasses.delete(runtime);
    }
}
