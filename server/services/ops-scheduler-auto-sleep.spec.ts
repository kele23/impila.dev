import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { getDockerStats } from "./docker";
import { getOpsConfig } from "./ops-config";
import { autoSleepStatesFor } from "./ops-auto-sleep-state";
import { OpsScheduler } from "./ops-scheduler";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig } from "./ops-types";

vi.mock("./ops-config", () => ({ getOpsConfig: vi.fn() }));
vi.mock("./ops-runs", () => ({ recordOpsRun: vi.fn() }));
vi.mock("./ops-alerts", () => ({
    recordOpsAlert: vi.fn(async () => null),
    runOpsAlertEvaluation: vi.fn(async () => undefined),
}));
vi.mock("./ops-policies", () => ({ runOpsPolicyTick: vi.fn(async () => undefined) }));
vi.mock("./ops-hygiene", () => ({ runOpsHygiene: vi.fn(async () => null) }));
vi.mock("./ops-log-rotation-sync", () => ({ syncLogRotationOverrides: vi.fn(async () => undefined) }));
vi.mock("./ops-auto-placement", () => ({ runOpsAutoPlacement: vi.fn(async () => ({})) }));
vi.mock("./docker", () => ({ getDockerStats: vi.fn() }));

const getOpsConfigMock = vi.mocked(getOpsConfig);
const getDockerStatsMock = vi.mocked(getDockerStats);
const recordOpsRunMock = vi.mocked(recordOpsRun);

const T0 = new Date("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function at(ms: number): Date {
    return new Date(T0.getTime() + ms);
}

function makeConfig(enabled: boolean, idleMinutes = 5): OpsConfig {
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
            thresholds: { staleBackupHours: 48, storeMinFreeMb: 1024, diskUsedPercent: 90, nodeOffline: true, containers: true },
            cooldownMinutes: 30,
        },
        policies: {
            app: { mode: "off", preBackup: true, rollback: true, heal: false, autoSleep: true },
        },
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
            enabled: false,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
        },
        autoSleep: { enabled, idleMinutes },
    };
}

function makeRuntime() {
    const state = { running: true };
    const stack = {
        name: "app",
        path: "/tmp/stacks/app",
        isManagedByDockge: true,
        managedKind: null,
        getOperation: vi.fn(() => undefined),
        getServiceStatusList: vi.fn(async () => new Map([["web", [{ status: state.running ? "running" : "exited", name: "web-1" }]]])),
        stop: vi.fn(async () => {
            state.running = false;
            return 0;
        }),
    };
    const runtime = {
        stackService: { getStack: vi.fn(async () => stack) },
        terminalService: { hasActiveTerminalForPath: vi.fn(() => false) },
        gateway: {
            getStackTraffic: vi.fn(async () => ({
                routed: false,
                routes: [],
                activeRequests: 0,
                activeStreams: 0,
                requests: 0,
                available: true,
                reason: null,
            })),
        },
    } as unknown as Runtime;
    return { runtime, stack };
}

function idleStats(): Record<string, object> {
    return { "web-1": { Name: "web-1", CPUPerc: "0.00%", NetIO: "0B / 0B" } };
}

beforeEach(() => {
    vi.clearAllMocks();
    getDockerStatsMock.mockResolvedValue(idleStats());
});

describe("ops scheduler auto-sleep integration", () => {
    it("clears tracked idle windows on disabled scheduler ticks and does not sleep on the first tick after re-enable", async () => {
        const { runtime, stack } = makeRuntime();
        getOpsConfigMock.mockResolvedValue(makeConfig(true));
        const scheduler = new OpsScheduler(runtime);

        await scheduler.tick(at(0));
        expect(stack.stop).not.toHaveBeenCalled();
        expect(autoSleepStatesFor(runtime).has("app")).toBe(true);

        // Disabled tick goes through the real runOpsAutoSleep and clears tracked state.
        getOpsConfigMock.mockResolvedValue(makeConfig(false));
        await scheduler.tick(at(5 * MINUTE));
        expect(autoSleepStatesFor(runtime).size).toBe(0);
        expect(stack.stop).not.toHaveBeenCalled();

        // Re-enabled: the first sample establishes a fresh baseline instead of reusing
        // the old window, so the stack is not slept immediately.
        getOpsConfigMock.mockResolvedValue(makeConfig(true));
        await scheduler.tick(at(10 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        expect(autoSleepStatesFor(runtime).has("app")).toBe(true);

        await scheduler.tick(at(15 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).toHaveBeenCalledWith(
            runtime,
            expect.objectContaining({ kind: "auto-sleep", stackName: "app", status: "success" }),
        );
    });
});
