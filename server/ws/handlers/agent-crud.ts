import { callbackError, callbackResult, checkLogin } from "../../util";
import type { RpcHandler } from "../context";
import { log } from "../../log";
import type { LooseObject } from "../../../common/util-common";

const addAgent: RpcHandler = async (ctx, args, reply) => {
    const [requestData] = args;
    try {
        log.debug("manage-agent-socket-handler", "addAgent");
        checkLogin(ctx.session);

        if (typeof requestData !== "object") {
            throw new Error("Data must be an object");
        }

        const data = requestData as LooseObject;
        const manager = ctx.session.agentManager;
        await manager.test(data.url, data.username, data.password);
        await manager.add(data.url, data.username, data.password, data.name);

        // connect to the agent
        manager.connect(data.url, data.username, data.password);

        // Refresh other sockets: it is hard to control other browser sessions'
        // remote agent connections, so force a page refresh instead.
        ctx.runtime.disconnectAllSocketClients(undefined, ctx.session.id);
        await manager.sendAgentList();

        callbackResult(
            {
                ok: true,
                msg: "agentAddedSuccessfully",
                msgi18n: true,
            },
            reply,
        );
    } catch (e) {
        callbackError(e, reply);
    }
};

const removeAgent: RpcHandler = async (ctx, args, reply) => {
    const [url] = args;
    try {
        log.debug("manage-agent-socket-handler", "removeAgent");
        checkLogin(ctx.session);

        if (typeof url !== "string") {
            throw new Error("URL must be a string");
        }

        const manager = ctx.session.agentManager;
        await manager.remove(url);

        ctx.runtime.disconnectAllSocketClients(undefined, ctx.session.id);
        await manager.sendAgentList();

        callbackResult(
            {
                ok: true,
                msg: "agentRemovedSuccessfully",
                msgi18n: true,
            },
            reply,
        );
    } catch (e) {
        callbackError(e, reply);
    }
};

const updateAgent: RpcHandler = async (ctx, args, reply) => {
    const [url, updatedName] = args;
    try {
        log.debug("manage-agent-socket-handler", "updateAgent");
        checkLogin(ctx.session);

        const manager = ctx.session.agentManager;
        await manager.update(url as string, updatedName as string);

        ctx.runtime.disconnectAllSocketClients(undefined, ctx.session.id);
        await manager.sendAgentList();

        callbackResult(
            {
                ok: true,
                msg: "agentUpdatedSuccessfully",
                msgi18n: true,
            },
            reply,
        );
    } catch (e) {
        callbackError(e, reply);
    }
};

export const agentCrudHandlers: Record<string, RpcHandler> = {
    addAgent,
    removeAgent,
    updateAgent,
};
