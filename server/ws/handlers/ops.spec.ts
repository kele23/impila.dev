import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler } from "../context";
import { ValidationError } from "../../util";
import { opsHandlers } from "./ops";

const configMocks = vi.hoisted(() => ({
    getOpsConfigPublic: vi.fn(),
    setOpsConfig: vi.fn(),
}));
const alertMocks = vi.hoisted(() => ({
    listAlertEvents: vi.fn(),
    testAlertChannel: vi.fn(),
}));
const runMocks = vi.hoisted(() => ({
    listOpsRuns: vi.fn(),
}));
const inventoryMocks = vi.hoisted(() => ({
    getOpsInventory: vi.fn(),
}));
const portsMocks = vi.hoisted(() => ({
    getOpsPorts: vi.fn(),
}));
const policyMocks = vi.hoisted(() => ({
    runOpsPolicyTick: vi.fn(),
}));
const autoPlacementMocks = vi.hoisted(() => ({
    runOpsAutoPlacement: vi.fn(),
}));
const hygieneMocks = vi.hoisted(() => ({
    runOpsHygiene: vi.fn(),
}));
const logRotationMocks = vi.hoisted(() => ({
    getOpsLogRotationStatus: vi.fn(),
    runOpsLogRotation: vi.fn(),
}));
const selfUpdateMocks = {
    getStatus: vi.fn(),
    check: vi.fn(),
    apply: vi.fn(),
};
const placementMocks = vi.hoisted(() => {
    class GatewayPlacementError extends Error {
        readonly code: string;
        readonly details?: Record<string, unknown>;
        constructor(code: string, message: string, details?: Record<string, unknown>) {
            super(message);
            this.name = "GatewayPlacementError";
            this.code = code;
            this.details = details;
        }
    }
    return {
        previewGatewayPlacement: vi.fn(),
        executeGatewayPlacement: vi.fn(),
        GatewayPlacementError,
    };
});

vi.mock("../../services/ops-config", () => configMocks);
vi.mock("../../services/ops-alerts", () => alertMocks);
vi.mock("../../services/ops-runs", () => runMocks);
vi.mock("../../services/ops-inventory", () => inventoryMocks);
vi.mock("../../services/port-inventory", () => portsMocks);
vi.mock("../../services/ops-policies", () => policyMocks);
vi.mock("../../services/ops-auto-placement", () => autoPlacementMocks);
vi.mock("../../services/ops-hygiene", () => hygieneMocks);
vi.mock("../../services/ops-log-rotation", () => logRotationMocks);
vi.mock("../../services/gateway-placement-run", () => placementMocks);

function makeContext() {
    const ctx = {
        runtime: { authz: { requireUser: vi.fn(() => ({ id: 7, role: "admin" })) }, selfUpdate: selfUpdateMocks },
        session: { userID: 7, endpoint: "" },
    } as unknown as RpcContext;
    return ctx;
}

