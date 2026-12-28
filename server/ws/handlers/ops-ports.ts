import type { RpcHandler, RpcReply } from "../context";
import { getLocalPortInventory } from "../../services/port-inventory";

function fail(reply: RpcReply, error: unknown) {
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

/**
 * Peer-only handler: lets a paired node read this node's host port inventory.
 * Browser sessions must go through the admin top-level getOpsPorts event. The
 * `port-inventory-v1` capability is checked on the calling node before use.
 */
const nodePorts: RpcHandler = async (ctx, _args, reply) => {
    try {
        if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
            throw new Error("nodePorts is only allowed over a peer tunnel");
        }
        const ports = await getLocalPortInventory(ctx.runtime);
        reply({ ok: true, ports });
    } catch (error) {
        fail(reply, error);
    }
};

export const nodePortsHandlers: Record<string, RpcHandler> = {
    nodePorts,
};
