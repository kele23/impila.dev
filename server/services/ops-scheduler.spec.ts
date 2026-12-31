import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { OpsScheduler } from "./ops-scheduler";
import type { OpsConfig } from "./ops-types";

const alertMocks = vi.hoisted(() => ({ runOpsAlertEvaluation: vi.fn() }));
const configMocks = vi.hoisted(() => ({ getOpsConfig: vi.fn() }));
const policyMocks = vi.hoisted(() => ({ runOpsPolicyTick: vi.fn() }));
const hygieneMocks = vi.hoisted(() => ({ runOpsHygiene: vi.fn() }));
const autoSleepMocks = vi.hoisted(() => ({ runOpsAutoSleep: vi.fn() }));
const autoPlacementMocks = vi.hoisted(() => ({ runOpsAutoPlacement: vi.fn() }));

vi.mock("./ops-alerts", () => alertMocks);
vi.mock("./ops-config", () => configMocks);
vi.mock("./ops-policies", () => policyMocks);
vi.mock("./ops-hygiene", () => hygieneMocks);
vi.mock("./ops-auto-sleep", () => autoSleepMocks);
vi.mock("./ops-auto-placement", () => autoPlacementMocks);

const runtime = {} as unknown as Runtime;

function makeConfig(
    overrides: {
        checkIntervalMinutes?: number;
        intervalHours?: number;
        selfUpdateEnabled?: boolean;
        selfUpdateAutoApply?: boolean;
        selfUpdateIntervalMinutes?: number;
        autoSleepEnabled?: boolean;
    } = {},
): OpsConfig {
    return {
        alerts: {
            webhook: { enabled: false, url: "", secret: "" },
            telegram: { enabled: false, botToken: "", chatId: "", messageThreadId: null },
            email: {
                enabled: false,
                host: "",
                port: 587,
                security: "starttls",
                username: "",
                password: "",
                from: "",
                recipients: [],
                timeoutSeconds: 15,
                tlsVerify: true,
            },
            thresholds: {
                staleBackupHours: 48,
                storeMinFreeMb: 1024,
                diskUsedPercent: 90,
                nodeOffline: true,
                containers: true,
            },
            cooldownMinutes: 360,
        },
        policies: {},
        hygiene: {
            enabled: false,
            pruneDanglingImages: true,
            pruneBuildCache: true,
            pruneOrphanVolumes: false,
            minFreePercent: 15,
            intervalHours: overrides.intervalHours ?? 24,
        },
        logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
        updates: {
            checkIntervalMinutes: overrides.checkIntervalMinutes ?? 360,
            verifyDelaySeconds: 10,
            healCooldownMinutes: 30,
        },
        selfUpdate: {
            enabled: overrides.selfUpdateEnabled ?? false,
            autoApply: overrides.selfUpdateAutoApply ?? false,
            preBackup: true,
            checkIntervalMinutes: overrides.selfUpdateIntervalMinutes ?? 1440,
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
            enabled: overrides.autoSleepEnabled ?? false,
            idleMinutes: 60,
        },
    };
}

const T0 = new Date("2026-01-01T00:00:00.000Z");

