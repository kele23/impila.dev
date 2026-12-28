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

const portsMocks = vi.hoisted(() => ({
    previewMoveStackPorts: vi.fn(),
}));

vi.mock("../../services/stack-move", () => moveMocks);
vi.mock("../../services/drain", () => drainMocks);
vi.mock("../../services/port-inventory", () => portsMocks);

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
    it("exposes moveStack, previewMoveStackPorts and drainNode handlers", () => {
        expect(stackMoveHandlers.moveStack).toBeTypeOf("function");
        expect(stackMoveHandlers.previewMoveStackPorts).toBeTypeOf("function");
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
            portRemap: undefined,
        });
        expect(requireUser).toHaveBeenCalledWith(7);

        await call(stackMoveHandlers.moveStack, ctx, [{ stackName: "api", target: "peer-b" }]);
        expect(moveMocks.moveStack).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 7, {
            stackName: "api",
            source: "",
            target: "peer-b",
            copyData: undefined,
            keepSource: undefined,
            portRemap: undefined,
        });

        const portRemap = [{ service: "app", hostPort: "8080", newHostPort: "9090" }];
        await call(stackMoveHandlers.moveStack, ctx, [{ stackName: "api", target: "peer-b", portRemap }]);
        expect(moveMocks.moveStack).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 7, {
            stackName: "api",
            source: "",
            target: "peer-b",
            copyData: undefined,
            keepSource: undefined,
            portRemap,
        });
    });

    it("previews move ports through the service with strict request validation", async () => {
        const { ctx, requireUser } = makeContext({ userID: 7 });
        const preview = {
            supported: true,
            conflicts: [
                {
                    service: "app",
                    protocol: "tcp",
                    hostPort: "8080",
                    hostIp: null,
                    conflicts: [{ stackName: "busy", service: "api", hostPort: "8080", hostIp: null, running: true }],
                    suggestedPort: "8081",
                },
            ],
            sourceWarnings: [{ stackName: "web", message: "unresolved" }],
            targetWarnings: [],
        };
        portsMocks.previewMoveStackPorts.mockResolvedValue(preview);
        const replies = await call(stackMoveHandlers.previewMoveStackPorts, ctx, [{ stackName: "web", target: "peer-a" }]);
        expect(replies).toEqual([{ ok: true, ...preview }]);
        expect(portsMocks.previewMoveStackPorts).toHaveBeenCalledWith(ctx.runtime, 7, {
            stackName: "web",
            source: "",
            target: "peer-a",
        });
        expect(requireUser).toHaveBeenCalledWith(7);

        portsMocks.previewMoveStackPorts.mockClear();
        expect(
            await call(stackMoveHandlers.previewMoveStackPorts, ctx, [
                { stackName: "web", source: "peer-b", target: "peer-a", extra: true },
            ]),
        ).toEqual([{ ok: false, msg: "Unknown request field: extra" }]);
        expect(await call(stackMoveHandlers.previewMoveStackPorts, ctx, [{ target: "peer-a" }])).toEqual([
            { ok: false, msg: "stackName must be a non-empty string" },
        ]);
        expect(await call(stackMoveHandlers.previewMoveStackPorts, ctx, [{ stackName: "web", source: 1, target: "peer-a" }])).toEqual([
            { ok: false, msg: "Source and target nodes must be strings" },
        ]);
        expect(await call(stackMoveHandlers.previewMoveStackPorts, ctx, [["bad"]])).toEqual([
            { ok: false, msg: "Request data must be an object" },
        ]);
        expect(portsMocks.previewMoveStackPorts).not.toHaveBeenCalled();

        portsMocks.previewMoveStackPorts.mockRejectedValue(new Error("permission denied"));
        expect(await call(stackMoveHandlers.previewMoveStackPorts, ctx, [{ stackName: "web", target: "peer-a" }])).toEqual([
            { ok: false, msg: "permission denied" },
        ]);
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
        expect(await call(stackMoveHandlers.previewMoveStackPorts, ctx, [{ stackName: "web", target: "peer-a" }])).toEqual([
            { ok: false, msg: "You are not logged in." },
        ]);
        expect(moveMocks.moveStack).not.toHaveBeenCalled();
        expect(drainMocks.drainNode).not.toHaveBeenCalled();
        expect(portsMocks.previewMoveStackPorts).not.toHaveBeenCalled();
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
            portRemaps: undefined,
        });

        await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-b", stackNames: ["api"] }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: ["api"],
            portRemaps: undefined,
        });

        await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-b", stacks: [], stackNames: ["ignored"] }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: [],
            portRemaps: undefined,
        });

        const portRemaps = { a: [{ service: "app", hostPort: "8080", newHostPort: "9090" }] };
        await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-b", portRemaps }]);
        expect(drainMocks.drainNode).toHaveBeenLastCalledWith(ctx.runtime, ctx.session, 1, {
            target: "peer-b",
            dryRun: undefined,
            keepSource: undefined,
            stackNames: undefined,
            portRemaps,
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

        drainMocks.drainNode.mockRejectedValue(
            new moveMocks.StackMoveError("portRemaps must be an object mapping stack names to port remap arrays"),
        );
        expect(await call(stackMoveHandlers.drainNode, ctx, [{ target: "peer-a", portRemaps: [] }])).toEqual([
            { ok: false, msg: "portRemaps must be an object mapping stack names to port remap arrays" },
        ]);
    });
});
