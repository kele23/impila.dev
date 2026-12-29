import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { ValidationError } from "../../util";
import { gatewayHandlers } from "./gateway";

const gatewayMocks = {
    getStatus: vi.fn(),
    saveRoute: vi.fn(),
    deleteRoute: vi.fn(),
};
const requireStackAccess = vi.fn();
const sendStackList = vi.fn(async () => undefined);

function makeContext(peerAuthorized = false) {
    return {
        runtime: {
            gateway: gatewayMocks,
            authz: { requireStackAccess },
            sendStackList,
        },
        session: { userID: 7, endpoint: "", ...(peerAuthorized ? { peerAuthorized: true } : {}) },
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
    gatewayMocks.getStatus.mockResolvedValue({ stack: "app", routes: [] });
    gatewayMocks.saveRoute.mockResolvedValue({ id: "route-1", stack: "app" });
    gatewayMocks.deleteRoute.mockResolvedValue({ id: "route-1", stack: "app" });
});

describe("gateway WS handlers", () => {
    it("exposes the three gateway events", () => {
        expect(Object.keys(gatewayHandlers).sort()).toEqual(["deleteGatewayRoute", "getGatewayStatus", "saveGatewayRoute"]);
    });

    it("returns route status with a view grant", async () => {
        const replies = await call(gatewayHandlers.getGatewayStatus, makeContext(), ["app"]);
        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "app", "view");
        expect(gatewayMocks.getStatus).toHaveBeenCalledWith("app");
        expect(replies).toEqual([{ ok: true, status: { stack: "app", routes: [] } }]);
    });

    it("saves a route with a manage grant and refreshes the stack list", async () => {
        const input = { service: "web", targetPort: 3000, ingressMode: "hostname", hostnames: ["app.example.com"] };
        const replies = await call(gatewayHandlers.saveGatewayRoute, makeContext(), ["app", input]);
        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "app", "manage");
        expect(gatewayMocks.saveRoute).toHaveBeenCalledWith({ ...input, stack: "app" });
        expect(gatewayMocks.getStatus).toHaveBeenCalledWith("app");
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(replies).toEqual([{ ok: true, route: { id: "route-1", stack: "app" }, status: { stack: "app", routes: [] } }]);
    });

    it("deletes a route scoped to the request stack", async () => {
        const replies = await call(gatewayHandlers.deleteGatewayRoute, makeContext(), ["app", "route-1"]);
        expect(requireStackAccess).toHaveBeenCalledWith(7, "", "app", "manage");
        expect(gatewayMocks.deleteRoute).toHaveBeenCalledWith("route-1", "app");
        expect(replies).toEqual([{ ok: true, route: { id: "route-1", stack: "app" }, status: { stack: "app", routes: [] } }]);
    });

    it("skips local grants for peer-authorized calls", async () => {
        await call(gatewayHandlers.getGatewayStatus, makeContext(true), ["app"]);
        expect(requireStackAccess).not.toHaveBeenCalled();
        expect(gatewayMocks.getStatus).toHaveBeenCalledWith("app");
    });

    it("rejects invalid payloads and surfaces service errors", async () => {
        let replies = await call(gatewayHandlers.getGatewayStatus, makeContext(), [42]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "Stack name must be a string" });

        replies = await call(gatewayHandlers.saveGatewayRoute, makeContext(), ["app", "nope"]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "Gateway route must be an object" });

        replies = await call(gatewayHandlers.saveGatewayRoute, makeContext(), ["app", { stack: "other" }]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "The route stack does not match the request stack" });
        expect(gatewayMocks.saveRoute).not.toHaveBeenCalled();

        gatewayMocks.saveRoute.mockRejectedValueOnce(new ValidationError("route invalid"));
        replies = await call(gatewayHandlers.saveGatewayRoute, makeContext(), ["app", { service: "web" }]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "route invalid" });
        expect(sendStackList).not.toHaveBeenCalled();
    });
});
