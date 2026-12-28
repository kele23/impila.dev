import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    MOVE_STACK_DATA_TIMEOUT_MS,
    MOVE_STACK_TIMEOUT_MS,
    MOVE_V2_CAPABILITY,
    defaultMoveTarget,
    ingressConflictKey,
    isMoveProgressForStack,
    moveProgressLabel,
    moveStack,
    moveTargetOptions,
    peerSupportsMoveV2,
    withMoveTimeout,
} from "./stack-move";

const translatePhase = (key: string): string => (key === "stacks.move.progress.phases.preflight" ? "Checking target" : key);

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

    it("only includes keepSource when it is true", async () => {
        emitTopAck.mockResolvedValue({ ok: true, stackName: "demo", source: "", target: "node-b" });
        await moveStack({ stackName: "demo", source: "", target: "node-b", keepSource: false });
        expect(emitTopAck).toHaveBeenLastCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: false,
        });
        await moveStack({ stackName: "demo", source: "", target: "node-b", keepSource: true });
        expect(emitTopAck).toHaveBeenLastCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: false,
            keepSource: true,
        });
    });

    it("includes portRemap only when entries are present", async () => {
        emitTopAck.mockResolvedValue({ ok: true, stackName: "demo", source: "", target: "node-b" });
        await moveStack({ stackName: "demo", source: "", target: "node-b", portRemap: [] });
        expect(emitTopAck).toHaveBeenLastCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: false,
        });
        const portRemap = [{ service: "web", protocol: "tcp" as const, hostPort: "8080", newHostPort: "9090" }];
        await moveStack({ stackName: "demo", source: "", target: "node-b", portRemap });
        expect(emitTopAck).toHaveBeenLastCalledWith("moveStack", {
            stackName: "demo",
            source: "",
            target: "node-b",
            copyData: false,
            portRemap,
        });
    });

    it("uses a ten-minute budget for a local-only request and maps timeout and rejection to translated errors", async () => {
        expect(MOVE_STACK_TIMEOUT_MS).toBe(600000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = moveStack({ stackName: "demo", source: "", target: "" });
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

    it("uses a two-hour budget whenever either endpoint is remote", async () => {
        expect(MOVE_STACK_DATA_TIMEOUT_MS).toBe(2 * 60 * 60 * 1000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = moveStack({ stackName: "demo", source: "node-a", target: "" });
        await vi.advanceTimersByTimeAsync(MOVE_STACK_TIMEOUT_MS);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(MOVE_STACK_DATA_TIMEOUT_MS - MOVE_STACK_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "stacks.move.errors.timeout",
            msgi18n: true,
        });
    });

    it("waits two hours when local stack data is streamed", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const copied = moveStack({ stackName: "demo", source: "", target: "node-b", copyData: true });
        await vi.advanceTimersByTimeAsync(MOVE_STACK_TIMEOUT_MS);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(MOVE_STACK_DATA_TIMEOUT_MS - MOVE_STACK_TIMEOUT_MS);
        await expect(copied).resolves.toEqual({
            ok: false,
            msg: "stacks.move.errors.timeout",
            msgi18n: true,
        });
    });

    it("uses the long budget for a clone even when no endpoint is remote", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const cloned = moveStack({ stackName: "demo", source: "", target: "", keepSource: true });
        await vi.advanceTimersByTimeAsync(MOVE_STACK_DATA_TIMEOUT_MS - 1);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(cloned).resolves.toEqual({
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

describe("move-v2 capability and progress events", () => {
    it("detects the move-v2 capability on peer nodes", () => {
        expect(MOVE_V2_CAPABILITY).toBe("move-v2");
        expect(peerSupportsMoveV2({ capabilities: ["snapshot-store", "move-v2"] })).toBe(true);
        expect(peerSupportsMoveV2({ capabilities: ["snapshot-store"] })).toBe(false);
        expect(peerSupportsMoveV2({ capabilities: [] })).toBe(false);
        expect(peerSupportsMoveV2(null)).toBe(false);
        expect(peerSupportsMoveV2(undefined)).toBe(false);
    });

    it("matches moveProgress pushes by stack and stamped endpoint", () => {
        const payload = {
            ok: true,
            progress: { stackName: "demo", phase: "capturing" },
            endpoint: "node-a",
        };
        expect(isMoveProgressForStack(payload, "demo", "node-a")).toBe(true);
        expect(isMoveProgressForStack(payload, "demo", "")).toBe(false);
        expect(isMoveProgressForStack(payload, "other", "node-a")).toBe(false);
        expect(isMoveProgressForStack({ ...payload, ok: false }, "demo", "node-a")).toBe(false);
        expect(isMoveProgressForStack({ ok: true, endpoint: "node-a" }, "demo", "node-a")).toBe(false);
        const local = { ok: true, progress: { stackName: "demo", phase: "capturing" }, endpoint: "" };
        expect(isMoveProgressForStack(local, "demo", "")).toBe(true);
        expect(isMoveProgressForStack(local, "demo", "node-a")).toBe(false);
        expect(isMoveProgressForStack({ ok: true, progress: { stackName: "demo", phase: "capturing" } }, "demo", "")).toBe(false);
    });

    it("translates known move phases and falls back to the raw phase", () => {
        expect(moveProgressLabel({ stackName: "demo", phase: "preflight" }, translatePhase)).toBe("Checking target");
        expect(moveProgressLabel({ stackName: "demo", phase: "starting-target" }, translatePhase)).toBe("starting-target");
        expect(moveProgressLabel({ stackName: "demo", phase: "restoring", message: "Copying volumes" }, translatePhase)).toBe(
            "Copying volumes",
        );
        expect(moveProgressLabel(null, translatePhase)).toBe("");
    });

    it("builds stable keys for duplicate ingress host warnings", () => {
        const warning = { service: "web", host: "app.example.com", source: "traefik" as const };
        expect(ingressConflictKey(warning)).toBe(ingressConflictKey({ ...warning }));
        expect(ingressConflictKey(warning)).not.toBe(ingressConflictKey({ ...warning, service: "api" }));
        expect(ingressConflictKey(warning)).not.toBe(ingressConflictKey({ ...warning, host: "other.example.com" }));
        expect(ingressConflictKey(warning)).not.toBe(ingressConflictKey({ ...warning, source: "caddy" }));
        expect(ingressConflictKey(warning)).not.toBe(ingressConflictKey({ ...warning, stackName: "alpha" }));
        expect(ingressConflictKey({ ...warning, stackName: "alpha" })).not.toBe(
            ingressConflictKey({ ...warning, stackName: "alpha", nodeId: "node-b" }),
        );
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
