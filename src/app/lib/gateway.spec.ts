import { beforeEach, describe, expect, it, vi } from "vitest";

const { agentAck } = vi.hoisted(() => ({ agentAck: vi.fn() }));

vi.mock("./socket", () => ({ agentAck }));

import {
    deleteGatewayEndpointRoute,
    deleteGatewayRoute,
    getGatewayOverview,
    getGatewayStatus,
    saveGatewayEndpointRoute,
    saveGatewayRoute,
    saveGatewaySettings,
} from "./gateway";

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

describe("node-wide gateway RPC wrappers", () => {
    it("requests the gateway overview from the local node", async () => {
        await getGatewayOverview();
        expect(agentAck).toHaveBeenCalledWith("", "getGatewayOverview");
    });

    it("sends the endpoint route input to saveGatewayEndpointRoute", async () => {
        const input = { id: "route-1", enabled: false };
        await saveGatewayEndpointRoute(input);
        expect(agentAck).toHaveBeenCalledWith("", "saveGatewayEndpointRoute", input);
    });

    it("sends the endpoint route id to deleteGatewayEndpointRoute", async () => {
        await deleteGatewayEndpointRoute("route-1");
        expect(agentAck).toHaveBeenCalledWith("", "deleteGatewayEndpointRoute", "route-1");
    });

    it("sends the settings patch to saveGatewaySettings", async () => {
        const patch = { enabled: true, acmeDirectory: null, dnsServers: ["1.1.1.1"] };
        await saveGatewaySettings(patch);
        expect(agentAck).toHaveBeenCalledWith("", "saveGatewaySettings", patch);
    });
});
