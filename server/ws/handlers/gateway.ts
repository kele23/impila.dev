import { ValidationError, callbackError } from "../../util";
import { log } from "../../log";
import type { RpcContext, RpcHandler } from "../context";

function requireGatewayStack(ctx: RpcContext, stackName: unknown, mode: "view" | "manage"): string {
    if (typeof stackName !== "string" || stackName.length === 0) {
        throw new ValidationError("Stack name must be a string");
    }
    // Peer calls were authorized by the peer scope check in PeerManager before
    // reaching this handler; browser calls are checked against local grants.
    if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
        ctx.runtime.authz.requireStackAccess(ctx.session.userID, ctx.session.endpoint ?? "", stackName, mode);
    }
    return stackName;
}

function notifyStackList(runtime: RpcContext["runtime"]) {
    void runtime.sendStackList().catch((error) => {
        log.error("gateway", error);
    });
}

const getGatewayStatus: RpcHandler = async (ctx, args, reply) => {
    try {
        const stackName = requireGatewayStack(ctx, args[0], "view");
        const status = await ctx.runtime.gateway.getStatus(stackName);
        reply({ ok: true, status });
    } catch (error) {
        callbackError(error, reply);
    }
};

const saveGatewayRoute: RpcHandler = async (ctx, args, reply) => {
    try {
        const stackName = requireGatewayStack(ctx, args[0], "manage");
        const raw = args[1];
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            throw new ValidationError("Gateway route must be an object");
        }
        const input = raw as Record<string, unknown>;
        if (input.stack !== undefined && input.stack !== stackName) {
            throw new ValidationError("The route stack does not match the request stack");
        }
        const route = await ctx.runtime.gateway.saveRoute({ ...input, stack: stackName });
        const status = await ctx.runtime.gateway.getStatus(stackName);
        notifyStackList(ctx.runtime);
        reply({ ok: true, route, status });
    } catch (error) {
        callbackError(error, reply);
    }
};

const deleteGatewayRoute: RpcHandler = async (ctx, args, reply) => {
    try {
        const stackName = requireGatewayStack(ctx, args[0], "manage");
        const route = await ctx.runtime.gateway.deleteRoute(args[1], stackName);
        const status = await ctx.runtime.gateway.getStatus(stackName);
        reply({ ok: true, route, status });
    } catch (error) {
        callbackError(error, reply);
    }
};

export const gatewayHandlers: Record<string, RpcHandler> = {
    getGatewayStatus,
    saveGatewayRoute,
    deleteGatewayRoute,
};
