import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { getLocalPortInventory } from "../../services/port-inventory";
import { nodePortsHandlers } from "./ops-ports";

vi.mock("../../services/port-inventory", () => ({ getLocalPortInventory: vi.fn() }));

const getLocalPortInventoryMock = vi.mocked(getLocalPortInventory);

beforeEach(() => {
    getLocalPortInventoryMock.mockReset();
});

function makeContext(session: Record<string, unknown>) {
    const runtime = { config: { stacksDir: "/stacks" } };
    return { runtime, session } as unknown as RpcContext;
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

describe("nodePorts peer handler", () => {
    it("exposes only nodePorts", () => {
        expect(Object.keys(nodePortsHandlers)).toEqual(["nodePorts"]);
    });

    it("returns the local inventory snapshot to an authorized peer", async () => {
        const snapshot = {
            nodeId: "node-a",
            entries: [
                {
                    stackName: "web",
                    service: "app",
                    protocol: "tcp" as const,
                    hostIp: null,
                    hostStart: 8080,
                    hostEnd: 8080,
                    hostPort: "8080",
                    running: true,
                },
            ],
            warnings: [{ stackName: "web", message: "unresolved" }],
            ingress: [
                {
                    stackName: "web",
                    service: "app",
                    host: "example.com",
                    source: "traefik" as const,
                    running: true,
                    nodeId: "node-a",
                },
            ],
        };
        getLocalPortInventoryMock.mockResolvedValue(snapshot);
        const ctx = makeContext({ id: "peer:node-b", peerNodeId: "node-b", peerAuthorized: true, userID: 0 });
        const replies = await call(nodePortsHandlers.nodePorts, ctx, []);
        expect(replies).toEqual([{ ok: true, ports: snapshot }]);
        expect(getLocalPortInventoryMock).toHaveBeenCalledWith(ctx.runtime);
    });

    it("passes an optional fresh option through to the local inventory reader", async () => {
        const snapshot = { nodeId: "node-a", entries: [], warnings: [], ingress: [] };
        getLocalPortInventoryMock.mockResolvedValue(snapshot);
        const ctx = makeContext({ id: "peer:node-b", peerNodeId: "node-b", peerAuthorized: true, userID: 0 });
        const replies = await call(nodePortsHandlers.nodePorts, ctx, [{ fresh: true }]);
        expect(replies).toEqual([{ ok: true, ports: snapshot }]);
        expect(getLocalPortInventoryMock).toHaveBeenCalledWith(ctx.runtime, { fresh: true });

        getLocalPortInventoryMock.mockClear();
        for (const args of [[{ fresh: false }], [null], ["fresh"], [true], [{ fresh: "yes" }]]) {
            getLocalPortInventoryMock.mockResolvedValue(snapshot);
            expect(await call(nodePortsHandlers.nodePorts, ctx, args)).toEqual([{ ok: true, ports: snapshot }]);
        }
        expect(getLocalPortInventoryMock).toHaveBeenCalledTimes(5);
        for (const callArgs of getLocalPortInventoryMock.mock.calls) {
            expect(callArgs).toEqual([ctx.runtime]);
        }
    });

    it("rejects browser sessions and reports service errors", async () => {
        const ctx = makeContext({ id: "session-1", userID: 1, endpoint: "" });
        const replies = await call(nodePortsHandlers.nodePorts, ctx, []);
        expect(replies).toEqual([{ ok: false, msg: "nodePorts is only allowed over a peer tunnel" }]);
        expect(getLocalPortInventoryMock).not.toHaveBeenCalled();
        const unauthFresh = await call(nodePortsHandlers.nodePorts, ctx, [{ fresh: true }]);
        expect(unauthFresh).toEqual([{ ok: false, msg: "nodePorts is only allowed over a peer tunnel" }]);
        expect(getLocalPortInventoryMock).not.toHaveBeenCalled();

        getLocalPortInventoryMock.mockRejectedValue(new Error("inventory boom"));
        const peerCtx = makeContext({ id: "peer:node-b", peerNodeId: "node-b", peerAuthorized: true });
        expect(await call(nodePortsHandlers.nodePorts, peerCtx, [])).toEqual([{ ok: false, msg: "inventory boom" }]);
    });
});
