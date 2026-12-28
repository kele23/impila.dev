import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    PORTS_REQUEST_TIMEOUT_MS,
    buildPortRemap,
    findConflictingEntries,
    formatHostIpLabel,
    getOpsPorts,
    groupInventoryByStack,
    hasActivePortConflict,
    isConflictActive,
    normalizeOpsPortsNode,
    normalizeOpsPortsNodes,
    normalizeOpsPortsResult,
    normalizePortConflict,
    normalizePortInventoryEntry,
    normalizePortInventoryWarning,
    normalizePortInventoryWarnings,
    normalizePreviewMoveStackPortsRes,
    portConflictKey,
    previewMoveStackPorts,
    validatePortRemapDraft,
    validatePortRemapValue,
    withPortsTimeout,
} from "./ports";
import type { PortConflict, PortInventoryEntry } from "./ports";

function conflict(overrides: Partial<PortConflict> = {}): PortConflict {
    return {
        service: "web",
        protocol: "tcp",
        hostPort: "8080",
        hostIp: null,
        conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: true }],
        ...overrides,
    };
}

function entry(overrides: Partial<PortInventoryEntry> = {}): PortInventoryEntry {
    return {
        stackName: "demo",
        service: "web",
        protocol: "tcp",
        hostIp: null,
        hostStart: 8080,
        hostEnd: 8080,
        hostPort: "8080",
        running: true,
        ...overrides,
    };
}

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("previewMoveStackPorts", () => {
    it("sends the stack and endpoints and normalizes conflicts and warnings", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            supported: true,
            conflicts: [
                {
                    service: "web",
                    protocol: "TCP",
                    hostPort: "8080",
                    hostIp: "0.0.0.0",
                    conflicts: [
                        { stackName: "blog", service: "app", hostPort: "8080", hostIp: "", running: true },
                        { stackName: "old", service: "site", hostPort: "8080", hostIp: "127.0.0.1", running: 1 },
                    ],
                    suggestedPort: "9090",
                },
                { service: "", protocol: "tcp", hostPort: "8081", conflicts: [] },
                {
                    service: "web",
                    protocol: "tcp",
                    hostPort: "70000",
                    conflicts: [{ stackName: "blog", service: "app", hostPort: "70000" }],
                },
            ],
            sourceWarnings: [{ stackName: "web", message: "  no ports  " }],
            targetWarnings: [{ stackName: "blog", message: "" }, { message: "bad compose" }],
        });

        const res = await previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" });

        expect(emitTopAck).toHaveBeenCalledWith("previewMoveStackPorts", {
            stackName: "demo",
            source: "",
            target: "node-b",
        });
        expect(res).toEqual({
            ok: true,
            supported: true,
            conflicts: [
                {
                    service: "web",
                    protocol: "tcp",
                    hostPort: "8080",
                    hostIp: null,
                    conflicts: [
                        { stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: true },
                        { stackName: "old", service: "site", hostPort: "8080", hostIp: "127.0.0.1", running: false },
                    ],
                    suggestedPort: "9090",
                },
            ],
            sourceWarnings: [{ stackName: "web", message: "no ports" }],
            targetWarnings: [{ stackName: "", message: "bad compose" }],
        });
    });

    it("clears conflicts when the target does not report ports and tolerates missing fields", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            supported: false,
            conflicts: [conflict()],
        });
        await expect(previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: true,
            supported: false,
            conflicts: [],
            sourceWarnings: [],
            targetWarnings: [],
        });

        emitTopAck.mockResolvedValue({ ok: true });
        await expect(previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: true,
            supported: false,
            conflicts: [],
            sourceWarnings: [],
            targetWarnings: [],
        });
    });

    it("normalizes errors and malformed envelopes without throwing", () => {
        expect(normalizePreviewMoveStackPortsRes(null)).toEqual({
            ok: false,
            msg: "stacks.move.portConflicts.errors.failed",
            msgi18n: true,
        });
        expect(normalizePreviewMoveStackPortsRes({ ok: false })).toEqual({
            ok: false,
            msg: "stacks.move.portConflicts.errors.failed",
            msgi18n: true,
        });
        expect(normalizePreviewMoveStackPortsRes({ ok: false, msg: "stacks.move.errors.generic", msgi18n: true })).toEqual({
            ok: false,
            msg: "stacks.move.errors.generic",
            msgi18n: true,
        });
        expect(normalizePreviewMoveStackPortsRes({ ok: false, message: "Boom" })).toMatchObject({
            ok: false,
            msg: "Boom",
            msgi18n: false,
        });
        expect(normalizePreviewMoveStackPortsRes({ ok: true, supported: true, conflicts: "nope" })).toEqual({
            ok: true,
            supported: true,
            conflicts: [],
            sourceWarnings: [],
            targetWarnings: [],
        });
    });

    it("uses a 30 second budget and maps timeout and rejection to translated errors", async () => {
        expect(PORTS_REQUEST_TIMEOUT_MS).toBe(180000);
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" });
        await vi.advanceTimersByTimeAsync(PORTS_REQUEST_TIMEOUT_MS - 1);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "stacks.move.portConflicts.errors.timeout",
            msgi18n: true,
        });

        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: false,
            msg: "stacks.move.portConflicts.errors.generic",
            msgi18n: true,
        });
    });

    it("ignores late replies after the timeout and clears the timer on success", async () => {
        vi.useFakeTimers();
        let resolveRequest: ((value: { ok: boolean }) => void) | undefined;
        const request = new Promise<{ ok: boolean }>((resolve) => {
            resolveRequest = resolve;
        });
        const timedOut = withPortsTimeout(
            request,
            1000,
            "stacks.move.portConflicts.errors.timeout",
            "stacks.move.portConflicts.errors.generic",
        );
        await vi.advanceTimersByTimeAsync(1000);
        await expect(timedOut).resolves.toMatchObject({ ok: false, msg: "stacks.move.portConflicts.errors.timeout" });
        resolveRequest?.({ ok: true });
        await expect(withPortsTimeout(Promise.resolve({ ok: true }), 1000)).resolves.toEqual({ ok: true });
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("getOpsPorts", () => {
    it("requests the port inventory and normalizes nodes, entries and warnings", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            nodes: [
                {
                    nodeId: "local",
                    name: "",
                    status: "local",
                    entries: [
                        {
                            stackName: "demo",
                            service: "web",
                            protocol: "tcp",
                            hostIp: "0.0.0.0",
                            hostStart: 8080,
                            hostEnd: 8085,
                            hostPort: "8080-8085",
                            containerStart: 80,
                            running: true,
                        },
                        { service: "broken" },
                    ],
                    warnings: [
                        { stackName: "demo", message: "unresolved variable" },
                        { stackName: "demo", message: "" },
                    ],
                },
                { nodeId: "peer-new", name: "Basement", status: "unsupported", entries: [], warnings: [] },
                { nodeId: "", status: "online", entries: [], warnings: [] },
                { nodeId: "peer-off", name: "Attic", status: "weird", entries: null, warnings: "nope" },
            ],
        });

        const res = await getOpsPorts();

        expect(emitTopAck).toHaveBeenCalledWith("getOpsPorts");
        expect(res).toEqual({
            ok: true,
            nodes: [
                {
                    nodeId: "local",
                    name: "local",
                    status: "local",
                    entries: [
                        {
                            stackName: "demo",
                            service: "web",
                            protocol: "tcp",
                            hostIp: null,
                            hostStart: 8080,
                            hostEnd: 8085,
                            hostPort: "8080-8085",
                            running: true,
                            containerStart: 80,
                        },
                    ],
                    warnings: [{ stackName: "demo", message: "unresolved variable" }],
                },
                { nodeId: "peer-new", name: "Basement", status: "unsupported", entries: [], warnings: [] },
                { nodeId: "peer-off", name: "Attic", status: "offline", entries: [], warnings: [] },
            ],
        });
    });

    it("normalizes errors and malformed envelopes without throwing", () => {
        expect(normalizeOpsPortsResult(undefined)).toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
        expect(normalizeOpsPortsResult({ ok: false, message: "Nope" })).toMatchObject({ ok: false, msg: "Nope", msgi18n: false });
        expect(normalizeOpsPortsResult({ ok: true, nodes: "bad" })).toEqual({ ok: true, nodes: [] });
        expect(normalizeOpsPortsNodes(null)).toEqual([]);
        expect(normalizeOpsPortsNode({ nodeId: "  ", status: "local" })).toBeNull();
    });

    it("uses the ops timeout keys and maps timeout and rejection", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = getOpsPorts();
        await vi.advanceTimersByTimeAsync(PORTS_REQUEST_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({ ok: false, msg: "ops.errors.timeout", msgi18n: true });

        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(getOpsPorts()).resolves.toEqual({ ok: false, msg: "ops.errors.generic", msgi18n: true });
    });
});

