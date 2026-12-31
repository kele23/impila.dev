import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const { agentAck, emitTopAck } = vi.hoisted(() => ({ agentAck: vi.fn(), emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ agentAck, emitTopAck }));

import {
    OPS_LIST_DEFAULT_LIMIT,
    OPS_LIST_MAX_LIMIT,
    OPS_POLICY_MODES,
    OPS_REQUEST_TIMEOUT_MS,
    OPS_STACK_NAME_RE,
    OPS_TASK_TIMEOUT_MS,
    defaultStackOpsPolicy,
    getOpsConfig,
    getOpsLogRotationStatus,
    getOpsInventory,
    getSelfUpdateStatus,
    listAlertEvents,
    listOpsRuns,
    normalizeInventory,
    normalizeInventoryNode,
    normalizeOpsResult,
    normalizeOpsLogRotationStatus,
    opsConfigToInput,
    runOpsTask,
    runSelfUpdate,
    setOpsConfig,
    testAlertChannel,
    withOpsTimeout,
} from "./ops";
import type { OpsAlertEvent, OpsConfigInput, OpsConfigPublic, OpsInventoryNode, OpsRun, OpsRunTaskRes } from "./ops";

function publicConfig(overrides: Partial<OpsConfigPublic> = {}): OpsConfigPublic {
    return {
        alerts: {
            webhook: { enabled: true, url: "https://example.com/hook", secretSet: true },
            telegram: { enabled: true, chatId: "-1001234567890", messageThreadId: 7, botTokenSet: true },
            email: {
                enabled: true,
                host: "smtp.example.com",
                port: 587,
                security: "starttls",
                username: "alerts@example.com",
                from: "impila@example.com",
                recipients: ["ops@example.com"],
                timeoutSeconds: 15,
                tlsVerify: true,
                passwordSet: true,
            },
            thresholds: {
                staleBackupHours: 24,
                storeMinFreeMb: 512,
                diskUsedPercent: 85,
                nodeOffline: true,
                containers: true,
            },
            cooldownMinutes: 30,
        },
        policies: {
            demo: { mode: "update", preBackup: true, rollback: true, heal: false, autoSleep: true },
        },
        hygiene: {
            enabled: true,
            pruneDanglingImages: true,
            pruneBuildCache: false,
            pruneOrphanVolumes: false,
            minFreePercent: 15,
            intervalHours: 24,
        },
        logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
        updates: {
            checkIntervalMinutes: 60,
            verifyDelaySeconds: 30,
            healCooldownMinutes: 10,
        },
        selfUpdate: {
            enabled: false,
            autoApply: false,
            preBackup: true,
            checkIntervalMinutes: 1440,
        },
        placement: {
            enabled: false,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
        },
        autoSleep: {
            enabled: false,
            idleMinutes: 60,
        },
        ...overrides,
    };
}

function alertEvent(overrides: Partial<OpsAlertEvent> = {}): OpsAlertEvent {
    return {
        id: 1,
        kind: "backup-failed",
        dedupeKey: "backup-failed:7",
        subject: "demo",
        message: "Backup failed",
        payload: { stackName: "demo" },
        status: "sent",
        attempts: 1,
        error: null,
        createdAt: "2026-12-27T00:00:00.000Z",
        sentAt: "2026-12-27T00:00:01.000Z",
        deliveries: [
            {
                channel: "webhook",
                status: "sent",
                attempts: 1,
                error: null,
                sentAt: "2026-12-27T00:00:01.000Z",
            },
        ],
        ...overrides,
    };
}

function opsRun(overrides: Partial<OpsRun> = {}): OpsRun {
    return {
        id: 3,
        kind: "prune",
        stackName: null,
        status: "success",
        detail: "Pruned 2 images",
        startedAt: "2026-12-27T00:00:00.000Z",
        finishedAt: "2026-12-27T00:00:05.000Z",
        durationMs: 5000,
        ...overrides,
    };
}

function inventoryNode(overrides: Partial<OpsInventoryNode> = {}): OpsInventoryNode {
    return {
        nodeId: "node-a",
        name: "Primary",
        status: "local",
        hostname: "host-a",
        platform: "linux",
        cpus: 8,
        cpuModel: "Test CPU",
        load1: 0.42,
        totalMemBytes: 16 * 1024 * 1024 * 1024,
        freeMemBytes: 8 * 1024 * 1024 * 1024,
        uptimeSeconds: 3600,
        disk: [{ path: "/data", totalBytes: 1000, freeBytes: 400, usedPercent: 60 }],
        stacks: 5,
        runningStacks: 3,
        version: "1.5.0",
        ...overrides,
    };
}

