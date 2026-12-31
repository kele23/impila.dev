import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { getDockerStats } from "./docker";
import { recordOpsAlert } from "./ops-alerts";
import { runOpsAutoSleep, resetAutoSleepState, parseDockerCpuPercent, parseDockerNetworkBytes } from "./ops-auto-sleep";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig } from "./ops-types";
import { acquireStackLocks } from "./stack-locks";
import { TerminalService } from "./terminals";

vi.mock("./ops-config", () => ({ getOpsConfig: vi.fn() }));
vi.mock("./ops-runs", () => ({ recordOpsRun: vi.fn() }));
vi.mock("./ops-alerts", () => ({ recordOpsAlert: vi.fn() }));
vi.mock("./docker", () => ({ getDockerStats: vi.fn() }));

const getOpsConfigMock = vi.mocked(getOpsConfig);
const recordOpsRunMock = vi.mocked(recordOpsRun);
const recordOpsAlertMock = vi.mocked(recordOpsAlert);
const getDockerStatsMock = vi.mocked(getDockerStats);

const T0 = new Date("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function at(ms: number): Date {
    return new Date(T0.getTime() + ms);
}

interface FakeTraffic {
    routed: boolean;
    routes: string[];
    activeRequests: number;
    activeStreams: number;
    requests: number | null;
    available: boolean;
    reason: string | null;
}

function traffic(overrides: Partial<FakeTraffic> = {}): FakeTraffic {
    return {
        routed: false,
        routes: [],
        activeRequests: 0,
        activeStreams: 0,
        requests: 0,
        available: true,
        reason: null,
        ...overrides,
    };
}

function makeConfig(options: { enabled?: boolean; idleMinutes?: number; autoSleep?: boolean; cooldownMinutes?: number } = {}): OpsConfig {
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
            cooldownMinutes: options.cooldownMinutes ?? 30,
        },
        policies: {
            app: { mode: "off", preBackup: true, rollback: true, heal: false, autoSleep: options.autoSleep ?? true },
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
        autoSleep: { enabled: options.enabled ?? true, idleMinutes: options.idleMinutes ?? 5 },
    };
}

function servicesFor(running: boolean): Map<string, unknown[]> {
    return new Map([["web", [{ status: running ? "running" : "exited", name: "web-1" }]]]);
}

interface FakeStack {
    name: string;
    path: string;
    isManagedByDockge: boolean;
    managedKind: string | null;
    getOperation: ReturnType<typeof vi.fn>;
    getServiceStatusList: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
}

function makeStack(name = "app") {
    const state = { running: true };
    const stack: FakeStack = {
        name,
        path: "/tmp/stacks/" + name,
        isManagedByDockge: true,
        managedKind: null,
        getOperation: vi.fn(() => undefined),
        getServiceStatusList: vi.fn(async () => servicesFor(state.running)),
        stop: vi.fn(async () => {
            state.running = false;
            return 0;
        }),
    };
    return { stack, state };
}

function makeRuntime(stack: FakeStack) {
    const terminalService = { hasActiveTerminalForPath: vi.fn(() => false) };
    const gateway = { getStackTraffic: vi.fn(async () => traffic()) };
    const stackService = {
        getStack: vi.fn(async (name: string) => {
            if (name !== stack.name) {
                throw new Error("Stack not found");
            }
            return stack;
        }),
    };
    const runtime = { stackService, terminalService, gateway } as unknown as Runtime;
    return { runtime, terminalService, gateway, stackService };
}

function statsFor(entries: Record<string, { cpu?: string; net?: string }> = { "web-1": {} }): Record<string, object> {
    const result: Record<string, object> = {};
    for (const [name, entry] of Object.entries(entries)) {
        result[name] = { Name: name, CPUPerc: entry.cpu ?? "0.00%", NetIO: entry.net ?? "0B / 0B" };
    }
    return result;
}

function runs(): Array<{ kind: string; stackName: string | null; status: string; detail: string | null }> {
    return recordOpsRunMock.mock.calls.map(
        (call) => call[1] as { kind: string; stackName: string | null; status: string; detail: string | null },
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    getOpsConfigMock.mockResolvedValue(makeConfig());
    getDockerStatsMock.mockResolvedValue(statsFor());
    recordOpsAlertMock.mockResolvedValue(null);
});

