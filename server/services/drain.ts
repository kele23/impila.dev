import {
    findIngressConflicts,
    hasActiveConflict,
    type IngressConflict,
    type PortConflict,
    type PortIngressEntry,
    type PortInventoryEntry,
    type PortInventoryWarning,
    type PortRemapEntry,
} from "../../common/ports";
import type { Runtime } from "../runtime";
import { hasScope } from "./api-tokens";
import { STACK_NAME_RE } from "./files";
import { peerSupportsMoveV2 } from "./move-v2";
import { parseStoredPeerScopes } from "./peers";
import {
    applyPortRemapToBindings,
    describeActiveConflicts,
    describeUnreachablePortInventory,
    findStackPortConflicts,
    getLocalPortInventory,
    getNodePortInventory,
    isPortInventorySupported,
    isPortInventoryUnreachable,
    portBindingFromEntry,
    validatePortRemap,
} from "./port-inventory";
import { parsePortRemapInput } from "./port-remap";
import { moveStack, StackMoveError, verifySourceRemapApplicable } from "./stack-move";
import type { TerminalSink } from "./terminals";

const PREFLIGHT_TIMEOUT_MS = 30_000;
const MAX_DRAIN_REMAP_STACKS = 200;

export interface DrainStackResult {
    stackName: string;
    status: "planned" | "moved" | "failed";
    reason?: string;
    mode?: "v2" | "legacy";
    /** Dry-run port conflicts on the target node (declared and/or active). */
    conflicts?: PortConflict[];
    /** Dry-run inventory warnings for the stack (unresolved variables, malformed entries). */
    warnings?: PortInventoryWarning[];
    /** Dry-run ingress hostname conflicts on the target (non-blocking). */
    ingressConflicts?: IngressConflict[];
}

export interface DrainResult {
    target: string;
    dryRun: boolean;
    stacks: DrainStackResult[];
    moved: number;
    failed: number;
    stopped: boolean;
}

export interface DrainNodeInput {
    target: unknown;
    dryRun?: unknown;
    keepSource?: unknown;
    stackNames?: unknown;
    /** Per-stack host port remaps (stack name -> remap entries). */
    portRemaps?: unknown;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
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

function callPeer(runtime: Runtime, endpoint: string, event: string, args: unknown[], timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new StackMoveError("Timed out waiting for the " + event + " response from the target node"));
        }, timeoutMs);
        timer.unref?.();
        const finish = (value: Record<string, unknown>) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        try {
            runtime.peerManager.call(endpoint, event, args, (replyArgs: unknown[]) => {
                const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                if (first && typeof first === "object" && !Array.isArray(first)) {
                    finish(first as Record<string, unknown>);
                } else {
                    finish({ ok: false, msg: "Invalid response from the node" });
                }
            });
        } catch (error) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

interface StackPreflight {
    ok: boolean;
    reason?: string;
    mode?: "v2" | "legacy";
}

function failed(reason: string): StackPreflight {
    return { ok: false, reason };
}

async function preflightStack(
    runtime: Runtime,
    userId: number,
    target: string,
    stackName: string,
    keepSource: boolean,
): Promise<StackPreflight> {
    if (!STACK_NAME_RE.test(stackName)) {
        return failed("Invalid stack name");
    }
    try {
        runtime.authz.requireStackAccess(userId, "", stackName, "manage");
    } catch (error) {
        return failed(messageOf(error));
    }
    let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
    try {
        stack = await runtime.stackService.getStack(stackName);
    } catch (error) {
        return failed(messageOf(error) || "Stack not found");
    }
    if (!stack.isManagedByDockge) {
        return failed("Stack files are not managed in the stacks directory");
    }
    if (stack.managedKind) {
        return failed("Stacks managed by Impila cannot be moved");
    }
    if (stack.getOperation("")) {
        return failed("A stack operation is already running on the source node");
    }
    const row = runtime.peers.get(target);
    if (!row) {
        return failed("Unknown node: " + target);
    }
    const label = row.name && row.name.length > 0 ? row.name : target;
    if (!runtime.peerManager.hasPeer(target)) {
        return failed("Target node is not paired: " + label);
    }
    if (runtime.peerManager.getStatus(target) !== "online") {
        return failed("Target node is offline: " + label);
    }
    if (!hasScope(parseStoredPeerScopes(row.scopes), "admin")) {
        return failed("Target node '" + label + "' does not grant the admin scope required to move stacks");
    }
    const mode = peerSupportsMoveV2(runtime, target) ? "v2" : "legacy";
    if (keepSource && mode !== "v2") {
        return failed("Target node '" + label + "' does not support move-v2 required to keep the source stack");
    }
    try {
        const tags = runtime.authz.getStackTags("", stackName);
        runtime.authz.requireStackCreate(userId, target, tags);
    } catch (error) {
        return failed(messageOf(error));
    }
    try {
        const res = await callPeer(runtime, target, "getStack", [stackName], PREFLIGHT_TIMEOUT_MS);
        if (res.ok === true) {
            return failed("Target node already has a stack named " + stackName);
        }
        const error = errorText(res);
        if (error !== "Stack not found") {
            return failed("Unable to check target stack: " + error);
        }
    } catch (error) {
        return failed(messageOf(error));
    }
    return { ok: true, mode };
}

