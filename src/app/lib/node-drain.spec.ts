import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import { DRAIN_NODE_TIMEOUT_MS, drainNode, normalizeDrainResult, withDrainTimeout } from "./node-drain";

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("node drain RPC wrapper", () => {
    it("sends the target and explicit false flags without stack names", async () => {
        emitTopAck.mockResolvedValue({ ok: true, target: "node-b", dryRun: false, stacks: [], moved: 0, failed: 0, stopped: false });
        const res = await drainNode({ target: "node-b" });
        expect(emitTopAck).toHaveBeenCalledWith("drainNode", {
            target: "node-b",
            dryRun: false,
            keepSource: false,
        });
        expect(res).toMatchObject({ ok: true, target: "node-b", moved: 0, failed: 0, stopped: false });
        expect(res.stacks).toEqual([]);
    });

    it("forwards dryRun, keepSource and explicit stack names", async () => {
        emitTopAck.mockResolvedValue({ ok: true, target: "node-b", dryRun: true, stacks: [], moved: 0, failed: 0, stopped: false });
        await drainNode({ target: "node-b", dryRun: true, keepSource: true, stacks: ["alpha", "beta"] });
        expect(emitTopAck).toHaveBeenCalledWith("drainNode", {
            target: "node-b",
            dryRun: true,
            keepSource: true,
            stackNames: ["alpha", "beta"],
        });
    });

    it("normalizes per-stack results and rejects malformed entries", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            target: "node-b",
            dryRun: false,
            stacks: [
                { stackName: "alpha", status: "moved", mode: "v2" },
                { stackName: "beta", status: "failed", reason: "target offline", mode: "legacy" },
                { stackName: "", status: "moved" },
                { stackName: "gamma", status: "bogus" },
                { stackName: "delta", status: "planned", mode: "other" },
            ],
            stopped: true,
        });
        const res = await drainNode({ target: "node-b" });
        expect(res.ok).toBe(true);
        expect(res.stacks).toEqual([
            { stackName: "alpha", status: "moved", mode: "v2" },
            { stackName: "beta", status: "failed", reason: "target offline", mode: "legacy" },
            { stackName: "delta", status: "planned" },
        ]);
        expect(res.moved).toBe(1);
        expect(res.failed).toBe(1);
        expect(res.stopped).toBe(true);
    });

    it("normalizes backend errors and plain messages", () => {
        expect(normalizeDrainResult(null)).toEqual({ ok: false, msg: "nodes.drain.errors.failed", msgi18n: true });
        expect(normalizeDrainResult({ ok: false })).toEqual({ ok: false, msg: "nodes.drain.errors.failed", msgi18n: true });
        expect(normalizeDrainResult({ ok: false, msg: "nodes.drain.errors.target", msgi18n: true })).toEqual({
            ok: false,
            msg: "nodes.drain.errors.target",
            msgi18n: true,
        });
        expect(normalizeDrainResult({ ok: false, message: "Something broke" })).toEqual({
            ok: false,
            msg: "Something broke",
            msgi18n: false,
            message: "Something broke",
        });
    });

    it("uses a twelve-hour timeout and maps timeout and rejection to translated errors", async () => {
        expect(DRAIN_NODE_TIMEOUT_MS).toBe(12 * 60 * 60 * 1000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = drainNode({ target: "node-b" });
        await vi.advanceTimersByTimeAsync(DRAIN_NODE_TIMEOUT_MS - 1);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({ ok: false, msg: "nodes.drain.errors.timeout", msgi18n: true });

        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(drainNode({ target: "node-b" })).resolves.toEqual({
            ok: false,
            msg: "nodes.drain.errors.generic",
            msgi18n: true,
        });
    });

    it("ignores late replies after the timeout and clears the timer on success", async () => {
        vi.useFakeTimers();
        let resolveRequest: ((value: { ok: boolean }) => void) | undefined;
        const request = new Promise<{ ok: boolean }>((resolve) => {
            resolveRequest = resolve;
        });
        const timedOut = withDrainTimeout(request, 1000);
        await vi.advanceTimersByTimeAsync(1000);
        await expect(timedOut).resolves.toMatchObject({ ok: false, msg: "nodes.drain.errors.timeout" });
        resolveRequest?.({ ok: true });
        await expect(withDrainTimeout(Promise.resolve({ ok: true, target: "node-b" }), 1000)).resolves.toMatchObject({
            ok: true,
            target: "node-b",
        });
        expect(vi.getTimerCount()).toBe(0);
    });
});