async function call(handler: RpcHandler | undefined, ctx: RpcContext, args: unknown[] = []) {
    expect(handler).toBeTypeOf("function");
    const replies: unknown[] = [];
    await (handler as RpcHandler)(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

const publicConfig = {
    alerts: {
        webhook: { enabled: true, url: "https://hooks.example/impila", secretSet: true },
        telegram: { enabled: false, chatId: "", messageThreadId: null, botTokenSet: false },
        email: {
            enabled: false,
            host: "",
            port: 587,
            security: "starttls",
            username: "",
            from: "",
            recipients: [],
            timeoutSeconds: 15,
            tlsVerify: true,
            passwordSet: false,
        },
        thresholds: {
            staleBackupHours: 48,
            storeMinFreeMb: 1024,
            diskUsedPercent: 85,
            nodeOffline: true,
            containers: true,
        },
        cooldownMinutes: 30,
    },
    policies: { demo: { mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: false } },
    hygiene: {
        enabled: false,
        pruneDanglingImages: true,
        pruneBuildCache: true,
        pruneOrphanVolumes: false,
        minFreePercent: 15,
        intervalHours: 24,
    },
    logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
    updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 10, healCooldownMinutes: 60 },
    selfUpdate: { enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 },
    autoSleep: { enabled: false, idleMinutes: 60 },
};

beforeEach(() => {
    vi.clearAllMocks();
    selfUpdateMocks.getStatus.mockReset();
    selfUpdateMocks.check.mockReset();
    selfUpdateMocks.apply.mockReset();
});

describe("ops WS handlers", () => {
    it("exposes the top-level admin events", () => {
        expect(Object.keys(opsHandlers).sort()).toEqual([
            "executeGatewayPlacement",
            "getOpsConfig",
            "getOpsInventory",
            "getOpsLogRotationStatus",
            "getOpsPorts",
            "getSelfUpdateStatus",
            "listAlertEvents",
            "listOpsRuns",
            "previewGatewayPlacement",
            "runOpsTask",
            "runSelfUpdate",
            "setOpsConfig",
            "testAlertChannel",
        ]);
    });

    it("returns the public config without exposing the webhook secret", async () => {
        const ctx = makeContext();
        configMocks.getOpsConfigPublic.mockResolvedValue(publicConfig);
        const replies = await call(opsHandlers.getOpsConfig, ctx, []);
        expect(configMocks.getOpsConfigPublic).toHaveBeenCalledWith(ctx.runtime);
        expect(replies).toEqual([{ ok: true, config: publicConfig }]);
        const body = replies[0] as { config: { alerts: { webhook: Record<string, unknown> } } };
        expect(body.config.alerts.webhook.secretSet).toBe(true);
        expect("secret" in body.config.alerts.webhook).toBe(false);
        expect(JSON.stringify(replies)).not.toContain("super-secret");
    });

    it("sets the config and returns the masked public result", async () => {
        const ctx = makeContext();
        const input = {
            ...publicConfig,
            alerts: { ...publicConfig.alerts, webhook: { enabled: true, url: "https://hooks.example/impila" } },
        };
        configMocks.setOpsConfig.mockResolvedValue(publicConfig);
        const replies = await call(opsHandlers.setOpsConfig, ctx, [input]);
        expect(configMocks.setOpsConfig).toHaveBeenCalledWith(ctx.runtime, input);
        expect(replies).toEqual([{ ok: true, config: publicConfig }]);
    });

    it("reports invalid config errors without leaking the submitted secret", async () => {
        const ctx = makeContext();
        configMocks.setOpsConfig.mockRejectedValue(new ValidationError("Webhook URL must use http or https"));
        const replies = await call(opsHandlers.setOpsConfig, ctx, [
            { alerts: { webhook: { enabled: true, url: "ftp://bad", secret: "super-secret" } } },
        ]);
        expect(replies).toEqual([{ ok: false, msg: "Webhook URL must use http or https" }]);
        expect(JSON.stringify(replies)).not.toContain("super-secret");
    });

    it("passes limit and kind through to alert event and run listings", async () => {
        const ctx = makeContext();
        const events = [{ id: 1, kind: "backup-failed", dedupeKey: "backup-failed:1" }];
        const runs = [{ id: 2, kind: "prune", stackName: null, status: "success" }];
        alertMocks.listAlertEvents.mockReturnValue(events);
        runMocks.listOpsRuns.mockReturnValue(runs);

        expect(await call(opsHandlers.listAlertEvents, ctx, [{ limit: 5, kind: "backup-failed" }])).toEqual([{ ok: true, events }]);
        expect(alertMocks.listAlertEvents).toHaveBeenCalledWith(ctx.runtime, { limit: 5, kind: "backup-failed" });
        expect(await call(opsHandlers.listAlertEvents, ctx, [])).toEqual([{ ok: true, events }]);
        expect(alertMocks.listAlertEvents).toHaveBeenLastCalledWith(ctx.runtime, {});

        expect(await call(opsHandlers.listOpsRuns, ctx, [{ limit: 10, kind: "prune" }])).toEqual([{ ok: true, runs }]);
        expect(runMocks.listOpsRuns).toHaveBeenCalledWith(ctx.runtime, { limit: 10, kind: "prune" });
        expect(await call(opsHandlers.listOpsRuns, ctx, [])).toEqual([{ ok: true, runs }]);
        expect(runMocks.listOpsRuns).toHaveBeenLastCalledWith(ctx.runtime, {});
    });

    it("rejects non-object list options and service errors with ok:false", async () => {
        const ctx = makeContext();
        expect(await call(opsHandlers.listAlertEvents, ctx, ["bad"])).toEqual([{ ok: false, msg: "Options must be an object" }]);
        expect(alertMocks.listAlertEvents).not.toHaveBeenCalled();
        runMocks.listOpsRuns.mockImplementation(() => {
            throw new Error("limit must be a number");
        });
        expect(await call(opsHandlers.listOpsRuns, ctx, [{ limit: "x" }])).toEqual([{ ok: false, msg: "limit must be a number" }]);
    });

    it("reports per-channel test delivery results with and without errors", async () => {
        const ctx = makeContext();
        alertMocks.testAlertChannel.mockResolvedValue({
            delivered: true,
            results: [{ channel: "webhook", ok: true }],
        });
        expect(await call(opsHandlers.testAlertChannel, ctx, [])).toEqual([
            { ok: true, delivered: true, results: [{ channel: "webhook", ok: true }] },
        ]);
        alertMocks.testAlertChannel.mockResolvedValue({
            delivered: false,
            results: [
                { channel: "webhook", ok: true },
                { channel: "telegram", ok: false, error: "Telegram rejected the bot token (HTTP 401)" },
            ],
            error: "Telegram rejected the bot token (HTTP 401)",
        });
        const replies = await call(opsHandlers.testAlertChannel, ctx, [{ channel: "telegram" }]);
        expect(replies).toEqual([
            {
                ok: true,
                delivered: false,
                results: [
                    { channel: "webhook", ok: true },
                    { channel: "telegram", ok: false, error: "Telegram rejected the bot token (HTTP 401)" },
                ],
                error: "Telegram rejected the bot token (HTTP 401)",
            },
        ]);
        expect(alertMocks.testAlertChannel).toHaveBeenLastCalledWith(ctx.runtime, { channel: "telegram" }, expect.any(Date));
        alertMocks.testAlertChannel.mockResolvedValue({
            delivered: false,
            results: [],
            error: "No alert channel configured",
        });
        expect(await call(opsHandlers.testAlertChannel, ctx, [])).toEqual([
            { ok: true, delivered: false, results: [], error: "No alert channel configured" },
        ]);
        expect(await call(opsHandlers.testAlertChannel, ctx, ["bad"])).toEqual([{ ok: false, msg: "Test options must be an object" }]);
    });

    it("routes manual ops tasks and returns the recorded prune run", async () => {
        const ctx = makeContext();
        policyMocks.runOpsPolicyTick.mockResolvedValue(undefined);
        const run = { id: 3, kind: "prune", stackName: null, status: "success" };
        hygieneMocks.runOpsHygiene.mockResolvedValue(run);

        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "update-check" }])).toEqual([
            { ok: true, task: "update-check", run: null },
        ]);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledWith(ctx.runtime, expect.any(Date), { manual: true });
        expect(hygieneMocks.runOpsHygiene).not.toHaveBeenCalled();

        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "prune" }])).toEqual([{ ok: true, task: "prune", run }]);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledWith(ctx.runtime, expect.any(Date), { manual: true });

        autoPlacementMocks.runOpsAutoPlacement.mockResolvedValue({});
        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "placement-auto" }])).toEqual([
            { ok: true, task: "placement-auto", run: null },
        ]);
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledWith(ctx.runtime, expect.any(Date));
    });

    it("reports log rotation status and runs the manual apply task", async () => {
        const ctx = makeContext();
        const status = { enabled: true, maxSize: "10m", maxFiles: 3, checkedAt: "2026-01-01T00:00:00.000Z", stacks: [] };
        const run = { id: 4, kind: "log-rotation", stackName: null, status: "success" };
        logRotationMocks.getOpsLogRotationStatus.mockResolvedValue(status);
        logRotationMocks.runOpsLogRotation.mockResolvedValue(run);
        expect(await call(opsHandlers.getOpsLogRotationStatus, ctx, [])).toEqual([{ ok: true, status }]);
        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "log-rotation" }])).toEqual([{ ok: true, task: "log-rotation", run }]);
        expect(logRotationMocks.runOpsLogRotation).toHaveBeenCalledWith(ctx.runtime, expect.any(Date), { manual: true });
    });

    it("rejects unknown tasks, missing options and reports task errors", async () => {
        const ctx = makeContext();
        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "restart-all" }])).toEqual([
            { ok: false, msg: "Task must be update-check, prune, log-rotation or placement-auto" },
        ]);
        expect(await call(opsHandlers.runOpsTask, ctx, [])).toEqual([{ ok: false, msg: "Task options must be an object" }]);
        expect(policyMocks.runOpsPolicyTick).not.toHaveBeenCalled();
        expect(hygieneMocks.runOpsHygiene).not.toHaveBeenCalled();

        hygieneMocks.runOpsHygiene.mockRejectedValue(new Error("Docker socket unavailable"));
        expect(await call(opsHandlers.runOpsTask, ctx, [{ task: "prune" }])).toEqual([{ ok: false, msg: "Docker socket unavailable" }]);
    });

    it("returns node and peer capacity inventory", async () => {
        const ctx = makeContext();
        const inventory = [{ nodeId: "local", name: "Local", status: "local", stacks: 2, runningStacks: 1 }];
        inventoryMocks.getOpsInventory.mockResolvedValue(inventory);
        expect(await call(opsHandlers.getOpsInventory, ctx, [])).toEqual([{ ok: true, inventory }]);
        expect(inventoryMocks.getOpsInventory).toHaveBeenCalledWith(ctx.runtime);
    });

    it("returns the cluster port inventory and maps errors", async () => {
        const ctx = makeContext();
        const nodes = [
            { nodeId: "local", name: "Local", status: "local", entries: [], warnings: [] },
            { nodeId: "peer-a", name: "Peer A", status: "unsupported", entries: [], warnings: [] },
        ];
        portsMocks.getOpsPorts.mockResolvedValue(nodes);
        expect(await call(opsHandlers.getOpsPorts, ctx, [])).toEqual([{ ok: true, nodes }]);
        expect(portsMocks.getOpsPorts).toHaveBeenCalledWith(ctx.runtime);

        portsMocks.getOpsPorts.mockRejectedValue(new Error("ports boom"));
        expect(await call(opsHandlers.getOpsPorts, ctx, [])).toEqual([{ ok: false, msg: "ports boom" }]);
    });

    it("returns the self-update status and maps errors", async () => {
        const ctx = makeContext();
        const status = { supported: true, containerId: "abc", updateAvailable: false };
        selfUpdateMocks.getStatus.mockResolvedValue(status);
        expect(await call(opsHandlers.getSelfUpdateStatus, ctx, [])).toEqual([{ ok: true, status }]);
        expect(selfUpdateMocks.getStatus).toHaveBeenCalledWith();

        selfUpdateMocks.getStatus.mockRejectedValueOnce(new Error("inspect failed"));
        expect(await call(opsHandlers.getSelfUpdateStatus, ctx, [])).toEqual([{ ok: false, msg: "inspect failed" }]);
    });

    it("checks and applies self-updates through the admin action", async () => {
        const ctx = makeContext();
        const checked = { supported: true, updateAvailable: true };
        const applied = { ...checked, applying: true };
        selfUpdateMocks.check.mockResolvedValue(checked);
        selfUpdateMocks.apply.mockResolvedValue(applied);

        expect(await call(opsHandlers.runSelfUpdate, ctx, [{ action: "check" }])).toEqual([{ ok: true, action: "check", status: checked }]);
        expect(selfUpdateMocks.apply).not.toHaveBeenCalled();

        expect(await call(opsHandlers.runSelfUpdate, ctx, [{ action: "apply" }])).toEqual([{ ok: true, action: "apply", status: applied }]);
        expect(selfUpdateMocks.check).toHaveBeenCalledTimes(2);
        expect(selfUpdateMocks.apply).toHaveBeenCalledTimes(1);
    });

    it("validates self-update actions and skips apply when no update is available", async () => {
        const ctx = makeContext();
        selfUpdateMocks.check.mockResolvedValue({ supported: true, updateAvailable: false });
        expect(await call(opsHandlers.runSelfUpdate, ctx, [{ action: "apply" }])).toEqual([
            { ok: true, action: "apply", status: { supported: true, updateAvailable: false } },
        ]);
        expect(selfUpdateMocks.apply).not.toHaveBeenCalled();

        expect(await call(opsHandlers.runSelfUpdate, ctx, [{ action: "destroy" }])).toEqual([
            { ok: false, msg: "Self-update action must be check or apply" },
        ]);
        expect(await call(opsHandlers.runSelfUpdate, ctx, [null])).toEqual([{ ok: false, msg: "Self-update options must be an object" }]);
    });

    it("previews and executes gateway placement with structured replies", async () => {
        const ctx = makeContext();
        const plan = { stackName: "web", executable: true, selected: { nodeId: "node-a" } };
        const result = { stackName: "web", placement: plan, target: { nodeId: "node-a" }, auditRunId: 4 };
        placementMocks.previewGatewayPlacement.mockResolvedValue(plan);
        placementMocks.executeGatewayPlacement.mockResolvedValue(result);
        expect(await call(opsHandlers.previewGatewayPlacement, ctx, [{ stackName: "web" }])).toEqual([{ ok: true, placement: plan }]);
        expect(placementMocks.previewGatewayPlacement).toHaveBeenCalledWith(ctx.runtime, 7, { stackName: "web" });
        expect(await call(opsHandlers.executeGatewayPlacement, ctx, [{ stackName: "web" }])).toEqual([{ ok: true, ...result }]);
        expect(placementMocks.executeGatewayPlacement).toHaveBeenCalledWith(ctx.runtime, ctx.session, 7, { stackName: "web" });
    });

    it("validates placement options and preserves refusal codes and reasons", async () => {
        const ctx = makeContext();
        expect(await call(opsHandlers.previewGatewayPlacement, ctx, ["bad"])).toEqual([
            { ok: false, msg: "Placement options must be an object" },
        ]);
        expect(placementMocks.previewGatewayPlacement).not.toHaveBeenCalled();
        const reasons = [{ code: "placement-disabled", message: "disabled" }];
        placementMocks.executeGatewayPlacement.mockRejectedValue(
            new placementMocks.GatewayPlacementError("placement-refused", "Placement refused", { reasons }),
        );
        expect(await call(opsHandlers.executeGatewayPlacement, ctx, [{ stackName: "web" }])).toEqual([
            { ok: false, msg: "Placement refused", code: "placement-refused", reasons },
        ]);
        placementMocks.executeGatewayPlacement.mockRejectedValue(
            new placementMocks.GatewayPlacementError("placement-failed", "Placement failed", {
                reasons,
                rollback: "restored",
                auditRunId: 9,
            }),
        );
        expect(await call(opsHandlers.executeGatewayPlacement, ctx, [{ stackName: "web" }])).toEqual([
            {
                ok: false,
                msg: "Placement failed",
                code: "placement-failed",
                reasons,
                rollback: "restored",
                auditRunId: 9,
            },
        ]);
    });
});
