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

    it("carries normalized per-stack port conflicts and keeps stacks without conflicts unchanged", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            target: "node-b",
            dryRun: true,
            stacks: [
                {
                    stackName: "alpha",
                    status: "failed",
                    reason: "Port conflict",
                    conflicts: [
                        {
                            service: "web",
                            protocol: "tcp",
                            hostPort: "8080",
                            hostIp: "0.0.0.0",
                            conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: "", running: true }],
                            suggestedPort: "9090",
                        },
                        { service: "", protocol: "tcp", hostPort: "8081", conflicts: [] },
                    ],
                },
                {
                    stackName: "beta",
                    status: "planned",
                    conflicts: [
                        {
                            service: "api",
                            protocol: "tcp",
                            hostPort: "9000",
                            hostIp: null,
                            conflicts: [{ stackName: "old", service: "site", hostPort: "9000", hostIp: "127.0.0.1", running: false }],
                        },
                    ],
                },
                { stackName: "gamma", status: "planned", conflicts: "bogus" },
            ],
            moved: 0,
            failed: 1,
            stopped: false,
        });

        const res = await drainNode({ target: "node-b", dryRun: true });

        expect(res.stacks).toEqual([
            {
                stackName: "alpha",
                status: "failed",
                reason: "Port conflict",
                conflicts: [
                    {
                        service: "web",
                        protocol: "tcp",
                        hostPort: "8080",
                        hostIp: null,
                        conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: true }],
                        suggestedPort: "9090",
                    },
                ],
            },
            {
                stackName: "beta",
                status: "planned",
                conflicts: [
                    {
                        service: "api",
                        protocol: "tcp",
                        hostPort: "9000",
                        hostIp: null,
                        conflicts: [{ stackName: "old", service: "site", hostPort: "9000", hostIp: "127.0.0.1", running: false }],
                    },
                ],
            },
            { stackName: "gamma", status: "planned" },
        ]);
    });

    it("normalizes per-stack port warnings and drops malformed entries", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            target: "node-b",
            dryRun: true,
            stacks: [
                {
                    stackName: "alpha",
                    status: "planned",
                    warnings: [
                        { stackName: "alpha", message: "  Port entry with an unresolved variable was skipped.  " },
                        { stackName: "", message: "Global port warning" },
                        { stackName: "alpha", message: "" },
                        { stackName: "alpha", message: 42 },
                        null,
                        "bogus",
                    ],
                },
                { stackName: "beta", status: "planned", warnings: [] },
                { stackName: "gamma", status: "failed", warnings: "bogus" },
                { stackName: "delta", status: "planned" },
            ],
            moved: 0,
            failed: 0,
            stopped: false,
        });

        const res = await drainNode({ target: "node-b", dryRun: true });

        expect(res.stacks).toEqual([
            {
                stackName: "alpha",
                status: "planned",
                warnings: [
                    { stackName: "alpha", message: "Port entry with an unresolved variable was skipped." },
                    { stackName: "", message: "Global port warning" },
                ],
            },
            { stackName: "beta", status: "planned" },
            { stackName: "gamma", status: "failed" },
            { stackName: "delta", status: "planned" },
        ]);
    });

    it("normalizes per-stack ingress conflicts and drops malformed rows", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            target: "node-b",
            dryRun: true,
            stacks: [
                {
                    stackName: "alpha",
                    status: "planned",
                    ingressConflicts: [
                        {
                            stackName: " alpha ",
                            nodeId: " node-b ",
                            service: "web",
                            host: " App.Example.com. ",
                            source: "traefik",
                            conflicts: [
                                { stackName: "blog", nodeId: " node-a ", service: "app", host: " app.example.com ", running: true },
                                { stackName: "", service: "app", host: "app.example.com" },
                            ],
                        },
                        { service: "bad", host: "x.test", source: "nginx", conflicts: [{ stackName: "a", service: "b", host: "x.test" }] },
                        { service: "empty", host: "app.example.com", source: "caddy", conflicts: [] },
                    ],
                },
                { stackName: "beta", status: "planned", ingressConflicts: "bogus" },
                { stackName: "gamma", status: "planned" },
            ],
            moved: 0,
            failed: 0,
            stopped: false,
        });

        const res = await drainNode({ target: "node-b", dryRun: true });

        expect(res.stacks).toEqual([
            {
                stackName: "alpha",
                status: "planned",
                ingressConflicts: [
                    {
                        stackName: "alpha",
                        nodeId: "node-b",
                        service: "web",
                        host: "app.example.com",
                        source: "traefik",
                        conflicts: [
                            { stackName: "blog", nodeId: "node-a", service: "app", host: "app.example.com", running: true },
                            { stackName: "", service: "app", host: "app.example.com", running: false },
                        ],
                    },
                ],
            },
            { stackName: "beta", status: "planned" },
            { stackName: "gamma", status: "planned" },
        ]);
    });

    it("sends per-stack portRemaps when provided and omits empty maps", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            target: "node-b",
            dryRun: true,
            stacks: [],
            moved: 0,
            failed: 0,
            stopped: false,
        });
        const portRemaps = {
            alpha: [{ service: "web", protocol: "tcp" as const, hostPort: "8080", newHostPort: "9090" }],
        };

        await drainNode({ target: "node-b", dryRun: true, portRemaps });
        expect(emitTopAck).toHaveBeenLastCalledWith("drainNode", {
            target: "node-b",
            dryRun: true,
            keepSource: false,
            portRemaps,
        });

        await drainNode({ target: "node-b", dryRun: true, portRemaps: {} });
        expect(emitTopAck).toHaveBeenLastCalledWith("drainNode", {
            target: "node-b",
            dryRun: true,
            keepSource: false,
        });

        await drainNode({ target: "node-b", dryRun: true, portRemaps: { alpha: [] } });
        expect(emitTopAck).toHaveBeenLastCalledWith("drainNode", {
            target: "node-b",
            dryRun: true,
            keepSource: false,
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
