import { GATEWAY_MOVE_ROUTE_EVENT, type GatewayMoveRouteInput } from "../../common/gateway";
import { analyzeGatewayPlacementCompose, evaluateGatewayPlacement } from "./gateway-placement";
import type { GatewayPlacementHealth } from "../../common/gateway-placement";
import type { GatewayService, GatewaySuspendedRoute } from "./gateway";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { hasScope, type ApiScope } from "./api-tokens";
import { PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_MOVE, parseStoredPeerCapabilities, parseStoredPeerScopes } from "./peers";
import { STACK_NAME_RE } from "./files";
import { StackMoveError } from "./stack-move";
import type { TerminalSink } from "./terminals";

const PEER_CALL_TIMEOUT_MS = 30_000;
const GATEWAY_MOVE_ROUTE_TIMEOUT_MS = 120_000;

type GatewayRuntimeAccess = Runtime & { gateway?: GatewayService };

export interface GatewayMovePlan {
    stackName: string;
    target: string;
    routes: GatewaySuspendedRoute[];
    /** Set once every destination route passed the health gate and was enabled. */
    committed: boolean;
    /** Retract/health-gate/re-enable every moved route on the target node. */
    activateTarget(): Promise<void>;
    /** Best-effort removal of target routes created or partly created by this move. */
    rollbackTarget(): Promise<void>;
    /** Re-enable the source routes and re-apply source config/announcements. */
    restoreSource(): Promise<void>;
    /** After a successful stack move: restore source routes for clones, remove them otherwise. */
    completeSourceAfterMove(keepSource: boolean): Promise<void>;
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function gatewayOf(runtime: Runtime): GatewayService | undefined {
    const gateway = (runtime as GatewayRuntimeAccess).gateway;
    return gateway && typeof gateway.getEnabledStackRoutes === "function" ? gateway : undefined;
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
            runtime.peerManager.call(
                endpoint,
                event,
                args,
                (replyArgs: unknown[]) => {
                    const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                    if (isRecord(first)) {
                        finish(first);
                    } else {
                        finish({ ok: false, msg: "Unexpected node response" });
                    }
                },
                timeoutMs,
            );
        } catch (error) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(messageOf(error)));
        }
    });
}

/** True when the paired node advertises the gateway route move capability. */
export function peerSupportsGatewayMove(runtime: Runtime, nodeId: string): boolean {
    try {
        const row = runtime.peers.get(nodeId);
        if (!row) {
            return false;
        }
        return parseStoredPeerCapabilities(row.capabilities).includes(PEER_CAPABILITY_GATEWAY_MOVE);
    } catch {
        return false;
    }
}

function peerSupportsGateway(runtime: Runtime, nodeId: string): boolean {
    try {
        const row = runtime.peers.get(nodeId);
        if (!row) {
            return false;
        }
        return parseStoredPeerCapabilities(row.capabilities).includes(PEER_CAPABILITY_GATEWAY);
    } catch {
        return false;
    }
}

function requirePeerScopes(runtime: Runtime, nodeId: string, scopes: ApiScope[], label: string): void {
    const row = runtime.peers.get(nodeId);
    if (!row) {
        throw new StackMoveError("Unknown node: " + nodeId);
    }
    const granted = parseStoredPeerScopes(row.scopes);
    const missing = scopes.filter((scope) => !hasScope(granted, scope));
    if (missing.length > 0) {
        throw new StackMoveError(
            `Target node '${label}' does not grant the ${missing.join(", ")} scope(s) required for a gateway-aware move`,
        );
    }
}

export async function assertRemoteSourceHasNoGatewayRoutes(runtime: Runtime, source: string, stackName: string): Promise<void> {
    if (source.length === 0 || !peerSupportsGateway(runtime, source)) {
        return;
    }
    let reply: Record<string, unknown>;
    try {
        reply = await callPeer(runtime, source, "getGatewayStatus", [stackName], PEER_CALL_TIMEOUT_MS);
    } catch (error) {
        throw new StackMoveError(
            `Unable to inspect gateway routes on source node '${source}' for stack '${stackName}': ${messageOf(error)}`,
        );
    }
    if (reply.ok !== true) {
        throw new StackMoveError(
            `Unable to inspect gateway routes on source node '${source}' for stack '${stackName}': ${errorText(reply)}`,
        );
    }
    const status = reply.status;
    const routes = isRecord(status) && Array.isArray(status.routes) ? status.routes : [];
    // Only local/backend routes are owned by the moved stack. Entry routes mirror a
    // remote backend and follow announcements, so they do not make the move
    // gateway-aware (matching the coordinator-local route selection).
    const enabledRoutes = routes.filter(
        (entry) =>
            isRecord(entry) &&
            entry.kind === "stack" &&
            entry.enabled !== false &&
            (entry.role === undefined || entry.role === "local" || entry.role === "backend"),
    );
    if (enabledRoutes.length > 0) {
        const ids = enabledRoutes.map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : "?")).join(", ");
        throw new StackMoveError(
            `Stack '${stackName}' has enabled local/backend gateway route(s) (${ids}) on source node '${source}'; gateway-aware moves must start from the node that owns the routes`,
        );
    }
}

