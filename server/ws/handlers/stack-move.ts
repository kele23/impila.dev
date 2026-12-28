import type { RpcHandler, RpcReply } from "../context";
import { log } from "../../log";
import { drainNode } from "../../services/drain";
import { previewMoveStackPorts } from "../../services/port-inventory";
import { moveStack, StackMoveError } from "../../services/stack-move";

function asObject(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new StackMoveError("Request data must be an object");
    }
    return value as Record<string, unknown>;
}

function replyError(reply: RpcReply, error: unknown) {
    if (!(error instanceof StackMoveError)) {
        log.warn("stack-move", error instanceof Error ? error.message : String(error));
    }
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

const moveStackHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = asObject(args[0]);
        const result = await moveStack(ctx.runtime, ctx.session, user.id, {
            stackName: data.stackName,
            source: data.source ?? "",
            target: data.target ?? "",
            copyData: data.copyData,
            keepSource: data.keepSource,
            portRemap: data.portRemap,
        });
        reply({ ok: true, ...result });
    } catch (error) {
        replyError(reply, error);
    }
};

const PREVIEW_ALLOWED_FIELDS = new Set(["stackName", "source", "target"]);

const previewMoveStackPortsHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = asObject(args[0]);
        for (const key of Object.keys(data)) {
            if (!PREVIEW_ALLOWED_FIELDS.has(key)) {
                throw new StackMoveError("Unknown request field: " + key);
            }
        }
        if (typeof data.stackName !== "string" || data.stackName.trim().length === 0) {
            throw new StackMoveError("stackName must be a non-empty string");
        }
        const source = data.source === undefined ? "" : data.source;
        const target = data.target === undefined ? "" : data.target;
        if (typeof source !== "string" || typeof target !== "string") {
            throw new StackMoveError("Source and target nodes must be strings");
        }
        const preview = await previewMoveStackPorts(ctx.runtime, user.id, {
            stackName: data.stackName,
            source,
            target,
        });
        reply({ ok: true, ...preview });
    } catch (error) {
        replyError(reply, error);
    }
};

const drainNodeHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        const user = ctx.runtime.authz.requireUser(ctx.session.userID);
        const data = asObject(args[0]);
        const result = await drainNode(ctx.runtime, ctx.session, user.id, {
            target: data.target,
            dryRun: data.dryRun,
            keepSource: data.keepSource,
            stackNames: data.stacks ?? data.stackNames,
            portRemaps: data.portRemaps,
        });
        reply({ ok: true, ...result });
    } catch (error) {
        replyError(reply, error);
    }
};

export const stackMoveHandlers: Record<string, RpcHandler> = {
    moveStack: moveStackHandler,
    previewMoveStackPorts: previewMoveStackPortsHandler,
    drainNode: drainNodeHandler,
};