describe("port conflict helpers", () => {
    it("detects active conflicts from running target stacks", () => {
        const active = conflict();
        const declared = conflict({
            conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: false }],
        });
        expect(isConflictActive(active)).toBe(true);
        expect(isConflictActive(declared)).toBe(false);
        expect(isConflictActive(null)).toBe(false);
        expect(hasActivePortConflict([declared, active])).toBe(true);
        expect(hasActivePortConflict([declared])).toBe(false);
        expect(hasActivePortConflict(null)).toBe(false);
    });

    it("builds stable keys per binding", () => {
        const first = portConflictKey(conflict());
        expect(first).toBe(portConflictKey(conflict()));
        expect(first).not.toBe(portConflictKey(conflict({ service: "api" })));
        expect(first).not.toBe(portConflictKey(conflict({ protocol: "udp" })));
        expect(first).not.toBe(portConflictKey(conflict({ hostPort: "8081" })));
    });

    it("validates new host ports and range lengths", () => {
        expect(validatePortRemapValue("8080", "9090")).toBe("");
        expect(validatePortRemapValue("8080", " 9090 ")).toBe("");
        expect(validatePortRemapValue("8080-8082", "9090-9092")).toBe("");
        expect(validatePortRemapValue("8080-8082", "9090-9091")).toBe("length");
        expect(validatePortRemapValue("8080", "8080")).toBe("unchanged");
        expect(validatePortRemapValue("8080", "0")).toBe("invalid");
        expect(validatePortRemapValue("8080", "65536")).toBe("invalid");
        expect(validatePortRemapValue("8080", "abc")).toBe("invalid");
        expect(validatePortRemapValue("8080", "9000-8000")).toBe("invalid");
    });

    it("validates a single draft and requires a value only for active conflicts", () => {
        const active = conflict();
        expect(validatePortRemapDraft(active, "")).toEqual({ error: "required", valid: false, entry: null });
        expect(validatePortRemapDraft(active, "9090")).toEqual({
            error: "",
            valid: true,
            entry: { service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" },
        });
        expect(validatePortRemapDraft(active, "9000-9001")).toEqual({ error: "length", valid: false, entry: null });
        const declared = conflict({
            conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: false }],
        });
        expect(validatePortRemapDraft(declared, "")).toEqual({ error: "", valid: false, entry: null });
        expect(validatePortRemapDraft(declared, "9090").valid).toBe(true);
    });

    it("builds the remap array with optional declared conflicts and required active ones", () => {
        const active = conflict();
        const declared = conflict({
            service: "api",
            hostPort: "8081",
            conflicts: [{ stackName: "old", service: "site", hostPort: "8081", hostIp: null, running: false }],
        });
        const activeKey = portConflictKey(active);
        const declaredKey = portConflictKey(declared);

        const missing = buildPortRemap([active], {});
        expect(missing.valid).toBe(false);
        expect(missing.portRemap).toEqual([]);
        expect(missing.missing).toEqual([activeKey]);
        expect(missing.errors[activeKey]).toBe("required");

        const resolved = buildPortRemap([active, declared], { [activeKey]: "9090" });
        expect(resolved.valid).toBe(true);
        expect(resolved.missing).toEqual([]);
        expect(resolved.errors).toEqual({});
        expect(resolved.portRemap).toEqual([{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }]);

        const optionalOnly = buildPortRemap([declared], {});
        expect(optionalOnly.valid).toBe(true);
        expect(optionalOnly.portRemap).toEqual([]);

        const filled = buildPortRemap([declared], { [declaredKey]: "9091" });
        expect(filled.portRemap).toEqual([{ service: "api", protocol: "tcp", hostPort: "8081", newHostPort: "9091" }]);

        const invalid = buildPortRemap([declared], { [declaredKey]: "9091-9092" });
        expect(invalid.valid).toBe(false);
        expect(invalid.errors[declaredKey]).toBe("length");
        expect(invalid.portRemap).toEqual([]);
    });

    it("rejects duplicate new ports across conflicting bindings", () => {
        const first = conflict();
        const second = conflict({
            hostPort: "8081",
            conflicts: [{ stackName: "old", service: "site", hostPort: "8081", hostIp: null, running: false }],
        });
        const firstKey = portConflictKey(first);
        const secondKey = portConflictKey(second);
        const res = buildPortRemap([first, second], { [firstKey]: "9090", [secondKey]: "9090" });
        expect(res.valid).toBe(false);
        expect(res.portRemap).toHaveLength(1);
        expect(res.errors[secondKey]).toBe("duplicate");
        expect(res.errors[firstKey]).toBeUndefined();
    });
});