function moveRouteSpec(entry: GatewaySuspendedRoute): GatewayMoveRouteInput {
    const route = entry.route;
    if (route.kind !== "stack" || (route.role !== "local" && route.role !== "backend")) {
        throw new StackMoveError(`Gateway route ${route.id} cannot be moved (only local/backend stack routes are supported)`);
    }
    return {
        id: route.id,
        role: route.role,
        stack: route.stack,
        service: route.service,
        targetPort: route.targetPort,
        ingressMode: route.ingressMode,
        hostnames: [...route.hostnames],
        listenPort: route.listenPort,
        healthChecks: route.healthChecks,
        healthPath: route.healthPath,
        healthIntervalMs: route.healthIntervalMs,
        healthTimeoutMs: route.healthTimeoutMs,
        algorithm: route.algorithm,
        tlsMode: route.tlsMode,
        tlsCertRef: route.tlsCertRef,
        ...(entry.staticCertificate ? { staticCertificate: { ...entry.staticCertificate } } : {}),
    };
}

function formatPlacementReasons(reasons: { code: string; service: string | null; message: string }[]): string {
    return reasons.map((reason) => `[${reason.code}${reason.service ? " " + reason.service : ""}] ${reason.message}`).join("; ");
}

/**
 * Gate a move/drain of a stack that currently has live gateway routes:
 * evaluate the phase 3a movable guard with live replica/target facts, retract the
 * affected routes and wait for in-flight requests. Returns null for stacks with
 * no enabled local/backend gateway routes so the existing move flow stays
 * unchanged; entry routes mirror a remote backend and follow announcements.
 */