describe("docker stats parsing", () => {
    it("parses CPU percentages and fails closed on unexpected values", () => {
        expect(parseDockerCpuPercent("0.00%")).toBe(0);
        expect(parseDockerCpuPercent(" 12.5% ")).toBe(12.5);
        expect(parseDockerCpuPercent("N/A")).toBeNull();
        expect(parseDockerCpuPercent(12)).toBeNull();
        expect(parseDockerCpuPercent(undefined)).toBeNull();
    });

    it("parses network I/O pairs and fails closed on malformed values", () => {
        expect(parseDockerNetworkBytes("0B / 0B")).toBe(0);
        expect(parseDockerNetworkBytes("1.5kB / 2kB")).toBe(3500);
        expect(parseDockerNetworkBytes("1MiB / 0B")).toBe(1024 * 1024);
        expect(parseDockerNetworkBytes("1MB")).toBeNull();
        expect(parseDockerNetworkBytes("N/A")).toBeNull();
        expect(parseDockerNetworkBytes("1XB / 0B")).toBeNull();
        expect(parseDockerNetworkBytes(42)).toBeNull();
    });
});

describe("terminal activity detection", () => {
    it("matches an active terminal to its stack directory", () => {
        const service = new TerminalService("/tmp/stacks", false);
        service.register({ workingDirectory: "/tmp/stacks/app" } as never);
        expect(service.hasActiveTerminalForPath("/tmp/stacks/app/")).toBe(true);
        expect(service.hasActiveTerminalForPath("/tmp/stacks/other")).toBe(false);
    });
});

