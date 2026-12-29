import { ValidationError, callbackError } from "../../util";
import type { RpcHandler } from "../context";

/** Only paired peers may send route announcements; browser sessions are ignored. */
const gatewayAnnounceRoutes: RpcHandler = async (ctx, args, reply) => {
    try {
        if (!("peerNodeId" in ctx.session) || typeof ctx.session.peerNodeId !== "string" || ctx.session.peerNodeId.length === 0) {
            throw new ValidationError("Route announcements are only accepted from paired peers");
        }
        const result = ctx.runtime.gateway.receivePeerAnnouncements(ctx.session.peerNodeId, (args as unknown[])[0]);
        reply({
            ok: true,
            accepted: result.accepted,
            stored: result.stored,
            ...(result.reason ? { reason: result.reason } : {}),
        });
    } catch (error) {
        callbackError(error, reply);
    }
};

export const gatewayAnnouncementHandlers: Record<string, RpcHandler> = {
    gatewayAnnounceRoutes,
};
