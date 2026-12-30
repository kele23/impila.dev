import type { RpcHandler, RpcReply } from "../context";
import { log } from "../../log";
import { ValidationError } from "../../util";
import { getOpsConfigPublic, setOpsConfig } from "../../services/ops-config";
import { listAlertEvents, testAlertChannel as runAlertChannelTest } from "../../services/ops-alerts";
import { listOpsRuns } from "../../services/ops-runs";
import { getOpsInventory } from "../../services/ops-inventory";
import { getOpsPorts } from "../../services/port-inventory";
import { runOpsPolicyTick } from "../../services/ops-policies";
import { runOpsAutoPlacement } from "../../services/ops-auto-placement";
import { runOpsHygiene } from "../../services/ops-hygiene";
import { getOpsLogRotationStatus, runOpsLogRotation } from "../../services/ops-log-rotation";
import { executeGatewayPlacement, GatewayPlacementError, previewGatewayPlacement } from "../../services/gateway-placement-run";

function fail(reply: RpcReply, event: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("ops", event + " failed: " + message);
    if (error instanceof GatewayPlacementError) {
        const body: Record<string, unknown> = { ok: false, msg: message, code: error.code };
        if (error.details && Array.isArray(error.details.reasons)) {
            body.reasons = error.details.reasons;
        }
        if (error.details && typeof error.details.rollback === "string" && error.details.rollback.length > 0) {
            body.rollback = error.details.rollback;
        }
        if (error.details && typeof error.details.auditRunId === "number") {
            body.auditRunId = error.details.auditRunId;
        }
        reply(body);
        return;
    }
    reply({ ok: false, msg: message });
}

function placementOptions(value: unknown): { stackName: unknown } {
    if (value === undefined || value === null) {
        return { stackName: undefined };
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new ValidationError("Placement options must be an object");
    }
    const record = value as Record<string, unknown>;
    return { stackName: record.stackName };
}

function optionsArg(value: unknown): { limit?: unknown; kind?: unknown } {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new ValidationError("Options must be an object");
    }
    const record = value as Record<string, unknown>;
    return { limit: record.limit, kind: record.kind };
}

const getOpsConfig: RpcHandler = async (ctx, _args, reply) => {
    try {
        const config = await getOpsConfigPublic(ctx.runtime);
        reply({ ok: true, config });
    } catch (error) {
        fail(reply, "getOpsConfig", error);
    }
};

const setOpsConfigHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const [config] = args;
        const saved = await setOpsConfig(ctx.runtime, config);
        reply({ ok: true, config: saved });
    } catch (error) {
        fail(reply, "setOpsConfig", error);
    }
};

const listAlertEventsHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const options = optionsArg(args[0]);
        const events = listAlertEvents(ctx.runtime, options);
        reply({ ok: true, events });
    } catch (error) {
        fail(reply, "listAlertEvents", error);
    }
};

const listOpsRunsHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const options = optionsArg(args[0]);
        const runs = listOpsRuns(ctx.runtime, options);
        reply({ ok: true, runs });
    } catch (error) {
        fail(reply, "listOpsRuns", error);
    }
};

const testAlertChannel: RpcHandler = async (ctx, args, reply) => {
    try {
        const rawOptions = args[0];
        let options: { channel?: unknown } = {};
        if (rawOptions !== undefined && rawOptions !== null) {
            if (typeof rawOptions !== "object" || Array.isArray(rawOptions)) {
                throw new ValidationError("Test options must be an object");
            }
            options = { channel: (rawOptions as Record<string, unknown>).channel };
        }
        const result = await runAlertChannelTest(ctx.runtime, options, new Date());
        const response: Record<string, unknown> = { ok: true, delivered: result.delivered, results: result.results };
        if (!result.delivered && result.error !== undefined) {
            response.error = result.error;
        }
        reply(response);
    } catch (error) {
        fail(reply, "testAlertChannel", error);
    }
};