describe("inventory normalization and grouping", () => {
    it("normalizes inventory entries with fallback ranges and IPv6 addresses", () => {
        expect(
            normalizePortInventoryEntry({
                stackName: " demo ",
                service: " web ",
                protocol: "UDP",
                hostIp: "[::1]",
                hostStart: 8080,
                hostEnd: 8081,
                running: false,
                containerStart: 80,
                containerEnd: 81,
            }),
        ).toEqual({
            stackName: "demo",
            service: "web",
            protocol: "udp",
            hostIp: "::1",
            hostStart: 8080,
            hostEnd: 8081,
            hostPort: "8080-8081",
            running: false,
            containerStart: 80,
            containerEnd: 81,
        });
        expect(normalizePortInventoryEntry({ stackName: "demo", service: "web", protocol: "bogus", hostPort: "80" })).toBeNull();
        expect(normalizePortInventoryEntry({ stackName: "", service: "web", protocol: "tcp", hostPort: "80" })).toBeNull();
        expect(normalizePortInventoryEntry(null)).toBeNull();
    });

    it("normalizes single conflicts and warnings", () => {
        expect(normalizePortConflict({ service: "web", protocol: "tcp", hostPort: "8080", conflicts: [] })).toBeNull();
        expect(
            normalizePortConflict({
                service: "web",
                protocol: "tcp",
                hostPort: "8080-8081",
                hostIp: "0.0.0.0",
                conflicts: [
                    { stackName: "blog", service: "app", hostPort: "8080", hostIp: "[::]", running: true },
                    { stackName: "", service: "app", hostPort: "8080" },
                ],
                suggestedPort: "9090-9091",
            }),
        ).toEqual({
            service: "web",
            protocol: "tcp",
            hostPort: "8080-8081",
            hostIp: null,
            conflicts: [{ stackName: "blog", service: "app", hostPort: "8080", hostIp: null, running: true }],
            suggestedPort: "9090-9091",
        });
        expect(normalizePortInventoryWarning({ stackName: "demo", message: "  broken  " })).toEqual({
            stackName: "demo",
            message: "broken",
        });
        expect(normalizePortInventoryWarning({ stackName: "demo", message: "  " })).toBeNull();
        expect(normalizePortInventoryWarnings([{ message: "a" }, null, { stackName: "x" }])).toEqual([{ stackName: "", message: "a" }]);
    });

    it("flags entries that overlap a binding of another stack on the same node", () => {
        const wildcard = entry({ stackName: "alpha", hostPort: "8080", hostStart: 8080, hostEnd: 8080 });
        const specific = entry({ stackName: "beta", hostIp: "127.0.0.1", hostPort: "8080", hostStart: 8080, hostEnd: 8080 });
        const udp = entry({ stackName: "gamma", protocol: "udp", hostPort: "8080", hostStart: 8080, hostEnd: 8080 });
        const otherIp = entry({ stackName: "delta", hostIp: "10.0.0.2", hostPort: "8080", hostStart: 8080, hostEnd: 8080 });
        const specificLeft = entry({
            stackName: "alpha",
            service: "api",
            hostIp: "10.0.0.1",
            hostPort: "8080",
            hostStart: 8080,
            hostEnd: 8080,
        });
        const flagged = findConflictingEntries([wildcard, specific, udp]);
        expect(flagged.has(wildcard)).toBe(true);
        expect(flagged.has(specific)).toBe(true);
        expect(flagged.has(udp)).toBe(false);
        const distinctIps = findConflictingEntries([specificLeft, otherIp]);
        expect(distinctIps.size).toBe(0);
        const sameStack = findConflictingEntries([
            entry({ stackName: "solo", service: "a", hostPort: "9090", hostStart: 9090, hostEnd: 9090 }),
            entry({ stackName: "solo", service: "b", hostPort: "9090", hostStart: 9090, hostEnd: 9090 }),
        ]);
        expect(sameStack.size).toBe(0);
    });

    it("formats wildcard host IPs as *", () => {
        expect(formatHostIpLabel(null)).toBe("*");
        expect(formatHostIpLabel("")).toBe("*");
        expect(formatHostIpLabel("0.0.0.0")).toBe("*");
        expect(formatHostIpLabel("::")).toBe("*");
        expect(formatHostIpLabel(" 127.0.0.1 ")).toBe("127.0.0.1");
        expect(formatHostIpLabel("[::1]")).toBe("::1");
    });

    it("groups entries by stack and service", () => {
        const groups = groupInventoryByStack([
            entry({ stackName: "beta", service: "web", running: false }),
            entry({ stackName: "alpha", service: "web", hostPort: "8080", hostStart: 8080, hostEnd: 8080 }),
            entry({ stackName: "alpha", service: "api", hostPort: "8081", hostStart: 8081, hostEnd: 8081, running: false }),
            entry({ stackName: "alpha", service: "web", hostPort: "8082", hostStart: 8082, hostEnd: 8082, running: false }),
        ]);
        expect(groups.map((group) => group.stackName)).toEqual(["alpha", "beta"]);
        expect(groups[0].running).toBe(true);
        expect(groups[0].services.map((service) => service.service)).toEqual(["api", "web"]);
        expect(groups[0].services[1].entries.map((item) => item.hostPort)).toEqual(["8080", "8082"]);
        expect(groups[1].running).toBe(false);
        expect(groupInventoryByStack([])).toEqual([]);
    });
});