export async function prepareGatewayMove(
    runtime: Runtime,
    sink: TerminalSink,
    stackName: string,
    target: string,
): Promise<GatewayMovePlan | null> {
    void sink;
    const gateway = gatewayOf(runtime);
    if (!gateway) {
        return null;
    }
    if (!STACK_NAME_RE.test(stackName)) {
        return null;
    }
    // Entry routes mirror a remote backend publication and follow announcements;
    // they are not owned by a local stack and do not make the move gateway-aware.
    const routes = gateway.getEnabledStackRoutes(stackName).filter((route) => route.role === "local" || route.role === "backend");
    if (routes.length === 0) {
        return null;
    }
    if (target.length === 0) {
        throw new StackMoveError("Gateway-aware moves require a peer target node");
    }
    const targetRow = runtime.peers.get(target);
    if (!targetRow) {
        throw new StackMoveError("Unknown node: " + target);
    }
    const targetLabel = targetRow.name && targetRow.name.length > 0 ? targetRow.name : target;
    if (!peerSupportsGatewayMove(runtime, target)) {
        throw new StackMoveError(
            `Target node '${targetLabel}' does not support gateway-aware moves (gateway-move-v1 is required for stacks with enabled local/backend gateway routes)`,
        );
    }
    requirePeerScopes(runtime, target, ["read", "write", "admin"], targetLabel);

    // Fail closed before touching the source if the target already owns a route
    // for this stack (for example an entry route mirroring the publication).
    let targetStatusReply: Record<string, unknown>;
    try {
        targetStatusReply = await callPeer(runtime, target, "getGatewayStatus", [stackName], PEER_CALL_TIMEOUT_MS);
    } catch (error) {
        throw new StackMoveError(`Unable to inspect target gateway routes for stack '${stackName}': ${messageOf(error)}`);
    }
    if (targetStatusReply.ok !== true) {
        throw new StackMoveError(`Unable to inspect target gateway routes for stack '${stackName}': ${errorText(targetStatusReply)}`);
    }
    const targetStatus = targetStatusReply.status;
    const targetRoutes = isRecord(targetStatus) && Array.isArray(targetStatus.routes) ? targetStatus.routes : null;
    if (targetRoutes === null) {
        throw new StackMoveError(`Target node returned an invalid gateway status for stack '${stackName}'`);
    }
    if (isRecord(targetStatus) && targetStatus.enabled === false) {
        throw new StackMoveError(`Target node '${targetLabel}' has the Impila gateway disabled; enable it before a gateway-aware move`);
    }
    if (targetRoutes.length > 0) {
        throw new StackMoveError(
            `Target node '${targetLabel}' already has a gateway route for stack '${stackName}'; remove it before a gateway-aware move`,
        );
    }

    let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
    try {
        stack = await runtime.stackService.getStack(stackName);
    } catch (error) {
        throw new StackMoveError(messageOf(error) || "Stack not found");
    }
    const compose = stack.composeYAML;
    const analysis = analyzeGatewayPlacementCompose(compose);
    const services = analysis.services.map((service) => service.service);
    let health: Record<string, GatewayPlacementHealth>;
    try {
        health = await gateway.collectMovePlacementFacts(stackName, services, routes);
    } catch (error) {
        throw new StackMoveError(
            `Cannot verify gateway-aware move eligibility for stack '${stackName}': live facts are missing or invalid (${messageOf(error)})`,
        );
    }
    const eligibility = evaluateGatewayPlacement({ compose, health });
    if (!eligibility.eligible) {
        throw new StackMoveError(
            `Stack '${stackName}' is not eligible for a gateway-aware move: ${formatPlacementReasons(eligibility.reasons)}. ` +
                `Mark every service movable with labels.impila.movable=true or x-impila.movable=true and satisfy the placement guards.`,
        );
    }

    let suspended: GatewaySuspendedRoute[];
    try {
        suspended = await gateway.suspendStackRoutesForMove(stackName);
    } catch (error) {
        throw new StackMoveError(`Failed to retract gateway routes for stack '${stackName}': ${messageOf(error)}`);
    }
    if (suspended.length === 0) {
        return null;
    }
    const routeIds = suspended.map((entry) => entry.route.id);
    let wait: Awaited<ReturnType<GatewayService["waitForRouteDrain"]>>;
    try {
        wait = await gateway.waitForRouteDrain(routeIds);
    } catch (error) {
        try {
            await gateway.restoreSuspendedRoutes(suspended);
        } catch (rollbackError) {
            log.error(
                "gateway-move",
                `Failed to restore source routes for stack ${stackName} after drain check error: ${messageOf(rollbackError)}`,
            );
        }
        throw new StackMoveError(
            `Cannot move stack '${stackName}' safely: gateway drain check failed (${messageOf(error)}). The source routes were restored.`,
        );
    }
    if (!wait.drained) {
        let restoreNote = "The source routes were restored.";
        try {
            await gateway.restoreSuspendedRoutes(suspended);
        } catch (error) {
            restoreNote = `Restoring the source routes also failed: ${messageOf(error)}`;
        }
        log.warn(
            "gateway-move",
            `Aborted gateway-aware move of stack ${stackName}: ${wait.reason ?? "gateway routes did not drain"} (${restoreNote})`,
        );
        throw new StackMoveError(
            `Cannot move stack '${stackName}' safely: ${wait.reason ?? "gateway routes did not drain"}. ${restoreNote}`,
        );
    }
    log.info(
        "gateway-move",
        `Gateway-aware move of stack ${stackName}: retracted route(s) ${routeIds.join(", ")}, drained in ${wait.waitedMs}ms; starting move to ${targetLabel}`,
    );

    let specs: GatewayMoveRouteInput[];
    try {
        specs = suspended.map(moveRouteSpec);
    } catch (error) {
        let restoreNote = "The source routes were restored.";
        try {
            await gateway.restoreSuspendedRoutes(suspended);
        } catch (restoreError) {
            restoreNote = `Restoring the source routes also failed: ${messageOf(restoreError)}`;
        }
        throw new StackMoveError(`${messageOf(error)}. ${restoreNote}`);
    }
    const plan: GatewayMovePlan = {
        stackName,
        target,
        routes: suspended,
        committed: false,
        async activateTarget(): Promise<void> {
            const activated: string[] = [];
            for (const spec of specs) {
                let reply: Record<string, unknown>;
                try {
                    reply = await callPeer(
                        runtime,
                        target,
                        GATEWAY_MOVE_ROUTE_EVENT,
                        [stackName, { route: spec }],
                        GATEWAY_MOVE_ROUTE_TIMEOUT_MS,
                    );
                } catch (error) {
                    await plan.rollbackTarget();
                    throw new StackMoveError(
                        `Failed to activate gateway route ${spec.id} on target node '${targetLabel}': ${messageOf(error)}`,
                    );
                }
                if (reply.ok !== true) {
                    await plan.rollbackTarget();
                    throw new StackMoveError(
                        `Failed to activate gateway route ${spec.id} on target node '${targetLabel}': ${errorText(reply)}`,
                    );
                }
                activated.push(spec.id);
            }
            log.info(
                "gateway-move",
                `Destination gateway health gate passed; route(s) ${activated.join(", ")} enabled on ${targetLabel} for stack ${stackName}`,
            );
            plan.committed = true;
        },
        async rollbackTarget(): Promise<void> {
            for (const spec of specs) {
                try {
                    const reply = await callPeer(runtime, target, "deleteGatewayRoute", [stackName, spec.id], PEER_CALL_TIMEOUT_MS);
                    if (reply.ok !== true) {
                        log.debug("gateway-move", `Target route ${spec.id} cleanup reply: ${errorText(reply)}`);
                    }
                } catch (error) {
                    log.warn("gateway-move", `Failed to remove target gateway route ${spec.id} during rollback: ${messageOf(error)}`);
                }
            }
        },
        async restoreSource(): Promise<void> {
            await gateway.restoreSuspendedRoutes(suspended);
        },
        async completeSourceAfterMove(keepSource: boolean): Promise<void> {
            if (keepSource) {
                await gateway.restoreSuspendedRoutes(suspended);
                log.info("gateway-move", `Restored source gateway route(s) ${routeIds.join(", ")} for cloned stack ${stackName}`);
                return;
            }
            await gateway.removeStackRoutesAfterMove(stackName, { preserveStaticCertificates: true });
        },
    };
    return plan;
}
