import type { RpcHandler, RpcReply } from "../context";
import { getLocalOpsInventory } from "../../services/ops-inventory";

function fail(reply: RpcReply, error: unknown) {
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

/**
 * Peer-only handler: lets a paired node read this node's capacity inventory.
 * Browser sessions must go through the admin top-level getOpsInventory event.
 */
const nodeInventory: RpcHandler = async (ctx, _args, reply) => {
    try {
        if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
            throw new Error("nodeInventory is only allowed over a peer tunnel");
        }
        const inventory = await getLocalOpsInventory(ctx.runtime);
        reply({ ok: true, inventory });
    } catch (error) {
        fail(reply, error);
    }
};

export const nodeInventoryHandlers: Record<string, RpcHandler> = {
    nodeInventory,
};