async function resolveCandidates(runtime: Runtime, userId: number, stackNames: unknown): Promise<string[]> {
    if (stackNames !== undefined) {
        if (!Array.isArray(stackNames)) {
            throw new StackMoveError("stackNames must be an array of stack names");
        }
        const seen = new Set<string>();
        const names: string[] = [];
        for (const raw of stackNames) {
            if (typeof raw !== "string" || raw.trim().length === 0) {
                throw new StackMoveError("stackNames must be an array of stack names");
            }
            const name = raw.trim();
            if (!seen.has(name)) {
                seen.add(name);
                names.push(name);
            }
        }
        return names;
    }
    const stacks = await runtime.stackService.getStackList();
    const user = runtime.authz.requireUser(userId);
    const names = Array.from(stacks.values())
        .filter((stack) => stack.isManagedByDockge && !stack.managedKind && runtime.authz.canManageStack(user, "", stack.name))
        .map((stack) => stack.name)
        .sort((left, right) => left.localeCompare(right));
    return names;
}

/**
 * Validate the complete per-stack portRemaps map up front: shape, stack limit,
 * selected stack keys and every remap entry. Used by both dry-run and real
 * drains so malformed input always fails before any stack is touched.
 */
function readDrainPortRemapMap(value: unknown, selectedStacks: readonly string[]): Record<string, PortRemapEntry[]> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new StackMoveError("portRemaps must be an object mapping stack names to port remap arrays");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > MAX_DRAIN_REMAP_STACKS) {
        throw new StackMoveError("portRemaps accepts at most " + MAX_DRAIN_REMAP_STACKS + " stacks");
    }
    const selected = new Set(selectedStacks);
    const parsed: Record<string, PortRemapEntry[]> = {};
    for (const key of keys) {
        if (!selected.has(key)) {
            throw new StackMoveError("Unknown stack in portRemaps: '" + key + "'");
        }
        try {
            parsed[key] = parsePortRemapInput(record[key]);
        } catch (error) {
            throw new StackMoveError("Invalid portRemaps for stack '" + key + "': " + messageOf(error));
        }
    }
    return parsed;
}

