import type { RpcHandler, RpcReply } from "../context";
import { getLocalPortInventory, type PortInventoryOptions } from "../../services/port-inventory";

function fail(reply: RpcReply, error: unknown) {
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error) });
}

function inventoryOptions(raw: unknown): PortInventoryOptions | undefined {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return undefined;
    }
    return (raw as Record<string, unknown>).fresh === true ? { fresh: true } : undefined;
}

/**
 * Peer-only handler: lets a paired node read this node's host port inventory.
 * Browser sessions must go through the admin top-level getOpsPorts event. The
 * `port-inventory-v1` capability is checked on the calling node before use.
 * An optional args object `{ fresh: true }` bypasses the local inventory cache;
 * peers that do not understand it ignore the extra argument.
 */
const nodePorts: RpcHandler = async (ctx, args, reply) => {
    try {
        if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
            throw new Error("nodePorts is only allowed over a peer tunnel");
        }
        const options = inventoryOptions(args[0]);
        const ports = options ? await getLocalPortInventory(ctx.runtime, options) : await getLocalPortInventory(ctx.runtime);
        reply({ ok: true, ports });
    } catch (error) {
        fail(reply, error);
    }
};

export const nodePortsHandlers: Record<string, RpcHandler> = {
    nodePorts,
};
