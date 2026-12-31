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

function makeConfig(placement: { enabled?: boolean; autoEnabled?: boolean; intervalMinutes?: number } = {}): OpsConfig {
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
            intervalHours: 24,
        },
        logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
        updates: { checkIntervalMinutes: 360, verifyDelaySeconds: 10, healCooldownMinutes: 30 },
        selfUpdate: { enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 },
        placement: {
            enabled: placement.enabled ?? true,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: {
                enabled: placement.autoEnabled ?? true,
                intervalMinutes: placement.intervalMinutes ?? 15,
                cooldownMinutes: 60,
                maxMovesPerRun: 1,
            },
        },
        autoSleep: { enabled: false, idleMinutes: 60 },
    };
}

const T0 = new Date("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function at(ms: number): Date {
    return new Date(T0.getTime() + ms);
}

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

describe("ops scheduler automatic placement integration", () => {
    it("runs on the first tick and then at the configured interval", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ intervalMinutes: 30 }));
        const scheduler = new OpsScheduler(runtime);
        await scheduler.tick(T0);
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(1);
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledWith(runtime, T0);
        await scheduler.tick(at(29 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(30 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(59 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(2);
        await scheduler.tick(at(60 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(3);
    });

    it("clears state on every disabled tick without sampling and re-enables on the next tick", async () => {
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ enabled: false, autoEnabled: true }));
        const scheduler = new OpsScheduler(runtime);
        await scheduler.tick(T0);
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(1);
        await scheduler.tick(at(MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(2);
        configMocks.getOpsConfig.mockResolvedValue(makeConfig({ enabled: true, autoEnabled: true, intervalMinutes: 15 }));
        await scheduler.tick(at(2 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(3);
        await scheduler.tick(at(3 * MINUTE));
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(3);
    });

    it("uses its own in-flight guard without blocking other ticks", async () => {
        let resolvePass: (() => void) | undefined;
        autoPlacementMocks.runOpsAutoPlacement.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolvePass = () => resolve({});
                }),
        );
        const scheduler = new OpsScheduler(runtime);
        const firstTick = scheduler.tick(T0);
        await flush();
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(1);

        const secondTick = scheduler.tick(at(15 * MINUTE));
        await flush();
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(1);
        expect(autoSleepMocks.runOpsAutoSleep).toHaveBeenCalled();
        expect(alertMocks.runOpsAlertEvaluation).toHaveBeenCalled();

        resolvePass?.();
        await Promise.all([firstTick, secondTick]);
        const thirdTick = scheduler.tick(at(30 * MINUTE));
        await flush();
        expect(autoPlacementMocks.runOpsAutoPlacement).toHaveBeenCalledTimes(2);
        resolvePass?.();
        await thirdTick;
    });
});
