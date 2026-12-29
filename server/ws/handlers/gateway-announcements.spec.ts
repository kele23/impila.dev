import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { gatewayAnnouncementHandlers } from "./gateway-announcements";

const gatewayMocks = {
    receivePeerAnnouncements: vi.fn(),
};

function makeContext(peerNodeId?: string) {
    return {
        runtime: { gateway: gatewayMocks },
        session: {
            userID: 7,
            endpoint: "",
            ...(peerNodeId ? { peerNodeId, peerAuthorized: true } : {}),
        },
    } as unknown as RpcContext;
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

beforeEach(() => {
    vi.clearAllMocks();
    gatewayMocks.receivePeerAnnouncements.mockReturnValue({ accepted: 1, stored: true });
});

describe("gateway announcement WS handler", () => {
    it("exposes only the announcement event", () => {
        expect(Object.keys(gatewayAnnouncementHandlers)).toEqual(["gatewayAnnounceRoutes"]);
    });

    it("stores announcements from a peer session keyed by peerNodeId", async () => {
        const payload = { routes: [], endpoint: "node-a" };
        const replies = await call(gatewayAnnouncementHandlers.gatewayAnnounceRoutes, makeContext("node-a"), [payload]);
        expect(gatewayMocks.receivePeerAnnouncements).toHaveBeenCalledWith("node-a", payload);
        expect(replies).toEqual([{ ok: true, accepted: 1, stored: true }]);
    });

    it("returns the ignored reason for ineligible peers", async () => {
        gatewayMocks.receivePeerAnnouncements.mockReturnValueOnce({
            accepted: 0,
            stored: false,
            reason: "peer-not-eligible",
        });
        const replies = await call(gatewayAnnouncementHandlers.gatewayAnnounceRoutes, makeContext("node-old"), [{ routes: [] }]);
        expect(replies).toEqual([{ ok: true, accepted: 0, stored: false, reason: "peer-not-eligible" }]);
    });

    it("ignores calls from browser sessions", async () => {
        const replies = await call(gatewayAnnouncementHandlers.gatewayAnnounceRoutes, makeContext(), [{ routes: [] }]);
        expect(gatewayMocks.receivePeerAnnouncements).not.toHaveBeenCalled();
        expect(replies[0]).toMatchObject({ ok: false, msg: "Route announcements are only accepted from paired peers" });
    });
});
