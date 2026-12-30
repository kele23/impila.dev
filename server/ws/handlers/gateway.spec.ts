import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { ValidationError } from "../../util";
import { gatewayHandlers } from "./gateway";

const gatewayMocks = {
    getStatus: vi.fn(),
    saveRoute: vi.fn(),
    deleteRoute: vi.fn(),
    getOverview: vi.fn(),
    saveSettings: vi.fn(),
    activateMovedRoute: vi.fn(),
};
const requireStackAccess = vi.fn();
const requireAdmin = vi.fn();
const sendStackList = vi.fn(async () => undefined);

function makeContext(peerAuthorized = false) {
    return {
        runtime: {
            gateway: gatewayMocks,
            authz: { requireStackAccess, requireAdmin },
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
    gatewayMocks.getOverview.mockResolvedValue({ settings: {}, gateway: {}, routes: [] });
    gatewayMocks.saveSettings.mockResolvedValue({ enabled: true });
    gatewayMocks.activateMovedRoute.mockResolvedValue({
        route: { id: "route-1", enabled: true },
        health: { healthy: true, targets: [] },
    });
});

describe("gateway WS handlers", () => {
    it("exposes the gateway events", () => {
        expect(Object.keys(gatewayHandlers).sort()).toEqual([
            "deleteGatewayEndpointRoute",
            "deleteGatewayRoute",
            "gatewayMoveRoute",
            "getGatewayOverview",
            "getGatewayStatus",
            "saveGatewayEndpointRoute",
            "saveGatewayRoute",
            "saveGatewaySettings",
        ]);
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

    it("activates a moved route for authorized peers and reports health", async () => {
        const payload = { route: { id: "route-1", role: "local", stack: "app", service: "web" } };
        const replies = await call(gatewayHandlers.gatewayMoveRoute, makeContext(true), ["app", payload]);
        expect(requireStackAccess).not.toHaveBeenCalled();
        expect(gatewayMocks.activateMovedRoute).toHaveBeenCalledWith("app", payload);
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(replies).toEqual([
            {
                ok: true,
                route: { id: "route-1", enabled: true },
                health: { healthy: true, targets: [] },
            },
        ]);
        gatewayMocks.activateMovedRoute.mockRejectedValueOnce(new ValidationError("route not found"));
        const failed = await call(gatewayHandlers.gatewayMoveRoute, makeContext(true), ["app", payload]);
        expect(failed[0]).toMatchObject({ ok: false, msg: "route not found" });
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

    it("returns the node-wide overview and requires admin", async () => {
        const replies = await call(gatewayHandlers.getGatewayOverview, makeContext(), []);
        expect(requireAdmin).toHaveBeenCalledWith(7);
        expect(gatewayMocks.getOverview).toHaveBeenCalledTimes(1);
        expect(replies).toEqual([{ ok: true, overview: { settings: {}, gateway: {}, routes: [] } }]);
    });

    it("saves endpoint routes with admin rights and forces endpoint kind", async () => {
        gatewayMocks.saveRoute.mockResolvedValueOnce({ id: "endpoint-1", kind: "endpoint", stack: "", service: "dsh" });
        const input = { name: "dsh", ingressMode: "hostname", hostnames: ["dsh.home"], upstreams: ["192.168.68.121:6324"] };
        const replies = await call(gatewayHandlers.saveGatewayEndpointRoute, makeContext(), [input]);
        expect(requireAdmin).toHaveBeenCalledWith(7);
        expect(gatewayMocks.saveRoute).toHaveBeenCalledWith({ ...input, kind: "endpoint" });
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(replies[0]).toMatchObject({ ok: true, route: { id: "endpoint-1", kind: "endpoint" } });
    });

    it("rejects endpoint payloads that belong to a stack and invalid objects", async () => {
        let replies = await call(gatewayHandlers.saveGatewayEndpointRoute, makeContext(), ["nope"]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "Gateway route must be an object" });
        replies = await call(gatewayHandlers.saveGatewayEndpointRoute, makeContext(), [{ stack: "app", name: "dsh" }]);
        expect(replies[0]).toMatchObject({ ok: false, msg: "Endpoint routes do not belong to a stack" });
        expect(gatewayMocks.saveRoute).not.toHaveBeenCalled();
    });

    it("deletes only endpoint routes", async () => {
        const replies = await call(gatewayHandlers.deleteGatewayEndpointRoute, makeContext(), ["endpoint-1"]);
        expect(requireAdmin).toHaveBeenCalledWith(7);
        expect(gatewayMocks.deleteRoute).toHaveBeenCalledWith("endpoint-1", undefined, "endpoint");
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(replies[0]).toMatchObject({ ok: true });
    });

    it("saves gateway settings and skips admin checks for peer calls", async () => {
        const replies = await call(gatewayHandlers.saveGatewaySettings, makeContext(), [{ enabled: false }]);
        expect(requireAdmin).toHaveBeenCalledWith(7);
        expect(gatewayMocks.saveSettings).toHaveBeenCalledWith({ enabled: false });
        expect(replies[0]).toMatchObject({ ok: true, settings: { enabled: true } });
        requireAdmin.mockClear();
        await call(gatewayHandlers.saveGatewaySettings, makeContext(true), [{ enabled: true }]);
        expect(requireAdmin).not.toHaveBeenCalled();
    });
});