function at(ms: number): Date {
    return new Date(T0.getTime() + ms);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function flush(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
    vi.clearAllMocks();
    alertMocks.runOpsAlertEvaluation.mockResolvedValue(undefined);
    policyMocks.runOpsPolicyTick.mockResolvedValue(undefined);
    hygieneMocks.runOpsHygiene.mockResolvedValue(null);
    autoSleepMocks.runOpsAutoSleep.mockResolvedValue(undefined);
    autoPlacementMocks.runOpsAutoPlacement.mockResolvedValue({});
    configMocks.getOpsConfig.mockResolvedValue(makeConfig());
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("ops scheduler", () => {
    it("runs alerts, policies and hygiene once on the first tick and keeps alert cadence", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 60, intervalHours: 2 }));
        const scheduler = new OpsScheduler(runtime);
        await scheduler.tick(T0);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledWith(runtime, T0);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledWith(runtime, T0, { manual: false });
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledWith(runtime, T0, { manual: false });

        await scheduler.tick(at(4 * MINUTE + 59_000));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(5 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenLastCalledWith(runtime, at(5 * MINUTE));
        await scheduler.tick(at(9 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(10 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(3);
    });

    it("runs policy and hygiene ticks after their own configured intervals", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 60, intervalHours: 2 }));
        const scheduler = new OpsScheduler(runtime);
        await scheduler.tick(T0);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(59 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(60 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenLastCalledWith(runtime, at(60 * MINUTE), { manual: false });
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(119 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(120 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(3);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenLastCalledWith(runtime, at(120 * MINUTE), { manual: false });
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(2);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenLastCalledWith(runtime, at(120 * MINUTE), { manual: false });
    });

    it("runs hygiene on hygiene.intervalHours independently of the policy interval", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 10_000, intervalHours: 2 }));
        const scheduler = new OpsScheduler(runtime);
        await scheduler.tick(T0);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(2 * HOUR - 1));
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(2 * HOUR));
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(2);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenLastCalledWith(runtime, at(2 * HOUR), { manual: false });
        await scheduler.tick(at(3 * HOUR));
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(4 * HOUR));
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(3);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
    });

    it("keeps a long policy run from blocking alert evaluation or hygiene", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 5, intervalHours: 1 }));
        let resolvePolicy!: () => void;
        const policyPending = new Promise<void>((resolve) => {
            resolvePolicy = resolve;
        });
        policyMocks.runOpsPolicyTick.mockReturnValueOnce(policyPending);
        const scheduler = new OpsScheduler(runtime);
        const firstTick = scheduler.tick(T0);
        await flush();
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        // Alerts and hygiene still run while the first policy tick never resolves.
        await scheduler.tick(at(5 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(60 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(3);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(2);

        resolvePolicy();
        await firstTick;
        await scheduler.tick(at(61 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenLastCalledWith(runtime, at(61 * MINUTE), { manual: false });
    });

    it("guards overlapping alerts without blocking policy and skips ticks when stopped", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 5, intervalHours: 1 }));
        let resolveAlerts!: () => void;
        const alertsPending = new Promise<void>((resolve) => {
            resolveAlerts = resolve;
        });
        alertMocks.runOpsAlertEvaluation.mockReturnValueOnce(alertsPending);
        const scheduler = new OpsScheduler(runtime);
        const firstTick = scheduler.tick(T0);
        await flush();
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        await scheduler.tick(at(5 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        resolveAlerts();
        await firstTick;
        await scheduler.tick(at(10 * MINUTE));
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(3);

        const stopped = new OpsScheduler(runtime);
        stopped.stopInterval();
        alertMocks.runOpsAlertEvaluation.mockClear();
        policyMocks.runOpsPolicyTick.mockClear();
        hygieneMocks.runOpsHygiene.mockClear();
        await stopped.tick(T0);
        expect(alertMocks.runOpsAlertEvaluation).not.toHaveBeenCalled();
        expect(policyMocks.runOpsPolicyTick).not.toHaveBeenCalled();
        expect(hygieneMocks.runOpsHygiene).not.toHaveBeenCalled();
    });

    it("logs and swallows errors from alerts, config and task runners", async () => {
        alertMocks.runOpsAlertEvaluation.mockRejectedValueOnce(new Error("alerts down"));
        const scheduler = new OpsScheduler(runtime);
        await expect(scheduler.tick(T0)).resolves.toBeUndefined();
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        alertMocks.runOpsAlertEvaluation.mockResolvedValue(undefined);
        configMocks.getOpsConfig.mockRejectedValueOnce(new Error("config down"));
        await expect(scheduler.tick(at(5 * MINUTE))).resolves.toBeUndefined();
        // Config failed, so the policy/hygiene intervals are unknown and they stay untouched.
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ checkIntervalMinutes: 5, intervalHours: 1 }));
        policyMocks.runOpsPolicyTick.mockRejectedValueOnce(new Error("policy failed"));
        hygieneMocks.runOpsHygiene.mockRejectedValueOnce(new Error("hygiene failed"));
        await expect(scheduler.tick(at(10 * MINUTE))).resolves.toBeUndefined();
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await expect(scheduler.tick(at(15 * MINUTE))).resolves.toBeUndefined();
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(3);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await expect(scheduler.tick(at(60 * MINUTE))).resolves.toBeUndefined();
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(4);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(2);
    });

    it("checks for self-updates on the configured interval when enabled", async () => {
        const selfUpdate = { check: vi.fn().mockResolvedValue(undefined) };
        const selfRuntime = { selfUpdate } as unknown as Runtime;
        configMocks.getOpsConfig.mockResolvedValue(
            makeConfig({ selfUpdateEnabled: true, selfUpdateAutoApply: true, selfUpdateIntervalMinutes: 30 }),
        );
        const scheduler = new OpsScheduler(selfRuntime);
        await scheduler.tick(T0);
        expect(selfUpdate.check).toHaveBeenCalledTimes(1);
        expect(selfUpdate.check).toHaveBeenCalledWith({ autoApply: true });

        await scheduler.tick(at(29 * MINUTE));
        expect(selfUpdate.check).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(30 * MINUTE));
        expect(selfUpdate.check).toHaveBeenCalledTimes(2);

        // Disabled: no checks at all.
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ selfUpdateEnabled: false }));
        selfUpdate.check.mockClear();
        await scheduler.tick(at(120 * MINUTE));
        expect(selfUpdate.check).not.toHaveBeenCalled();

        // Failures are logged and swallowed, and the in-flight guard is released.
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ selfUpdateEnabled: true, selfUpdateIntervalMinutes: 5 }));
        selfUpdate.check.mockRejectedValueOnce(new Error("registry down"));
        await expect(scheduler.tick(at(300 * MINUTE))).resolves.toBeUndefined();
        expect(selfUpdate.check).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(305 * MINUTE));
        expect(selfUpdate.check).toHaveBeenCalledTimes(2);
    });

    it("samples auto-sleep every 5 minutes with its own in-flight guard, including disabled resets", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ autoSleepEnabled: true, checkIntervalMinutes: 5, intervalHours: 1 }));
        let resolveSleep!: () => void;
        const pending = new Promise<void>((resolve) => {
            resolveSleep = resolve;
        });
        autoSleepMocks.runOpsAutoSleep.mockReturnValueOnce(pending);
        const scheduler = new OpsScheduler(runtime);
        const firstTick = scheduler.tick(T0);
        await flush();
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(1);
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledWith(runtime, T0);
        // Still in flight: the next tick must not start another sample.
        await scheduler.tick(at(5 * MINUTE));
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(1);
        // Other subsystems kept running while auto-sleep was pending.
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(2);

        resolveSleep();
        await firstTick;
        await scheduler.tick(at(5 * MINUTE + 1));
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(2);
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenLastCalledWith(runtime, at(5 * MINUTE + 1));
        await scheduler.tick(at(10 * MINUTE));
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(10 * MINUTE + 1));
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(3);

        // Disabled: the gate only clears tracked state, so the reset sample still runs.
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ autoSleepEnabled: false }));
        await scheduler.tick(at(20 * MINUTE));
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalledTimes(4);
    });

    it("starts a 60s unref interval, runs the first tick immediately and stops cleanly", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        const scheduler = new OpsScheduler(runtime);
        scheduler.startInterval();
        await vi.advanceTimersByTimeAsync(0);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenLastCalledWith(runtime, T0);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(59_000);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(4 * MINUTE);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenLastCalledWith(runtime, at(5 * MINUTE));
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        scheduler.stopInterval();
        await vi.advanceTimersByTimeAsync(30 * MINUTE);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(2);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);

        // Starting twice is idempotent; the interval keeps a single timer.
        alertMocks.runOpsAlertEvaluation.mockClear();
        policyMocks.runOpsPolicyTick.mockClear();
        hygieneMocks.runOpsHygiene.mockClear();
        scheduler.startInterval();
        await vi.advanceTimersByTimeAsync(0);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        scheduler.startInterval();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalledTimes(1);
        expect(policyMocks.runOpsPolicyTick).toHaveBeenCalledTimes(1);
        expect(hygieneMocks.runOpsHygiene).toHaveBeenCalledTimes(1);
        scheduler.stopInterval();
    });
});