describe("ops auto-sleep", () => {
    it("stops an opted-in stack once after the continuous idle window and audits the run", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(runs()).toHaveLength(1);
        expect(runs()[0]).toMatchObject({ kind: "auto-sleep", stackName: "app", status: "success" });
        expect(JSON.parse(runs()[0].detail ?? "{}")).toMatchObject({ idleMinutes: 5, containers: 1, sampleIntervalSeconds: 300 });
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(runs()).toHaveLength(1);
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("waits for the full idle window before sleeping", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 10 }));
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(9 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("resets the idle timer when a container uses CPU", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 10 }));
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { cpu: "12.5%" } }));
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { cpu: "0.00%" } }));
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("resets the idle timer when network I/O grows past the threshold", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 10 }));
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { net: "1kB / 0B" } }));
        await runOpsAutoSleep(runtime, at(0));
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { net: "2MB / 0B" } }));
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { net: "2MB / 0B" } }));
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("resets the idle timer on active gateway requests or streams", async () => {
        const { stack } = makeStack();
        const { runtime, gateway } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 10 }));
        let current = traffic({ routed: true, routes: ["r1"] });
        gateway.getStackTraffic.mockImplementation(async () => current);
        await runOpsAutoSleep(runtime, at(0));
        current = traffic({ routed: true, routes: ["r1"], activeRequests: 1 });
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        current = traffic({ routed: true, routes: ["r1"], activeStreams: 2 });
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        current = traffic({ routed: true, routes: ["r1"] });
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(20 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("resets the idle timer when gateway request counters grow", async () => {
        const { stack } = makeStack();
        const { runtime, gateway } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 10 }));
        let current = traffic({ routed: true, routes: ["r1"], requests: 5 });
        gateway.getStackTraffic.mockImplementation(async () => current);
        await runOpsAutoSleep(runtime, at(0));
        current = traffic({ routed: true, routes: ["r1"], requests: 6 });
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        current = traffic({ routed: true, routes: ["r1"], requests: 6 });
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("fails closed when gateway traffic signals are unavailable or throw", async () => {
        const { stack } = makeStack();
        const { runtime, gateway } = makeRuntime(stack);
        gateway.getStackTraffic.mockResolvedValue(
            traffic({ routed: true, routes: ["r1"], available: false, requests: null, reason: "status missing" }),
        );
        for (let minute = 0; minute <= 30; minute += 5) {
            await runOpsAutoSleep(runtime, at(minute * MINUTE));
        }
        expect(stack.stop).not.toHaveBeenCalled();
        gateway.getStackTraffic.mockRejectedValue(new Error("gateway unreachable"));
        for (let minute = 35; minute <= 60; minute += 5) {
            await runOpsAutoSleep(runtime, at(minute * MINUTE));
        }
        expect(stack.stop).not.toHaveBeenCalled();
    });

    it("fails closed when container stats are missing or malformed", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        getDockerStatsMock.mockResolvedValue({});
        for (let minute = 0; minute <= 20; minute += 5) {
            await runOpsAutoSleep(runtime, at(minute * MINUTE));
        }
        expect(stack.stop).not.toHaveBeenCalled();
        getDockerStatsMock.mockResolvedValue(statsFor({ "web-1": { cpu: "N/A", net: "0B / 0B" } }));
        for (let minute = 25; minute <= 40; minute += 5) {
            await runOpsAutoSleep(runtime, at(minute * MINUTE));
        }
        expect(stack.stop).not.toHaveBeenCalled();
    });

    it("restarts the idle window after a missed sample", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(20 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(25 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("restarts the idle window after idle state is cleared (process restart)", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));
        resetAutoSleepState(runtime);
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("does nothing while the global gate is disabled and starts fresh when re-enabled", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: false }));
        for (let minute = 0; minute <= 20; minute += 5) {
            await runOpsAutoSleep(runtime, at(minute * MINUTE));
        }
        expect(stack.stop).not.toHaveBeenCalled();
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: true }));
        await runOpsAutoSleep(runtime, at(25 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        await runOpsAutoSleep(runtime, at(30 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("skips stacks that did not opt in, are stopped, missing or managed", async () => {
        const { stack, state } = makeStack();
        const { runtime, stackService } = makeRuntime(stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ autoSleep: false }));
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();

        getOpsConfigMock.mockResolvedValue(makeConfig());
        state.running = false;
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();

        state.running = true;
        stack.managedKind = "gateway";
        await runOpsAutoSleep(runtime, at(20 * MINUTE));
        await runOpsAutoSleep(runtime, at(25 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        stack.managedKind = null;
        stackService.getStack.mockRejectedValueOnce(new Error("missing"));
        await runOpsAutoSleep(runtime, at(30 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
    });

    it("skips stacks with an active compose operation, terminal or stack lock and resets the timer", async () => {
        const { stack } = makeStack();
        const { runtime, terminalService } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));

        stack.getOperation.mockReturnValue({ command: "up -d" });
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        stack.getOperation.mockReturnValue(undefined);

        terminalService.hasActiveTerminalForPath.mockReturnValue(true);
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        terminalService.hasActiveTerminalForPath.mockReturnValue(false);

        const releaseMove = acquireStackLocks(["app"]);
        await runOpsAutoSleep(runtime, at(15 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        releaseMove();

        const releasePlacement = acquireStackLocks(["placement:app"]);
        await runOpsAutoSleep(runtime, at(20 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        releasePlacement();

        // The last skipped sample re-armed the full window; a later idle sample sleeps.
        await runOpsAutoSleep(runtime, at(25 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
    });

    it("re-checks for an operation inside the lock before stopping", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));
        stack.getOperation.mockReturnValueOnce(undefined).mockReturnValueOnce({ command: "up -d" });
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });

    it("re-checks for an operation immediately before stopping", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        await runOpsAutoSleep(runtime, at(0));
        stack.getServiceStatusList
            .mockImplementationOnce(async () => servicesFor(true))
            .mockImplementationOnce(async () => {
                stack.getOperation.mockReturnValue({ command: "up -d" });
                return servicesFor(true);
            });
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("treats a compose terminal collision during stop as a skip without a failed run or alert", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        stack.stop.mockRejectedValue(new Error("Another operation is already running, please try again later."));
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
        // The skip re-arms the window: no immediate retry, then a later idle sample retries.
        await runOpsAutoSleep(runtime, at(6 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(2);
    });

    it("records a failed run, raises a deduplicated alert and re-arms the idle window", async () => {
        const { stack } = makeStack();
        const { runtime } = makeRuntime(stack);
        stack.stop.mockRejectedValue(new Error("docker down"));
        getOpsConfigMock.mockResolvedValue(makeConfig({ idleMinutes: 5, cooldownMinutes: 45 }));
        await runOpsAutoSleep(runtime, at(0));
        await runOpsAutoSleep(runtime, at(5 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(runs()).toHaveLength(1);
        expect(runs()[0]).toMatchObject({ kind: "auto-sleep", stackName: "app", status: "failed" });
        expect(runs()[0].detail).toContain("docker down");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1] as {
            kind: string;
            dedupeKey: string;
            cooldownMinutes: number;
            payload: Record<string, unknown>;
        };
        expect(alert).toMatchObject({
            kind: "auto-sleep-failed",
            dedupeKey: "auto-sleep-failed:app",
            cooldownMinutes: 45,
            payload: { stackName: "app", idleMinutes: 5 },
        });

        // Next tick is too soon: no new stop, run or alert.
        await runOpsAutoSleep(runtime, at(6 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);

        // After another full idle window the attempt is retried with the same dedupe key.
        await runOpsAutoSleep(runtime, at(10 * MINUTE));
        expect(stack.stop).toHaveBeenCalledTimes(2);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(2);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(2);
        const retryAlert = recordOpsAlertMock.mock.calls[1][1] as { dedupeKey: string };
        expect(retryAlert.dedupeKey).toBe("auto-sleep-failed:app");
    });
});
