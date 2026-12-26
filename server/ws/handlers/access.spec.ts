import { describe, expect, it, vi } from "vitest";
import { accessHandlers } from "./access";
import type { RpcContext, RpcReply } from "../context";

async function call(handler: string, args: unknown[], ctx: RpcContext): Promise<unknown> {
    const replies: unknown[] = [];
    const reply: RpcReply = (...replyArgs: unknown[]) => {
        replies.push(replyArgs.length === 1 ? replyArgs[0] : replyArgs);
    };
    await accessHandlers[handler](ctx, args, reply);
    return replies[0];
}

function makeHarness() {
    const actor = { id: 2, username: "bob", role: "user" };
    const getMyAccess = vi.fn((_userId: number, instances: unknown[]) => ({
        role: "user",
        tags: [],
        instances,
    }));
    const ctx = {
        runtime: {
            authz: {
                requireUser: () => actor,
                requireAdmin: () => {
                    throw new Error("Administrator access required");
                },
            },
            nodeIdentity: {
                getLocalInfo: () => ({ nodeId: "node-a", name: "Local Node", url: null, fingerprint: "FP" }),
            },
            peers: {
                list: () => [{ node_id: "node-b", name: "Node B" }],
            },
            accessControl: { getMyAccess, setUserAccess: vi.fn() },
        },
        session: { userID: 2, id: "session-1", endpoint: "" },
    } as unknown as RpcContext;
    return { ctx, getMyAccess };
}

describe("access RPC handlers", () => {
    it("builds the instance catalog from the local node and paired peers", async () => {
        const { ctx, getMyAccess } = makeHarness();
        const res = await call("getMyAccess", [], ctx);
        expect(getMyAccess).toHaveBeenCalledWith(2, [
            { endpoint: "", name: "Local Node", isLocal: true },
            { endpoint: "node-b", name: "Node B", isLocal: false },
        ]);
        expect(res).toMatchObject({ ok: true, role: "user" });
    });

    it("denies tag and user access management to non-admins", async () => {
        const { ctx } = makeHarness();
        const denied = { ok: false, msg: "Administrator access required", msgi18n: true };
        expect(await call("createTag", ["media"], ctx)).toEqual(denied);
        expect(await call("setUserAccess", [2, { instances: [], grants: [] }], ctx)).toEqual(denied);
        expect(await call("getUserAccess", [2], ctx)).toEqual(denied);
    });
});
