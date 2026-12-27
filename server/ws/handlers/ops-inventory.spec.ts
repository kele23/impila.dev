import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { nodeInventoryHandlers } from "./ops-inventory";

const inventoryMocks = vi.hoisted(() => ({ getLocalOpsInventory: vi.fn() }));
vi.mock("../../services/ops-inventory", () => inventoryMocks);

function makeContext(session: Record<string, unknown>) {
    return { runtime: { authz: {} }, session } as unknown as RpcContext;
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("peer node inventory handler", () => {
    it("exposes only the nodeInventory peer event", () => {
        expect(Object.keys(nodeInventoryHandlers)).toEqual(["nodeInventory"]);
    });

    it("replies with the local inventory for an authorized peer session", async () => {
        const inventory = { nodeId: "local", name: "Local", status: "local", stacks: 2, runningStacks: 1 };
        inventoryMocks.getLocalOpsInventory.mockResolvedValue(inventory);
        const ctx = makeContext({ peerAuthorized: true, peerNodeId: "peer-a", userID: 0, endpoint: "" });
        const replies = await call(nodeInventoryHandlers.nodeInventory, ctx, []);
        expect(replies).toEqual([{ ok: true, inventory }]);
        expect(inventoryMocks.getLocalOpsInventory).toHaveBeenCalledWith(ctx.runtime);
    });

    it("rejects browser sessions so inventory stays behind the admin top-level event", async () => {
        const ctx = makeContext({ userID: 1, endpoint: "" });
        const replies = await call(nodeInventoryHandlers.nodeInventory, ctx, []);
        expect(replies).toEqual([{ ok: false, msg: "nodeInventory is only allowed over a peer tunnel" }]);
        expect(inventoryMocks.getLocalOpsInventory).not.toHaveBeenCalled();
    });

    it("reports service errors as ok:false", async () => {
        inventoryMocks.getLocalOpsInventory.mockRejectedValue(new Error("core unavailable"));
        const ctx = makeContext({ peerAuthorized: true, peerNodeId: "peer-a", userID: 0, endpoint: "" });
        const replies = await call(nodeInventoryHandlers.nodeInventory, ctx, []);
        expect(replies).toEqual([{ ok: false, msg: "core unavailable" }]);
    });
});