beforeEach(() => {
    agentAck.mockReset();
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("ops RPC wrappers", () => {
    it("targets a paired node over the agent channel when an endpoint is given", async () => {
        const config = publicConfig();
        agentAck.mockResolvedValue({ ok: true, config });
        await expect(getOpsConfig("node-b")).resolves.toEqual({ ok: true, config });
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "getOpsConfig");
        expect(emitTopAck).not.toHaveBeenCalled();

        const input = opsConfigToInput(config);
        expect(input.placement.auto).toEqual(config.placement.auto);
        expect(input.placement.auto).not.toBe(config.placement.auto);
        agentAck.mockResolvedValueOnce({ ok: true, config });
        await expect(setOpsConfig(input, "node-b")).resolves.toEqual({ ok: true, config });
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "setOpsConfig", input);

        agentAck.mockResolvedValueOnce({ ok: true, events: [] });
        await listAlertEvents({ limit: 25 }, "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "listAlertEvents", { limit: 25 });

        agentAck.mockResolvedValueOnce({ ok: true, runs: [] });
        await listOpsRuns({ limit: 10 }, "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "listOpsRuns", { limit: 10 });

        agentAck.mockResolvedValueOnce({ ok: true, delivered: true });
        await testAlertChannel("node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "testAlertChannel");

        agentAck.mockResolvedValueOnce({ ok: true, task: "prune", run: opsRun() });
        await runOpsTask({ task: "prune" }, "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "runOpsTask", { task: "prune" });

        const logRotation = { enabled: true, maxSize: "10m", maxFiles: 3, checkedAt: "2026-01-01T00:00:00.000Z", stacks: [] };
        agentAck.mockResolvedValueOnce({ ok: true, status: logRotation });
        await getOpsLogRotationStatus("node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "getOpsLogRotationStatus");

        const status = { supported: true, updateAvailable: false };
        agentAck.mockResolvedValueOnce({ ok: true, status });
        await getSelfUpdateStatus("node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "getSelfUpdateStatus");

        agentAck.mockResolvedValueOnce({ ok: true, action: "check", status });
        await runSelfUpdate("check", "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "runSelfUpdate", { action: "check" });
    });

    it("exposes standard and task timeouts plus list limits", () => {
        expect(OPS_REQUEST_TIMEOUT_MS).toBe(30 * 1000);
        expect(OPS_TASK_TIMEOUT_MS).toBe(30 * 60 * 1000);
        expect(OPS_LIST_DEFAULT_LIMIT).toBe(50);
        expect(OPS_LIST_MAX_LIMIT).toBe(200);
        expect(OPS_POLICY_MODES).toEqual(["off", "notify", "update"]);
    });

    it("accepts server stack names and rejects invalid policy keys", () => {
        expect(OPS_STACK_NAME_RE.test("demo")).toBe(true);
        expect(OPS_STACK_NAME_RE.test("my_stack-2.0")).toBe(true);
        expect(OPS_STACK_NAME_RE.test("-leading")).toBe(false);
        expect(OPS_STACK_NAME_RE.test("has space")).toBe(false);
        expect(OPS_STACK_NAME_RE.test("a".repeat(65))).toBe(false);
    });

    it("loads the public config without extra arguments", async () => {
        const config = publicConfig();
        emitTopAck.mockResolvedValue({ ok: true, config });
        await expect(getOpsConfig()).resolves.toEqual({ ok: true, config });
        expect(emitTopAck).toHaveBeenCalledWith("getOpsConfig");
    });

    it("treats a successful reply without a config object as a failure", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await expect(getOpsConfig()).resolves.toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
        emitTopAck.mockResolvedValue({ ok: true, config: "nope" });
        await expect(getOpsConfig()).resolves.toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
    });

    it("sends setOpsConfig as a single object and returns the public config", async () => {
        const config = publicConfig();
        const input = opsConfigToInput(config);
        emitTopAck.mockResolvedValue({ ok: true, config });
        await expect(setOpsConfig(input)).resolves.toEqual({ ok: true, config });
        expect(emitTopAck).toHaveBeenCalledWith("setOpsConfig", input);
    });

    it("strips secretSet when converting public config to a write payload", () => {
        const config = publicConfig();
        const input = opsConfigToInput(config);
        expect(input.alerts.webhook).toEqual({ enabled: true, url: "https://example.com/hook" });
        expect("secret" in input.alerts.webhook).toBe(false);
        expect("secretSet" in input.alerts.webhook).toBe(false);
        expect(input.alerts.telegram).toEqual({ enabled: true, chatId: "-1001234567890", messageThreadId: 7 });
        expect("botToken" in input.alerts.telegram).toBe(false);
        expect("botTokenSet" in input.alerts.telegram).toBe(false);
        expect(input.alerts.email).toEqual({
            enabled: true,
            host: "smtp.example.com",
            port: 587,
            security: "starttls",
            username: "alerts@example.com",
            from: "impila@example.com",
            recipients: ["ops@example.com"],
            timeoutSeconds: 15,
            tlsVerify: true,
        });
        expect("password" in input.alerts.email).toBe(false);
        expect("passwordSet" in input.alerts.email).toBe(false);
        expect(input.policies).toEqual(config.policies);
        expect(input.hygiene).toEqual(config.hygiene);
        expect(input.logRotation).toEqual(config.logRotation);
        expect(input.logRotation).not.toBe(config.logRotation);
        expect(input.updates).toEqual(config.updates);
        expect(input.selfUpdate).toEqual(config.selfUpdate);
        expect(input.selfUpdate.preBackup).toBe(true);
        expect(input.placement).toEqual(config.placement);
        expect(input.placement).not.toBe(config.placement);
        expect(input.autoSleep).toEqual(config.autoSleep);
        expect(input.autoSleep).not.toBe(config.autoSleep);
        input.policies.demo.mode = "off";
        input.alerts.thresholds.staleBackupHours = 1;
        input.placement.enabled = true;
        input.logRotation.enabled = true;
        input.autoSleep.enabled = true;
        expect(config.policies.demo.mode).toBe("update");
        expect(config.alerts.thresholds.staleBackupHours).toBe(24);
        expect(config.placement.enabled).toBe(false);
        expect(config.logRotation.enabled).toBe(false);
        expect(config.autoSleep.enabled).toBe(false);
    });

    it("accepts an explicit empty secret for clearing the stored secret", () => {
        const input: OpsConfigInput = {
            ...opsConfigToInput(publicConfig()),
            alerts: {
                ...opsConfigToInput(publicConfig()).alerts,
                webhook: { enabled: false, url: "", secret: "" },
            },
        };
        expect(input.alerts.webhook).toEqual({ enabled: false, url: "", secret: "" });
    });

    it("lists alert events with an empty query by default", async () => {
        emitTopAck.mockResolvedValueOnce({ ok: true, events: [alertEvent()] });
        await expect(listAlertEvents()).resolves.toEqual({ ok: true, events: [alertEvent()] });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", {});

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(listAlertEvents({})).resolves.toEqual({ ok: true, events: [] });
    });

    it("forwards trimmed kind and clamped limits for alert events", async () => {
        emitTopAck.mockResolvedValue({ ok: true, events: [] });
        await listAlertEvents({ limit: 25, kind: " backup-failed " });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", { limit: 25, kind: "backup-failed" });
        await listAlertEvents({ limit: 250 });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", { limit: 200 });
        await listAlertEvents({ limit: 12.9 });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", { limit: 12 });
        await listAlertEvents({ limit: 0, kind: "   " });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", {});
        await listAlertEvents({ limit: Number.NaN });
        expect(emitTopAck).toHaveBeenLastCalledWith("listAlertEvents", {});
    });

    it("lists ops runs and normalizes a missing runs array", async () => {
        emitTopAck.mockResolvedValueOnce({ ok: true, runs: [opsRun()] });
        await expect(listOpsRuns()).resolves.toEqual({ ok: true, runs: [opsRun()] });
        expect(emitTopAck).toHaveBeenLastCalledWith("listOpsRuns", {});

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(listOpsRuns({ limit: 10, kind: "prune" })).resolves.toEqual({ ok: true, runs: [] });
        expect(emitTopAck).toHaveBeenLastCalledWith("listOpsRuns", { limit: 10, kind: "prune" });
    });

    it("tests the alert channel and normalizes delivered/error", async () => {
        emitTopAck.mockResolvedValueOnce({ ok: true, delivered: true });
        await expect(testAlertChannel()).resolves.toEqual({ ok: true, delivered: true });
        expect(emitTopAck).toHaveBeenCalledWith("testAlertChannel");

        emitTopAck.mockResolvedValueOnce({
            ok: true,
            delivered: false,
            results: [
                { channel: "webhook", ok: true },
                { channel: "telegram", ok: false, error: "Telegram rejected the bot token (HTTP 401)" },
                { channel: "bogus", ok: false },
            ],
            error: "Telegram rejected the bot token (HTTP 401)",
        });
        await expect(testAlertChannel("", "telegram")).resolves.toEqual({
            ok: true,
            delivered: false,
            results: [
                { channel: "webhook", ok: true },
                { channel: "telegram", ok: false, error: "Telegram rejected the bot token (HTTP 401)" },
            ],
            error: "Telegram rejected the bot token (HTTP 401)",
        });
        expect(emitTopAck).toHaveBeenLastCalledWith("testAlertChannel", { channel: "telegram" });

        emitTopAck.mockResolvedValueOnce({ ok: true, delivered: false, error: "HTTP 500" });
        await expect(testAlertChannel()).resolves.toEqual({ ok: true, delivered: false, error: "HTTP 500" });

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(testAlertChannel()).resolves.toEqual({ ok: true, delivered: false });

        emitTopAck.mockResolvedValueOnce({ ok: false, msg: "ops.errors.test", msgi18n: true });
        await expect(testAlertChannel()).resolves.toEqual({ ok: false, msg: "ops.errors.test", msgi18n: true });
    });

    it("runs ops tasks as a single object and fills a missing run/task", async () => {
        emitTopAck.mockResolvedValueOnce({ ok: true, task: "prune", run: opsRun() });
        await expect(runOpsTask({ task: "prune" })).resolves.toEqual({ ok: true, task: "prune", run: opsRun() });
        expect(emitTopAck).toHaveBeenLastCalledWith("runOpsTask", { task: "prune" });

        emitTopAck.mockResolvedValueOnce({ ok: true, task: "update-check", run: null });
        await expect(runOpsTask({ task: "update-check" })).resolves.toEqual({ ok: true, task: "update-check", run: null });

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(runOpsTask({ task: "update-check" })).resolves.toEqual({ ok: true, task: "update-check", run: null });

        emitTopAck.mockResolvedValueOnce({ ok: true, task: "log-rotation", run: opsRun({ kind: "log-rotation" }) });
        await expect(runOpsTask({ task: "log-rotation" })).resolves.toEqual({
            ok: true,
            task: "log-rotation",
            run: opsRun({ kind: "log-rotation" }),
        });
        expect(emitTopAck).toHaveBeenLastCalledWith("runOpsTask", { task: "log-rotation" });

        emitTopAck.mockResolvedValueOnce({ ok: true, task: "placement-auto", run: null });
        await expect(runOpsTask({ task: "placement-auto" })).resolves.toEqual({
            ok: true,
            task: "placement-auto",
            run: null,
        });
        expect(emitTopAck).toHaveBeenLastCalledWith("runOpsTask", { task: "placement-auto" });
    });

    it("normalizes log rotation status reports and falls back on malformed payloads", async () => {
        const status = {
            enabled: true,
            maxSize: "10m",
            maxFiles: 3,
            checkedAt: "2026-01-01T00:00:00.000Z",
            stacks: [
                {
                    stackName: "demo",
                    status: "pending",
                    running: true,
                    services: 2,
                    overriddenServices: ["web", "db"],
                    unsupportedServices: [{ service: "log", driver: "syslog" }],
                    containers: [
                        {
                            name: "demo-web-1",
                            service: "web",
                            driver: "json-file",
                            maxSize: "1m",
                            maxFiles: "1",
                            running: true,
                            supported: true,
                            compliant: false,
                        },
                    ],
                    message: null,
                },
            ],
        };
        emitTopAck.mockResolvedValueOnce({ ok: true, status });
        await expect(getOpsLogRotationStatus()).resolves.toEqual({ ok: true, status });
        expect(emitTopAck).toHaveBeenLastCalledWith("getOpsLogRotationStatus");

        expect(normalizeOpsLogRotationStatus(null)).toBeNull();
        expect(normalizeOpsLogRotationStatus({})).toBeNull();
        expect(
            normalizeOpsLogRotationStatus({ enabled: true, stacks: [{ stackName: "demo", status: "bogus" }, { status: "pending" }] }),
        ).toEqual({
            enabled: true,
            maxSize: "10m",
            maxFiles: 3,
            checkedAt: "",
            stacks: [
                {
                    stackName: "demo",
                    status: "error",
                    running: false,
                    services: 0,
                    overriddenServices: [],
                    unsupportedServices: [],
                    containers: [],
                    message: null,
                },
            ],
        });

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(getOpsLogRotationStatus()).resolves.toEqual({
            ok: false,
            msg: "ops.errors.logRotationStatus",
            msgi18n: true,
        });
    });

    it("loads self-update status and normalizes check/apply actions", async () => {
        const status = { supported: true, updateAvailable: true };
        emitTopAck.mockResolvedValueOnce({ ok: true, status });
        await expect(getSelfUpdateStatus()).resolves.toEqual({ ok: true, status });
        expect(emitTopAck).toHaveBeenCalledWith("getSelfUpdateStatus");

        emitTopAck.mockResolvedValueOnce({ ok: true, action: "check", status });
        await expect(runSelfUpdate("check")).resolves.toEqual({ ok: true, action: "check", status });
        expect(emitTopAck).toHaveBeenLastCalledWith("runSelfUpdate", { action: "check" });

        emitTopAck.mockResolvedValueOnce({ ok: true, status });
        await expect(runSelfUpdate("apply")).resolves.toEqual({ ok: true, action: "apply", status });
        expect(emitTopAck).toHaveBeenLastCalledWith("runSelfUpdate", { action: "apply" });

        emitTopAck.mockResolvedValueOnce({ ok: true, action: "bogus", status });
        await expect(runSelfUpdate("check")).resolves.toEqual({ ok: true, action: "check", status });

        emitTopAck.mockResolvedValueOnce({ ok: false, msg: "ops.errors.failed", msgi18n: true });
        await expect(runSelfUpdate("apply")).resolves.toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
    });

    it("loads inventory with normalized nodes and drops malformed entries", async () => {
        const node = inventoryNode();
        emitTopAck.mockResolvedValueOnce({
            ok: true,
            inventory: [node, { name: "no id" }, { nodeId: "node-b", status: "weird", disk: [{ path: "" }, "bad"] }],
        });
        const res = await getOpsInventory();
        expect(emitTopAck).toHaveBeenCalledWith("getOpsInventory");
        expect(res.ok).toBe(true);
        expect(res.inventory).toHaveLength(2);
        expect(res.inventory?.[0]).toEqual(node);
        expect(res.inventory?.[1]).toEqual({
            nodeId: "node-b",
            name: "node-b",
            status: "offline",
            hostname: "",
            platform: "",
            cpus: 0,
            cpuModel: "",
            load1: 0,
            totalMemBytes: 0,
            freeMemBytes: 0,
            uptimeSeconds: 0,
            disk: [],
            stacks: 0,
            runningStacks: 0,
            version: null,
        });

        emitTopAck.mockResolvedValueOnce({ ok: true });
        await expect(getOpsInventory()).resolves.toEqual({ ok: true, inventory: [] });
    });

    it("normalizes inventory disk defaults and statuses", () => {
        const node = normalizeInventoryNode({
            nodeId: "node-c",
            name: "  Edge  ",
            status: "unreachable",
            cpus: 4.8,
            disk: [{ path: "/", totalBytes: 200, freeBytes: 50 }],
            version: "",
        });
        expect(node).toMatchObject({
            nodeId: "node-c",
            name: "Edge",
            status: "unreachable",
            cpus: 4,
            disk: [{ path: "/", totalBytes: 200, freeBytes: 50, usedPercent: 75 }],
            version: null,
        });
        expect(normalizeInventoryNode(null)).toBeNull();
        expect(normalizeInventoryNode({ nodeId: "   " })).toBeNull();
        expect(normalizeInventory("not-an-array")).toEqual([]);
        expect(normalizeInventory([inventoryNode({ nodeId: "n1", version: null })])).toHaveLength(1);
    });

    it("keeps backend errors and normalizes plain messages", () => {
        expect(normalizeOpsResult(null)).toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
        expect(normalizeOpsResult({ ok: false })).toEqual({ ok: false, msg: "ops.errors.failed", msgi18n: true });
        expect(normalizeOpsResult({ ok: false, msg: "ops.errors.save", msgi18n: true })).toEqual({
            ok: false,
            msg: "ops.errors.save",
            msgi18n: true,
        });
        expect(normalizeOpsResult({ ok: false, message: "Something broke" })).toEqual({
            ok: false,
            msg: "Something broke",
            msgi18n: false,
            message: "Something broke",
        });
        expect(normalizeOpsResult({ ok: true, extra: 1 })).toEqual({ ok: true, extra: 1 });
        expect(normalizeOpsResult({ ok: false }, "ops.errors.loadConfig")).toEqual({
            ok: false,
            msg: "ops.errors.loadConfig",
            msgi18n: true,
        });
    });

    it("passes handler failures through list and task wrappers", async () => {
        emitTopAck.mockResolvedValue({ ok: false, msg: "ops.errors.save", msgi18n: true });
        await expect(listAlertEvents()).resolves.toEqual({ ok: false, msg: "ops.errors.save", msgi18n: true });
        await expect(listOpsRuns()).resolves.toEqual({ ok: false, msg: "ops.errors.save", msgi18n: true });
        await expect(getOpsInventory()).resolves.toEqual({ ok: false, msg: "ops.errors.save", msgi18n: true });
        await expect(runOpsTask({ task: "prune" })).resolves.toEqual({ ok: false, msg: "ops.errors.save", msgi18n: true });
        await expect(setOpsConfig(opsConfigToInput(publicConfig()))).resolves.toEqual({
            ok: false,
            msg: "ops.errors.save",
            msgi18n: true,
        });
    });

    it("times out standard requests and maps rejections to translated errors", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = getOpsConfig();
        await vi.advanceTimersByTimeAsync(OPS_REQUEST_TIMEOUT_MS - 1);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({ ok: false, msg: "ops.errors.timeout", msgi18n: true });

        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(getOpsConfig()).resolves.toEqual({ ok: false, msg: "ops.errors.generic", msgi18n: true });
    });

    it("uses the 30 minute timeout for ops tasks", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        let settled = false;
        const pending = runOpsTask({ task: "update-check" }).then((res: OpsRunTaskRes) => {
            settled = true;
            return res;
        });
        await vi.advanceTimersByTimeAsync(OPS_REQUEST_TIMEOUT_MS + 1000);
        expect(settled).toBe(false);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(OPS_TASK_TIMEOUT_MS - (OPS_REQUEST_TIMEOUT_MS + 1000));
        await expect(pending).resolves.toEqual({ ok: false, msg: "ops.errors.timeout", msgi18n: true });
        expect(settled).toBe(true);
    });

    it("ignores late replies after a timeout and clears timers on success", async () => {
        vi.useFakeTimers();
        let resolveRequest: ((value: { ok: boolean }) => void) | undefined;
        const request = new Promise<{ ok: boolean }>((resolve) => {
            resolveRequest = resolve;
        });
        const timedOut = withOpsTimeout(request, 1000);
        await vi.advanceTimersByTimeAsync(1000);
        await expect(timedOut).resolves.toEqual({ ok: false, msg: "ops.errors.timeout", msgi18n: true });
        resolveRequest?.({ ok: true });
        await expect(withOpsTimeout(Promise.resolve({ ok: true, config: publicConfig() }), 1000)).resolves.toMatchObject({
            ok: true,
        });
        expect(vi.getTimerCount()).toBe(0);
    });

    it("returns fresh default policies", () => {
        const first = defaultStackOpsPolicy();
        const second = defaultStackOpsPolicy();
        expect(first).toEqual({ mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: false });
        first.mode = "off";
        expect(second.mode).toBe("notify");
    });
});

describe("self-update i18n coverage", () => {
    const en = JSON.parse(readFileSync(new URL("../../lang/en.json", import.meta.url), "utf8")) as Record<string, unknown>;

    function hasKey(key: string): boolean {
        let cursor: unknown = en;
        for (const part of key.split(".")) {
            if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
                return false;
            }
            const record = cursor as Record<string, unknown>;
            if (!(part in record)) {
                return false;
            }
            cursor = record[part];
        }
        return typeof cursor === "string" && cursor.length > 0;
    }

    it("contains the self-update backup, alert and activity labels", () => {
        const keys = [
            "ops.kinds.self-update",
            "ops.kinds.self-update-available",
            "ops.kinds.self-update-pre-backup-failed",
            "ops.kinds.self-update-failed",
            "ops.activity.status.started",
            "ops.selfUpdate.preBackupEnabled",
            "ops.selfUpdate.preBackupHint",
            "ops.selfUpdate.preBackup.success",
            "ops.selfUpdate.preBackup.failed",
            "ops.selfUpdate.preBackup.skipped",
            "ops.selfUpdate.preBackup.snapshots",
            "ops.selfUpdate.preBackup.pruned",
        ];
        for (const key of keys) {
            expect(hasKey(key), key).toBe(true);
        }
    });
});
