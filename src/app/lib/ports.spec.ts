import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    GATEWAY_ENDPOINT_STACK_NAME,
    PORTS_REQUEST_TIMEOUT_MS,
    buildDrainPortRemaps,
    buildPortRemap,
    drainRemapDescriptor,
    drainRemapKey,
    findConflictingEntries,
    findIngressConflictsForEntry,
    findNodeIngressConflicts,
    formatHostIpLabel,
    gatewayIngressContextKey,
    getOpsPorts,
    groupIngressByStack,
    groupInventoryByStack,
    hasActivePortConflict,
    ingressEntriesWithNodeId,
    ingressIdentityKey,
    isConflictActive,
    normalizeIngressConflict,
    normalizeIngressConflicts,
    normalizeIngressEntries,
    normalizeIngressEntry,
    normalizeOpsPortsNode,
    normalizeOpsPortsNodes,
    normalizeOpsPortsResult,
    normalizePortConflict,
    normalizePortInventoryEntry,
    normalizePortInventoryWarning,
    normalizePortInventoryWarnings,
    normalizePreviewMoveStackPortsRes,
    plannedDrainRemaps,
    portConflictKey,
    portInventoryAgeMs,
    portInventoryWarningLine,
    previewMoveStackPorts,
    validateDrainRemapValue,
    validatePortRemapDraft,
    validatePortRemapValue,
    withPortsTimeout,
} from "./ports";
import type { IngressConflict, OpsPortsNode, PortConflict, PortIngressEntry, PortInventoryEntry } from "./ports";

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
            ingressConflicts: [
                {
                    stackName: " demo ",
                    nodeId: " node-a ",
                    service: "web",
                    host: "  App.Example.COM. ",
                    source: "traefik",
                    conflicts: [
                        { stackName: "blog", nodeId: " node-b ", service: "app", host: " app.example.com ", running: true },
                        { stackName: "", service: "app", host: "app.example.com" },
                    ],
                },
                {
                    service: "bad",
                    host: "x.test",
                    source: "nginx",
                    conflicts: [{ stackName: "a", service: "b", host: "x.test" }],
                },
                { service: "empty", host: "", source: "caddy", conflicts: [{ stackName: "a", service: "b", host: "x.test" }] },
            ],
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
            ingressConflicts: [
                {
                    stackName: "demo",
                    nodeId: "node-a",
                    service: "web",
                    host: "app.example.com",
                    source: "traefik",
                    conflicts: [
                        { stackName: "blog", nodeId: "node-b", service: "app", host: "app.example.com", running: true },
                        { stackName: "", service: "app", host: "app.example.com", running: false },
                    ],
                },
            ],
        });
    });

    it("clears conflicts when the target does not report ports and tolerates missing fields", async () => {
        emitTopAck.mockResolvedValue({
            ok: true,
            supported: false,
            conflicts: [conflict()],
            ingressConflicts: [
                {
                    service: "web",
                    host: "app.example.com",
                    source: "traefik",
                    conflicts: [{ stackName: "blog", service: "app", host: "app.example.com", running: true }],
                },
            ],
        });
        await expect(previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: true,
            supported: false,
            conflicts: [],
            ingressConflicts: [],
            sourceWarnings: [],
            targetWarnings: [],
        });

        emitTopAck.mockResolvedValue({ ok: true });
        await expect(previewMoveStackPorts({ stackName: "demo", source: "", target: "node-b" })).resolves.toEqual({
            ok: true,
            supported: false,
            conflicts: [],
            ingressConflicts: [],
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
            ingressConflicts: [],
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
                    ingress: [
                        { stackName: "demo", service: "web", host: " Demo.Example.com. ", source: "traefik", running: true },
                        { stackName: "demo", service: "bad", host: "", source: "caddy", running: true },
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
                    ingress: [{ stackName: "demo", service: "web", host: "demo.example.com", source: "traefik", running: true }],
                },
                {
                    nodeId: "peer-new",
                    name: "Basement",
                    status: "unsupported",
                    entries: [],
                    warnings: [],
                    ingress: [],
                },
                { nodeId: "peer-off", name: "Attic", status: "offline", entries: [], warnings: [], ingress: [] },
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

describe("drain remap helpers", () => {
    const activeDescriptor = drainRemapDescriptor("alpha", conflict({ suggestedPort: "9090" }));
    const stoppedDescriptor = drainRemapDescriptor(
        "beta",
        conflict({
            service: "api",
            hostPort: "8081",
            conflicts: [{ stackName: "old", service: "site", hostPort: "8081", hostIp: null, running: false }],
        }),
    );

    it("builds descriptors and validates drain remap values", () => {
        expect(activeDescriptor).toEqual({
            stackName: "alpha",
            service: "web",
            protocol: "tcp",
            hostPort: "8080",
            suggestedPort: "9090",
            active: true,
        });
        expect(stoppedDescriptor.active).toBe(false);
        expect(drainRemapKey("alpha", activeDescriptor)).toBe(drainRemapKey("alpha", conflict()));
        expect(drainRemapKey("alpha", activeDescriptor)).not.toBe(drainRemapKey("beta", activeDescriptor));
        expect(validateDrainRemapValue("8080", "9090")).toBe("");
        expect(validateDrainRemapValue("8080-8082", "9090-9092")).toBe("");
        expect(validateDrainRemapValue("8080-8082", "9090-9091")).toBe("length");
        expect(validateDrainRemapValue("8080", "8080")).toBe("unchanged");
        expect(validateDrainRemapValue("8080", "0")).toBe("invalid");
        expect(validateDrainRemapValue("8080", "abc")).toBe("invalid");
    });

    it("builds per-stack port remaps requiring active conflicts and keeping stopped ones optional", () => {
        const activeKey = drainRemapKey("alpha", activeDescriptor);
        const stoppedKey = drainRemapKey("beta", stoppedDescriptor);

        const missing = buildDrainPortRemaps([activeDescriptor, stoppedDescriptor], {});
        expect(missing.valid).toBe(false);
        expect(missing.portRemaps).toEqual({});
        expect(missing.errors[activeKey]).toBe("required");
        expect(missing.errors[stoppedKey]).toBeUndefined();

        const resolved = buildDrainPortRemaps([activeDescriptor, stoppedDescriptor], { [activeKey]: "9090" });
        expect(resolved.valid).toBe(true);
        expect(resolved.errors).toEqual({});
        expect(resolved.portRemaps).toEqual({
            alpha: [{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
        });

        const both = buildDrainPortRemaps([activeDescriptor, stoppedDescriptor], {
            [activeKey]: "9090",
            [stoppedKey]: "9091",
        });
        expect(both.valid).toBe(true);
        expect(both.portRemaps.beta).toEqual([{ service: "api", protocol: "tcp", hostPort: "8081", newHostPort: "9091" }]);
    });

    it("reports invalid lengths, unchanged values and duplicate new ports per stack", () => {
        const first = drainRemapDescriptor("alpha", conflict());
        const second = drainRemapDescriptor(
            "alpha",
            conflict({
                service: "api",
                hostPort: "8081",
                conflicts: [{ stackName: "old", service: "site", hostPort: "8081", hostIp: null, running: true }],
            }),
        );
        const firstKey = drainRemapKey("alpha", first);
        const secondKey = drainRemapKey("alpha", second);

        const length = buildDrainPortRemaps([first], { [firstKey]: "9000-9001" });
        expect(length.valid).toBe(false);
        expect(length.errors[firstKey]).toBe("length");

        const unchanged = buildDrainPortRemaps([first], { [firstKey]: "8080" });
        expect(unchanged.errors[firstKey]).toBe("unchanged");

        const duplicate = buildDrainPortRemaps([first, second], { [firstKey]: "9090", [secondKey]: "9090" });
        expect(duplicate.valid).toBe(false);
        expect(duplicate.errors[firstKey]).toBeUndefined();
        expect(duplicate.errors[secondKey]).toBe("duplicate");
        expect(duplicate.portRemaps.alpha).toHaveLength(1);

        const otherStack = drainRemapDescriptor("beta", conflict());
        const acrossStacks = buildDrainPortRemaps([first, otherStack], {
            [firstKey]: "9090",
            [drainRemapKey("beta", otherStack)]: "9090",
        });
        expect(acrossStacks.valid).toBe(true);
        expect(Object.keys(acrossStacks.portRemaps)).toEqual(["alpha", "beta"]);
    });

    it("keeps planned remap rows from the registry independent of valid remap entries", () => {
        const descriptor = drainRemapDescriptor("alpha", conflict({ suggestedPort: "9090" }));
        const key = drainRemapKey("alpha", descriptor);
        const registry = { [key]: descriptor };

        const invalidBuild = buildDrainPortRemaps([descriptor], { [key]: "9000-" });
        expect(invalidBuild.portRemaps).toEqual({});
        expect(invalidBuild.errors[key]).toBe("invalid");
        expect(plannedDrainRemaps(registry, "alpha", new Set<string>(), { [key]: "9000-" })).toEqual([{ key, descriptor, value: "9000-" }]);
        expect(plannedDrainRemaps(registry, "alpha", new Set<string>(), {})).toEqual([{ key, descriptor, value: "" }]);
        expect(plannedDrainRemaps(registry, "alpha", new Set([key]), { [key]: "9090" })).toEqual([]);
        expect(plannedDrainRemaps(registry, "beta", new Set<string>(), { [key]: "9090" })).toEqual([]);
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
        expect(normalizePortInventoryWarning({ stackName: "", message: "Live port discovery failed" })).toEqual({
            stackName: "",
            message: "Live port discovery failed",
        });
        expect(normalizePortInventoryWarnings([{ stackName: "", message: "node-level warning" }])).toEqual([
            { stackName: "", message: "node-level warning" },
        ]);
        expect(portInventoryWarningLine({ stackName: "", message: "Node-level warning" }, () => "should not be used")).toBe(
            "Node-level warning",
        );
        expect(portInventoryWarningLine({ stackName: "demo", message: "Broken port" }, (stack, message) => stack + ": " + message)).toBe(
            "demo: Broken port",
        );
    });

    it("preserves declared and observed flags and ignores malformed values", () => {
        expect(
            normalizePortInventoryEntry({
                stackName: "demo",
                service: "web",
                protocol: "tcp",
                hostPort: "8080",
                running: true,
                declared: false,
                observed: true,
            }),
        ).toMatchObject({ declared: false, observed: true });
        const plain = normalizePortInventoryEntry({ stackName: "demo", service: "web", protocol: "tcp", hostPort: "8080" });
        expect(plain).not.toBeNull();
        expect(plain?.declared).toBeUndefined();
        expect(plain?.observed).toBeUndefined();
        const malformed = normalizePortInventoryEntry({
            stackName: "demo",
            service: "web",
            protocol: "tcp",
            hostPort: "8080",
            declared: "false",
            observed: 1,
        });
        expect(malformed?.declared).toBeUndefined();
        expect(malformed?.observed).toBeUndefined();
    });

    it("normalizes ingress entries and duplicate-host conflicts", () => {
        expect(
            normalizeIngressEntry({
                stackName: " demo ",
                service: " web ",
                host: " App.Example.com. ",
                source: "traefik",
                running: true,
                nodeId: " node-a ",
            }),
        ).toEqual({
            stackName: "demo",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            running: true,
            nodeId: "node-a",
        });
        expect(normalizeIngressEntry({ stackName: "demo", service: "web", host: "x.test", source: "nginx" })).toBeNull();
        expect(normalizeIngressEntry({ stackName: "demo", service: "web", host: "  ", source: "caddy" })).toBeNull();
        expect(normalizeIngressEntry(null)).toBeNull();
        expect(
            normalizeIngressEntries([
                { stackName: "a", service: "b", host: "x.test", source: "caddy", running: false, nodeId: "n1" },
                null,
                "bogus",
            ]),
        ).toEqual([{ stackName: "a", service: "b", host: "x.test", source: "caddy", running: false, nodeId: "n1" }]);
        expect(
            normalizeIngressConflict({
                stackName: " demo ",
                nodeId: " node-a ",
                service: "web",
                host: " App.Example.com. ",
                source: "traefik",
                conflicts: [
                    { stackName: "blog", nodeId: " node-b ", service: "app", host: " app.example.com ", running: true },
                    { stackName: "", service: "app", host: "app.example.com" },
                ],
            }),
        ).toEqual({
            stackName: "demo",
            nodeId: "node-a",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            conflicts: [
                { stackName: "blog", nodeId: "node-b", service: "app", host: "app.example.com", running: true },
                { stackName: "", service: "app", host: "app.example.com", running: false },
            ],
        });
        expect(normalizeIngressConflict({ service: "web", host: "app.example.com", source: "traefik", conflicts: [] })).toBeNull();
        expect(
            normalizeIngressConflict({
                service: "web",
                host: "app.example.com",
                source: "traefik",
                conflicts: [{ service: "app", host: "app.example.com" }],
            }),
        ).toEqual({
            stackName: "",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            conflicts: [{ stackName: "", service: "app", host: "app.example.com", running: false }],
        });
        expect(
            normalizeIngressConflicts([
                {
                    stackName: "alpha",
                    nodeId: "node-a",
                    service: "web",
                    host: "app.example.com",
                    source: "caddy",
                    conflicts: [{ stackName: "beta", service: "app", host: "app.example.com", running: false }],
                },
                null,
            ]),
        ).toHaveLength(1);
    });

    it("normalizes gateway ingress entries with route attribution", () => {
        expect(
            normalizeIngressEntry({
                stackName: " web ",
                service: " app ",
                host: " App.Example.COM. ",
                source: "gateway",
                running: true,
                nodeId: " node-a ",
                gatewayRouteId: " route-1 ",
                gatewayRouteRole: "entry",
                gatewayRouteKind: "stack",
            }),
        ).toEqual({
            stackName: "web",
            service: "app",
            host: "app.example.com",
            source: "gateway",
            running: true,
            nodeId: "node-a",
            gatewayRouteId: "route-1",
            gatewayRouteRole: "entry",
            gatewayRouteKind: "stack",
        });
        expect(
            normalizeIngressEntry({
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                running: false,
                gatewayRouteRole: "backend",
            }),
        ).toBeNull();
        expect(
            normalizeIngressEntry({
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                running: true,
                gatewayRouteId: "   ",
                gatewayRouteRole: "nonsense",
                gatewayRouteKind: "nonsense",
            }),
        ).toEqual({ stackName: "web", service: "app", host: "app.example.com", source: "gateway", running: true });
        expect(
            normalizeIngressConflict({
                stackName: "web",
                service: "app",
                host: "app.example.com",
                source: "gateway",
                conflicts: [{ stackName: "other", service: "api", host: "app.example.com", running: true }],
            }),
        ).toMatchObject({ source: "gateway" });
        expect(GATEWAY_ENDPOINT_STACK_NAME).toBe("(gateway)");
        expect(gatewayIngressContextKey({ source: "traefik" })).toBeNull();
        expect(gatewayIngressContextKey({ source: "gateway", gatewayRouteRole: "local", gatewayRouteKind: "stack" })).toBe(
            "ops.ports.ingressGatewayLocal",
        );
        expect(gatewayIngressContextKey({ source: "gateway", gatewayRouteRole: "entry", gatewayRouteKind: "stack" })).toBe(
            "ops.ports.ingressGatewayEntry",
        );
        expect(gatewayIngressContextKey({ source: "gateway", gatewayRouteRole: "local", gatewayRouteKind: "endpoint" })).toBe(
            "ops.ports.ingressGatewayEndpoint",
        );
    });

    it("groups ingress hosts by stack and service", () => {
        const entries: PortIngressEntry[] = [
            { stackName: "alpha", service: "web", host: "app.example.com", source: "traefik", running: true },
            { stackName: "alpha", service: "api", host: "api.example.com", source: "caddy", running: false },
            { stackName: "alpha", service: "dup", host: "app.example.com", source: "caddy", running: false },
            { stackName: "beta", service: "app", host: "APP.example.com.", source: "caddy", running: false },
            { stackName: "gamma", service: "web", host: "app.example.com", source: "traefik", running: false },
        ];
        const groups = groupIngressByStack(entries);
        expect(groups.map((group) => group.stackName)).toEqual(["alpha", "beta", "gamma"]);
        expect(groups[0].running).toBe(true);
        expect(groups[1].running).toBe(false);
        expect(groups[0].services.map((service) => service.service)).toEqual(["api", "dup", "web"]);
    });

    it("attributes node ids to ingress entries and builds stable identities", () => {
        const plain: PortIngressEntry = {
            stackName: "s",
            service: "web",
            host: "h.example.com",
            source: "traefik",
            running: true,
        };
        expect(ingressEntriesWithNodeId("node-a", [plain])).toEqual([{ ...plain, nodeId: "node-a" }]);
        expect(ingressEntriesWithNodeId("node-a", [{ ...plain, nodeId: "node-x" }])[0].nodeId).toBe("node-x");
        expect(ingressEntriesWithNodeId("node-a", null)).toEqual([]);
        expect(ingressIdentityKey({ ...plain, nodeId: "node-a" })).not.toBe(ingressIdentityKey({ ...plain, nodeId: "node-b" }));
        expect(ingressIdentityKey(plain)).not.toBe(ingressIdentityKey({ ...plain, service: "api" }));
        expect(ingressIdentityKey(plain)).not.toBe(ingressIdentityKey({ ...plain, source: "caddy" }));
    });

    it("reports same-name stacks across nodes as conflicts without self or wrong-source rows", () => {
        const nodeA: OpsPortsNode = {
            nodeId: "node-a",
            name: "A",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [
                { stackName: "same", service: "web", host: "app.example.com", source: "traefik", running: true },
                { stackName: "alpha", service: "web", host: "dup.example.com", source: "traefik", running: false },
                { stackName: "alpha", service: "web", host: "dup.example.com", source: "caddy", running: false },
            ],
        };
        const nodeB: OpsPortsNode = {
            nodeId: "node-b",
            name: "B",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [
                { stackName: "same", service: "app", host: "app.example.com", source: "caddy", running: false },
                { stackName: "beta", service: "web", host: "dup.example.com", source: "traefik", running: true },
            ],
        };
        const conflictsA = findNodeIngressConflicts(nodeA, [nodeA, nodeB]);
        const sameRow = conflictsA.find((row) => row.stackName === "same" && row.service === "web");
        expect(sameRow).toEqual({
            stackName: "same",
            nodeId: "node-a",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            conflicts: [{ stackName: "same", nodeId: "node-b", service: "app", host: "app.example.com", running: false }],
        });
        const alphaTraefik = conflictsA.find((row) => row.stackName === "alpha" && row.source === "traefik");
        const alphaCaddy = conflictsA.find((row) => row.stackName === "alpha" && row.source === "caddy");
        expect(alphaTraefik).toEqual({
            stackName: "alpha",
            nodeId: "node-a",
            service: "web",
            host: "dup.example.com",
            source: "traefik",
            conflicts: [{ stackName: "beta", nodeId: "node-b", service: "web", host: "dup.example.com", running: true }],
        });
        expect(alphaCaddy?.source).toBe("caddy");
        expect(alphaCaddy?.stackName).toBe("alpha");
        expect(alphaCaddy?.nodeId).toBe("node-a");
        expect(alphaCaddy?.conflicts).toEqual([
            { stackName: "beta", nodeId: "node-b", service: "web", host: "dup.example.com", running: true },
        ]);
        for (const row of conflictsA) {
            expect(row.conflicts.some((target) => target.nodeId === row.nodeId && target.stackName === row.stackName)).toBe(false);
        }
    });

    it("matches ingress conflict rows by identity and keeps duplicate services/sources separate", () => {
        const node: OpsPortsNode = {
            nodeId: "node-c",
            name: "C",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [
                { stackName: "alpha", service: "web", host: "same.example.com", source: "traefik", running: true },
                { stackName: "beta", service: "web", host: "same.example.com", source: "traefik", running: false },
                { stackName: "alpha", service: "web", host: "same.example.com", source: "caddy", running: false },
            ],
        };
        const conflicts = findNodeIngressConflicts(node, [node]);
        expect(conflicts).toHaveLength(3);
        const entries = ingressEntriesWithNodeId("node-c", node.ingress);
        const alphaTraefikRow = findIngressConflictsForEntry(entries[0], conflicts);
        expect(alphaTraefikRow).toHaveLength(1);
        expect(alphaTraefikRow[0]).toMatchObject({ stackName: "alpha", nodeId: "node-c", source: "traefik" });
        expect(alphaTraefikRow[0].conflicts).toEqual([
            { stackName: "beta", nodeId: "node-c", service: "web", host: "same.example.com", running: false },
        ]);
        const betaRow = findIngressConflictsForEntry(entries[1], conflicts);
        expect(betaRow).toHaveLength(1);
        expect(betaRow[0]).toMatchObject({ stackName: "beta", nodeId: "node-c", source: "traefik" });
        expect(betaRow[0].conflicts.every((target) => target.nodeId === "node-c" && target.stackName === "alpha")).toBe(true);
        const alphaCaddyRow = findIngressConflictsForEntry(entries[2], conflicts);
        expect(alphaCaddyRow).toHaveLength(1);
        expect(alphaCaddyRow[0]).toMatchObject({ stackName: "alpha", nodeId: "node-c", source: "caddy" });
        expect(alphaCaddyRow[0].conflicts).toEqual([
            { stackName: "beta", nodeId: "node-c", service: "web", host: "same.example.com", running: false },
        ]);
        for (const row of conflicts) {
            expect(row.conflicts.some((target) => target.nodeId === row.nodeId && target.stackName === row.stackName)).toBe(false);
        }
        const solo: OpsPortsNode = {
            nodeId: "node-d",
            name: "D",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [
                { stackName: "alpha", service: "web", host: "a.example.com", source: "traefik", running: true },
                { stackName: "alpha", service: "api", host: "a.example.com", source: "caddy", running: false },
            ],
        };
        expect(findNodeIngressConflicts(solo, [solo])).toEqual([]);
    });

    it("matches old ingress payloads lacking nodeId or stackName without borrowing sources", () => {
        const sourceEntry = {
            stackName: "alpha",
            nodeId: "node-a",
            service: "web",
            host: "app.example.com",
            source: "traefik" as const,
        };
        const byStack: IngressConflict = {
            stackName: "alpha",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            conflicts: [{ stackName: "beta", service: "app", host: "app.example.com", running: true }],
        };
        expect(findIngressConflictsForEntry(sourceEntry, [byStack])).toEqual([byStack]);
        const byService: IngressConflict = {
            stackName: "",
            service: "web",
            host: "app.example.com",
            source: "traefik",
            conflicts: [{ stackName: "beta", service: "app", host: "app.example.com", running: true }],
        };
        expect(findIngressConflictsForEntry(sourceEntry, [byService])).toEqual([byService]);
        expect(findIngressConflictsForEntry({ ...sourceEntry, source: "caddy" }, [byService])).toEqual([]);
        expect(findIngressConflictsForEntry(sourceEntry, [])).toEqual([]);
    });

    it("tolerates missing ingress from old peers", () => {
        const node: OpsPortsNode | null = normalizeOpsPortsNode({
            nodeId: "old",
            status: "online",
            entries: [{ stackName: "demo", service: "web", protocol: "tcp", hostPort: "80" }],
            warnings: [],
        });
        expect(node?.ingress).toEqual([]);
        expect(node?.entries[0].declared).toBeUndefined();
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

        const host = normalizePortInventoryEntry({
            stackName: "host",
            service: "listener",
            protocol: "tcp",
            hostPort: "80",
            running: true,
            declared: false,
            observed: true,
            hostListener: true,
        });
        expect(host).toMatchObject({ hostListener: true });
        const hostGroups = groupInventoryByStack([host as PortInventoryEntry]);
        expect(hostGroups).toEqual([
            {
                stackName: "host",
                running: true,
                hostListener: true,
                services: [{ service: "listener", entries: [host] }],
            },
        ]);
    });

    it("reports wildcard ingress host overlaps symmetrically in the Ops view", () => {
        const nodeA: OpsPortsNode = {
            nodeId: "node-a",
            name: "A",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [{ stackName: "edge", service: "web", host: "*.example.com", source: "traefik", running: true }],
        };
        const nodeB: OpsPortsNode = {
            nodeId: "node-b",
            name: "B",
            status: "online",
            entries: [],
            warnings: [],
            ingress: [
                { stackName: "api", service: "web", host: "api.example.com", source: "caddy", running: false },
                { stackName: "apex", service: "web", host: "example.com", source: "traefik", running: true },
                { stackName: "deep", service: "web", host: "a.b.example.com", source: "traefik", running: true },
            ],
        };
        const conflicts = findNodeIngressConflicts(nodeA, [nodeA, nodeB]);
        expect(conflicts).toEqual([
            {
                stackName: "edge",
                nodeId: "node-a",
                service: "web",
                host: "*.example.com",
                source: "traefik",
                conflicts: [{ stackName: "api", nodeId: "node-b", service: "web", host: "api.example.com", running: false }],
            },
        ]);
        expect(findNodeIngressConflicts(nodeB, [nodeA, nodeB])[0]).toMatchObject({
            stackName: "api",
            nodeId: "node-b",
            host: "api.example.com",
            conflicts: [{ stackName: "edge", nodeId: "node-a", service: "web", host: "*.example.com", running: true }],
        });
    });

    it("normalizes stale node fields and computes last-known age", () => {
        const capturedAt = "2026-01-01T00:00:00.000Z";
        const stale = normalizeOpsPortsNode({
            nodeId: "peer-old",
            name: "Old peer",
            status: "offline",
            entries: [{ stackName: "web", service: "app", protocol: "tcp", hostPort: "8080" }],
            warnings: [],
            ingress: [],
            stale: true,
            capturedAt,
            ageMs: 120000,
        });
        expect(stale).toMatchObject({ nodeId: "peer-old", stale: true, capturedAt, ageMs: 120000 });
        // Server age wins over a client clock-computed difference from capturedAt.
        expect(portInventoryAgeMs(stale as OpsPortsNode, Date.parse(capturedAt) + 90000)).toBe(120000);
        expect(portInventoryAgeMs({ ageMs: 5000 })).toBe(5000);
        expect(portInventoryAgeMs({ capturedAt: "not a date", ageMs: 5000 })).toBe(5000);
        // Falls back to capturedAt only when the server age is absent or malformed.
        expect(portInventoryAgeMs({ capturedAt }, Date.parse(capturedAt) + 90000)).toBe(90000);
        expect(portInventoryAgeMs({ capturedAt, ageMs: -1 }, Date.parse(capturedAt) + 90000)).toBe(90000);
        expect(portInventoryAgeMs({})).toBeUndefined();
        const live = normalizeOpsPortsNode({ nodeId: "peer-new", status: "online", entries: [], warnings: [] });
        expect(live?.stale).toBeUndefined();
        expect(live?.capturedAt).toBeUndefined();
        expect(live?.ageMs).toBeUndefined();
        const malformed = normalizeOpsPortsNode({
            nodeId: "peer-malformed",
            status: "offline",
            entries: [],
            warnings: [],
            stale: "yes",
            capturedAt: "nope",
            ageMs: -1,
        });
        expect(malformed?.stale).toBeUndefined();
        expect(malformed?.capturedAt).toBeUndefined();
        expect(malformed?.ageMs).toBeUndefined();
    });
});