export async function drainNode(runtime: Runtime, sink: TerminalSink, userId: number, input: DrainNodeInput): Promise<DrainResult> {
    const target = typeof input.target === "string" ? input.target.trim() : "";
    if (target.length === 0) {
        throw new StackMoveError("Target node is required");
    }
    if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") {
        throw new StackMoveError("dryRun must be a boolean");
    }
    if (input.keepSource !== undefined && typeof input.keepSource !== "boolean") {
        throw new StackMoveError("keepSource must be a boolean");
    }
    const dryRun = input.dryRun === true;
    const keepSource = input.keepSource === true;
    runtime.authz.requireUser(userId);
    runtime.authz.requireAdmin(userId);
    const names = await resolveCandidates(runtime, userId, input.stackNames);
    const remapMap = readDrainPortRemapMap(input.portRemaps, names);
    if (!dryRun) {
        // Real drains validate every requested remap against the source compose
        // before the first move, so an invalid remap cannot leave a partial drain.
        for (const stackName of names) {
            const stackRemap = remapMap[stackName];
            if (!stackRemap || stackRemap.length === 0) {
                continue;
            }
            try {
                await verifySourceRemapApplicable(runtime, { stackName, source: "" }, stackRemap);
            } catch (error) {
                throw new StackMoveError("Cannot apply portRemaps to stack '" + stackName + "': " + messageOf(error));
            }
        }
    }
    interface DryRunPortContext {
        targetEntries: PortInventoryEntry[];
        localEntries: PortInventoryEntry[];
        localWarnings: PortInventoryWarning[];
        targetIngress: PortIngressEntry[];
        localIngress: PortIngressEntry[];
        plannedEntries: PortInventoryEntry[];
        plannedIngress: PortIngressEntry[];
    }
    let portContext: DryRunPortContext | null = null;
    let portInventoryFailure: string | null = null;
    if (dryRun) {
        // Target inventory is fetched once for the whole dry-run; a target without
        // the capability keeps the pre-existing plan with no conflict check. A
        // target that advertised the capability but failed to return its inventory
        // fails closed (reported per stack) instead of planning without checks.
        const targetInventory = await getNodePortInventory(runtime, target, { fresh: true });
        if (isPortInventoryUnreachable(targetInventory.status)) {
            portInventoryFailure = describeUnreachablePortInventory("target");
        } else if (isPortInventorySupported(targetInventory.status)) {
            const localInventory = await getLocalPortInventory(runtime, { fresh: true });
            portContext = {
                targetEntries: targetInventory.entries,
                localEntries: localInventory.entries,
                localWarnings: localInventory.warnings,
                targetIngress: Array.isArray(targetInventory.ingress) ? targetInventory.ingress : [],
                localIngress: Array.isArray(localInventory.ingress) ? localInventory.ingress : [],
                plannedEntries: [],
                plannedIngress: [],
            };
        }
    }
    const results: DrainStackResult[] = [];
    let moved = 0;
    let failedCount = 0;
    let stopped = false;
    for (const stackName of names) {
        if (dryRun) {
            const preflight = await preflightStack(runtime, userId, target, stackName, keepSource);
            if (!preflight.ok) {
                failedCount += 1;
                results.push({ stackName, status: "failed", reason: preflight.reason ?? "Preflight failed" });
                continue;
            }
            if (portInventoryFailure) {
                failedCount += 1;
                results.push({ stackName, status: "failed", reason: portInventoryFailure });
                continue;
            }
            const hasStackRemap = Object.prototype.hasOwnProperty.call(remapMap, stackName);
            if (!portContext) {
                if (hasStackRemap) {
                    failedCount += 1;
                    results.push({
                        stackName,
                        status: "failed",
                        reason: "portRemap requires a target node that supports port-inventory",
                    });
                    continue;
                }
                results.push(preflight.mode ? { stackName, status: "planned", mode: preflight.mode } : { stackName, status: "planned" });
                continue;
            }
            const stackEntries = portContext.localEntries.filter((entry) => entry.stackName === stackName && entry.declared !== false);
            const stackWarnings = portContext.localWarnings.filter((warning) => warning.stackName === stackName);
            const stackIngress = portContext.localIngress.filter((entry) => entry.stackName === stackName);
            const occupied = [...portContext.targetEntries, ...portContext.plannedEntries];
            const remapEntries: PortRemapEntry[] = hasStackRemap ? remapMap[stackName] : [];
            const sourceBindings = stackEntries.map(portBindingFromEntry);
            let effectiveBindings = sourceBindings;
            if (remapEntries.length > 0) {
                try {
                    await verifySourceRemapApplicable(runtime, { stackName, source: "" }, remapEntries);
                    const normalized = validatePortRemap(remapEntries, sourceBindings, occupied, { excludeStack: stackName });
                    effectiveBindings = applyPortRemapToBindings(sourceBindings, normalized);
                } catch (error) {
                    failedCount += 1;
                    const failedRow: DrainStackResult = { stackName, status: "failed", reason: messageOf(error) };
                    if (stackWarnings.length > 0) {
                        failedRow.warnings = stackWarnings;
                    }
                    results.push(failedRow);
                    continue;
                }
            }
            const conflicts = findStackPortConflicts(effectiveBindings, occupied, {
                excludeStack: stackName,
            });
            const ingressConflicts = findIngressConflicts(stackIngress, [...portContext.targetIngress, ...portContext.plannedIngress], {
                excludeStack: stackName,
            });
            if (hasActiveConflict(conflicts)) {
                failedCount += 1;
                const failedRow: DrainStackResult = {
                    stackName,
                    status: "failed",
                    reason: "Port conflict on the target node: " + describeActiveConflicts(conflicts),
                    conflicts,
                };
                if (stackWarnings.length > 0) {
                    failedRow.warnings = stackWarnings;
                }
                if (ingressConflicts.length > 0) {
                    failedRow.ingressConflicts = ingressConflicts;
                }
                results.push(failedRow);
                continue;
            }
            const row: DrainStackResult = { stackName, status: "planned", conflicts };
            if (preflight.mode) {
                row.mode = preflight.mode;
            }
            if (stackWarnings.length > 0) {
                row.warnings = stackWarnings;
            }
            if (ingressConflicts.length > 0) {
                row.ingressConflicts = ingressConflicts;
            }
            results.push(row);
            for (const binding of effectiveBindings) {
                portContext.plannedEntries.push({ ...binding, stackName, running: true });
            }
            for (const entry of stackIngress) {
                portContext.plannedIngress.push({ ...entry, running: true });
            }
            continue;
        }
        const stackRemap = Object.prototype.hasOwnProperty.call(remapMap, stackName) ? remapMap[stackName] : undefined;
        try {
            const result = await moveStack(runtime, sink, userId, {
                stackName,
                source: "",
                target,
                keepSource,
                ...(stackRemap !== undefined ? { portRemap: stackRemap } : {}),
            });
            moved += 1;
            results.push({ stackName, status: "moved", mode: result.mode === "v2" ? "v2" : "legacy" });
        } catch (error) {
            failedCount += 1;
            stopped = true;
            results.push({ stackName, status: "failed", reason: messageOf(error) });
            break;
        }
    }
    return { target, dryRun, stacks: results, moved, failed: failedCount, stopped };
}
