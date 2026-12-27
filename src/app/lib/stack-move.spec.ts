import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    MOVE_STACK_DATA_TIMEOUT_MS,
    MOVE_STACK_TIMEOUT_MS,
    defaultMoveTarget,
    moveStack,
    moveTargetOptions,
    withMoveTimeout,
} from "./stack-move";

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("stack move RPC wrapper", () => {
    it("sends the source and target endpoints as one payload", async () => {
        emitTopAck.mockResolvedValue({ ok: true, stackName: "demo", source: "", target: "node-b" });
        await expect(moveStack({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: true,
            stackName: "demo",
            source: "",
            target: "node-b",
        });
        expect(emitTopAck).toHaveBeenCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: false,
        });
    });

    it("sends copyData: true when local stack data copy is requested", async () => {
        emitTopAck.mockResolvedValue({ ok: true, stackName: "demo", source: "", target: "node-b" });
        await moveStack({ stackName: "demo", source: "", target: "node-b", copyData: true });
        expect(emitTopAck).toHaveBeenCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: true,
        });
    });

    it("uses a ten-minute timeout and maps timeout and rejection to translated errors", async () => {
        expect(MOVE_STACK_TIMEOUT_MS).toBe(600000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = moveStack({ stackName: "demo", source: "node-a", target: "" });
        await vi.advanceTimersByTimeAsync(MOVE_STACK_TIMEOUT_MS - 1);
        expect(emitTopAck).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "stacks.move.errors.timeout",
            msgi18n: true,
        });

        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(moveStack({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: false,
            msg: "stacks.move.errors.generic",
            msgi18n: true,
        });
    });

    it("waits longer when local stack data is being streamed", async () => {
        expect(MOVE_STACK_DATA_TIMEOUT_MS).toBe(1800000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = moveStack({ stackName: "demo", source: "", target: "node-b", copyData: true });
        await vi.advanceTimersByTimeAsync(MOVE_STACK_TIMEOUT_MS);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(MOVE_STACK_DATA_TIMEOUT_MS - MOVE_STACK_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "stacks.move.errors.timeout",
            msgi18n: true,
        });
    });

    it("ignores late replies after the timeout and clears the timer on success", async () => {
        vi.useFakeTimers();
        let resolveRequest: ((value: { ok: boolean }) => void) | undefined;
        const request = new Promise<{ ok: boolean }>((resolve) => {
            resolveRequest = resolve;
        });
        const timedOut = withMoveTimeout(request, 1000);
        await vi.advanceTimersByTimeAsync(1000);
        await expect(timedOut).resolves.toMatchObject({ ok: false, msg: "stacks.move.errors.timeout" });
        resolveRequest?.({ ok: true });
        await expect(withMoveTimeout(Promise.resolve({ ok: true }), 1000)).resolves.toEqual({ ok: true });
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("move target options", () => {
    const local = { endpoint: "", name: "", isLocal: true, status: "online" as const };
    const nodeA = { endpoint: "node-a", name: "Attic", isLocal: false, status: "online" as const };
    const nodeB = { endpoint: "node-b", name: "Basement", isLocal: false, status: "connecting" as const };

    it("excludes the source endpoint and labels the local node", () => {
        expect(moveTargetOptions([local, nodeA, nodeB], "", "This node")).toEqual([
            { value: "node-a", label: "Attic", disabled: false },
            { value: "node-b", label: "Basement", disabled: true },
        ]);
        expect(moveTargetOptions([local, nodeA, nodeB], "node-a", "This node")).toEqual([
            { value: "", label: "This node", disabled: false },
            { value: "node-b", label: "Basement", disabled: true },
        ]);
    });

    it("falls back to the endpoint when the node has no name", () => {
        expect(moveTargetOptions([{ endpoint: "node-x", name: "", isLocal: false, status: "online" }], "", "This node")).toEqual([
            { value: "node-x", label: "node-x", disabled: false },
        ]);
    });

    it("selects the first enabled destination and reports null when none is usable", () => {
        expect(
            defaultMoveTarget([
                { value: "node-a", label: "Attic", disabled: true },
                { value: "node-b", label: "Basement", disabled: false },
                { value: "", label: "This node", disabled: false },
            ]),
        ).toBe("node-b");
        expect(defaultMoveTarget([{ value: "node-a", label: "Attic", disabled: true }])).toBeNull();
        expect(defaultMoveTarget([])).toBeNull();
    });
});
