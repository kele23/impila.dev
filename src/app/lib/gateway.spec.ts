import { beforeEach, describe, expect, it, vi } from "vitest";

const { agentAck } = vi.hoisted(() => ({ agentAck: vi.fn() }));

vi.mock("./socket", () => ({ agentAck }));

import { deleteGatewayRoute, getGatewayStatus, saveGatewayRoute } from "./gateway";

beforeEach(() => {
    agentAck.mockReset();
    agentAck.mockResolvedValue({ ok: true });
});

describe("gateway RPC wrappers", () => {
    it("requests the status for the stack and endpoint", async () => {
        await getGatewayStatus("demo", "node-b");
        expect(agentAck).toHaveBeenCalledWith("node-b", "getGatewayStatus", "demo");
    });

    it("defaults the endpoint to the local node", async () => {
        await getGatewayStatus("demo");
        expect(agentAck).toHaveBeenCalledWith("", "getGatewayStatus", "demo");
    });

    it("sends the stack and route input to saveGatewayRoute", async () => {
        const input = { id: "route-1", enabled: false };
        await saveGatewayRoute("demo", input, "node-b");
        expect(agentAck).toHaveBeenCalledWith("node-b", "saveGatewayRoute", "demo", input);
    });

    it("sends the stack and route id to deleteGatewayRoute", async () => {
        await deleteGatewayRoute("demo", "route-1", "node-b");
        expect(agentAck).toHaveBeenCalledWith("node-b", "deleteGatewayRoute", "demo", "route-1");
    });

    it("passes the server response through", async () => {
        agentAck.mockResolvedValue({ ok: false, msg: "Gateway route not found" });
        await expect(deleteGatewayRoute("demo", "missing")).resolves.toEqual({ ok: false, msg: "Gateway route not found" });
    });
});
