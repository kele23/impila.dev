import type { RpcHandler, RpcReply } from "../context";
import { log } from "../../log";
import { drainNode } from "../../services/drain";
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
        });
        reply({ ok: true, ...result });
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
        });
        reply({ ok: true, ...result });
    } catch (error) {
        replyError(reply, error);
    }
};

export const stackMoveHandlers: Record<string, RpcHandler> = {
    moveStack: moveStackHandler,
    drainNode: drainNodeHandler,
};
