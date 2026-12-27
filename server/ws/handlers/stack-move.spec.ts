import { describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { stackMoveHandlers } from "./stack-move";

const moveMocks = vi.hoisted(() => {
    class StackMoveError extends Error {
        constructor(message: string) {
            super(message);
            this.name = "StackMoveError";
        }
    }
    return { moveStack: vi.fn(), StackMoveError };
});

const drainMocks = vi.hoisted(() => ({
    drainNode: vi.fn(),
}));

vi.mock("../../services/stack-move", () => moveMocks);
vi.mock("../../services/drain", () => drainMocks);

function makeContext(options: { userID?: number } = {}) {
    const requireUser = vi.fn((userId?: number) => {
        if (!userId) {
            throw new Error("You are not logged in.");
        }
        return { id: userId, username: userId === 1 ? "admin" : "bob", role: userId === 1 ? "admin" : "user" };
    });
    const session = { userID: options.userID, endpoint: "", id: "session-1" };
    const ctx = {
        runtime: { authz: { requireUser } },
        session,
    } as unknown as RpcContext;
    return { ctx, requireUser, session };
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

describe("stack move WS handlers", () => {
    it("exposes moveStack and drainNode handlers", () => {
        expect(stackMoveHandlers.moveStack).toBeTypeOf("function");
        expect(stackMoveHandlers.drainNode).toBeTypeOf("function");
    });

    it("forwards moveStack options including keepSource and defaults source/target to local", async () => {
        const { ctx, requireUser } = makeContext({ userID: 7 });
        moveMocks.moveStack.mockResolvedValue({ stackName: "web", source: "", target: "peer-a", mode: "v2" });

        const replies = await call(stackMoveHandlers.moveStack, ctx, [
            { stackName: "web", source: "", target: "peer-a", keepSource: true, copyData: false },
        ]);
        expect(replies).toEqual([{ ok: true, stackName: "web", source: "", target: "peer-a", mode: "v2" }]);
        expect(moveMocks.moveStack).toHaveBeenCalledWith(ctx.runtime, ctx.session, 7, {
            stackName: "web",
            source: "",
            target: "peer-a",
            copyData: false,
            keepSource: true,
        });
        expect(requireUser).toHaveBeenCalledWith(7);

        await call(stackMoveHandlers.moveStack, ctx, [{ stackName: "api", target: "peer-b" }]);
        expect(moveMocks.moveStack).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 7, {
            stackName: "api",
            source: "",
            target: "peer-b",
            copyData: undefined,
            keepSource: undefined,
        });
    });

    it("reports moveStack failures and rejects non-object request data", async () => {
        const { ctx } = makeContext({ userID: 7 });
        moveMocks.moveStack.mockRejectedValue(new moveMocks.StackMoveError("Target node is offline"));
        expect(await call(stackMoveHandlers.moveStack, ctx, [{ stackName: "web", target: "peer-a" }])).toEqual([
            { ok: false, msg: "Target node is offline" },
        ]);

        moveMocks.moveStack.mockClear();
        expect(await call(stackMoveHandlers.moveStack, ctx, [["not-an-object"]])).toEqual([
            { ok: false, msg: "Request data must be an object" },
        ]);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
    });

    it("requires an active user for moves and drains", async () => {
        const { ctx } = makeContext({});
        expect(await call(stackMoveHandlers.moveStack, ctx, [{ stackName: "web", target: "peer-a" }])).toEqual([
            { ok: false, msg: "You are not logged in." },
        ]);
        expect(await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-a" }])).toEqual([
            { ok: false, msg: "You are not logged in." },
        ]);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(drainMocks.drainNode).not.toHaveBeenCalled();
    });

    it("drains with stacks or legacy stackNames and returns the result verbatim", async () => {
        const { ctx } = makeContext({ userID: 1 });
        const result = {
            target: "peer-a",
            dryRun: false,
            stacks: [{ stackName: "web", status: "moved", mode: "v2" }],
            moved: 1,
            failed: 0,
            stopped: false,
        };
        drainMocks.drainNode.mockResolvedValue(result);

        expect(
            await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-a", dryRun: false, keepSource: true, stacks: ["web"] }]),
        ).toEqual([{ ok: true, ...result }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-a",
            dryRun: false,
            keepSource: true,
            stackNames: ["web"],
        });

        await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-b", stackNames: ["api"] }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: ["api"],
        });

        await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-b", stacks: [], stackNames: ["ignored"] }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: [],
        });
    });

    it("reports drainNode failures and rejects non-object request data", async () => {
        const { ctx } = makeContext({ userID: 1 });
        drainMocks.drainNode.mockRejectedValue(new moveMocks.StackMoveError("Administrator access required"));
        expect(await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-a" }])).toEqual([
            { ok: false, msg: "Administrator access required" },
        ]);

        drainMocks.drainNode.mockClear();
        expect(await call(stackMoveHandlers.drainNode, ctx, [42])).toEqual([{ ok: false, msg: "Request data must be an object" }]);
        expect(drainMocks.drainNode).not.toHaveBeenCalled();
    });
});