const runOpsTask: RpcHandler = async (ctx, args, reply) => {
    try {
        const [options] = args;
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
            throw new ValidationError("Task options must be an object");
        }
        const task = (options as Record<string, unknown>).task;
        if (task !== "update-check" && task !== "prune" && task !== "log-rotation" && task !== "placement-auto") {
            throw new ValidationError("Task must be update-check, prune, log-rotation or placement-auto");
        }
        if (task === "update-check") {
            await runOpsPolicyTick(ctx.runtime, new Date(), { manual: true });
            reply({ ok: true, task, run: null });
            return;
        }
        if (task === "placement-auto") {
            await runOpsAutoPlacement(ctx.runtime, new Date());
            reply({ ok: true, task, run: null });
            return;
        }
        const run =
            task === "prune"
                ? await runOpsHygiene(ctx.runtime, new Date(), { manual: true })
                : await runOpsLogRotation(ctx.runtime, new Date(), { manual: true });
        reply({ ok: true, task, run });
    } catch (error) {
        fail(reply, "runOpsTask", error);
    }
};

const getOpsLogRotationStatusHandler: RpcHandler = async (ctx, _args, reply) => {
    try {
        const status = await getOpsLogRotationStatus(ctx.runtime, new Date());
        reply({ ok: true, status });
    } catch (error) {
        fail(reply, "getOpsLogRotationStatus", error);
    }
};

const getOpsInventoryHandler: RpcHandler = async (ctx, _args, reply) => {
    try {
        const inventory = await getOpsInventory(ctx.runtime);
        reply({ ok: true, inventory });
    } catch (error) {
        fail(reply, "getOpsInventory", error);
    }
};

const getOpsPortsHandler: RpcHandler = async (ctx, _args, reply) => {
    try {
        const nodes = await getOpsPorts(ctx.runtime);
        reply({ ok: true, nodes });
    } catch (error) {
        fail(reply, "getOpsPorts", error);
    }
};

const previewGatewayPlacementHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const options = placementOptions(args[0]);
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const plan = await previewGatewayPlacement(ctx.runtime, user.id, { stackName: options.stackName });
        reply({ ok: true, placement: plan });
    } catch (error) {
        fail(reply, "previewGatewayPlacement", error);
    }
};

const executeGatewayPlacementHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const options = placementOptions(args[0]);
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const result = await executeGatewayPlacement(ctx.runtime, ctx.session, user.id, {
            stackName: options.stackName,
        });
        reply({ ok: true, ...result });
    } catch (error) {
        fail(reply, "executeGatewayPlacement", error);
    }
};

const getSelfUpdateStatus: RpcHandler = async (ctx, _args, reply) => {
    try {
        const status = await ctx.runtime.selfUpdate.getStatus();
        reply({ ok: true, status });
    } catch (error) {
        fail(reply, "getSelfUpdateStatus", error);
    }
};

const runSelfUpdate: RpcHandler = async (ctx, args, reply) => {
    try {
        const [options] = args;
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
            throw new ValidationError("Self-update options must be an object");
        }
        const action = (options as Record<string, unknown>).action;
        if (action !== "check" && action !== "apply") {
            throw new ValidationError("Self-update action must be check or apply");
        }
        let status = await ctx.runtime.selfUpdate.check();
        if (action === "apply" && status.updateAvailable) {
            status = await ctx.runtime.selfUpdate.apply();
        }
        reply({ ok: true, action, status });
    } catch (error) {
        fail(reply, "runSelfUpdate", error);
    }
};

/**
 * Node-local ops events also reachable as agent events, so an admin can target
 * a paired node (the peer must grant the admin scope). Kept separate from
 * getOpsInventory/getOpsPorts, which aggregate the whole cluster and would
 * recurse if forwarded over a peer tunnel.
 */
export const nodeOpsHandlers: Record<string, RpcHandler> = {
    getOpsConfig,
    setOpsConfig: setOpsConfigHandler,
    getOpsLogRotationStatus: getOpsLogRotationStatusHandler,
    listAlertEvents: listAlertEventsHandler,
    listOpsRuns: listOpsRunsHandler,
    testAlertChannel,
    runOpsTask,
    getSelfUpdateStatus,
    runSelfUpdate,
};

/** Top-level ops events; the dispatcher keeps every one of them admin-only. */
export const opsHandlers: Record<string, RpcHandler> = {
    ...nodeOpsHandlers,
    getOpsInventory: getOpsInventoryHandler,
    getOpsPorts: getOpsPortsHandler,
    previewGatewayPlacement: previewGatewayPlacementHandler,
    executeGatewayPlacement: executeGatewayPlacementHandler,
};
