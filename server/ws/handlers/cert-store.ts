import { ValidationError, callbackError } from "../../util";
import { GATEWAY_CERTSTORE_CAPABILITY } from "../../../common/gateway";
import { parseStoredPeerCapabilities } from "../../services/peers";
import type { RpcContext, RpcHandler } from "../context";

function requireCertStorePeer(ctx: RpcContext): string {
    if (!("peerNodeId" in ctx.session) || typeof ctx.session.peerNodeId !== "string" || ctx.session.peerNodeId.length === 0) {
        throw new ValidationError("Certificate store events are only accepted from paired peers");
    }
    const peerNodeId = ctx.session.peerNodeId;
    const row = ctx.runtime.peers.get(peerNodeId);
    if (!row || !parseStoredPeerCapabilities(row.capabilities).includes(GATEWAY_CERTSTORE_CAPABILITY)) {
        throw new ValidationError("Peer does not advertise gateway-certstore-v1");
    }
    return peerNodeId;
}

const gatewayCertStorePut: RpcHandler = async (ctx, args, reply) => {
    try {
        const peerNodeId = requireCertStorePeer(ctx);
        reply(ctx.runtime.certStore.receivePeerPut(peerNodeId, (args as unknown[])[0]));
    } catch (error) {
        callbackError(error, reply);
    }
};

const gatewayCertStoreGet: RpcHandler = async (ctx, args, reply) => {
    try {
        requireCertStorePeer(ctx);
        reply(ctx.runtime.certStore.getForPeer((args as unknown[])[0]));
    } catch (error) {
        callbackError(error, reply);
    }
};

const gatewayCertStoreList: RpcHandler = async (ctx, args, reply) => {
    try {
        requireCertStorePeer(ctx);
        reply(ctx.runtime.certStore.listForPeer((args as unknown[])[0], (args as unknown[])[1] === true));
    } catch (error) {
        callbackError(error, reply);
    }
};

const gatewayCertStoreSync: RpcHandler = async (ctx, args, reply) => {
    try {
        const peerNodeId = requireCertStorePeer(ctx);
        const result = await ctx.runtime.certStore.receivePeerSync(peerNodeId, (args as unknown[])[0]);
        reply(result);
    } catch (error) {
        callbackError(error, reply);
    }
};

const gatewayCertLock: RpcHandler = async (ctx, args, reply) => {
    try {
        const peerNodeId = requireCertStorePeer(ctx);
        reply(ctx.runtime.certStore.handlePeerLock(peerNodeId, (args as unknown[])[0]));
    } catch (error) {
        callbackError(error, reply);
    }
};

export const certStoreHandlers: Record<string, RpcHandler> = {
    gatewayCertStorePut,
    gatewayCertStoreGet,
    gatewayCertStoreList,
    gatewayCertStoreSync,
    gatewayCertLock,
};
