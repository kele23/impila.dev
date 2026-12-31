import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNNING } from "../../common/util-common";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { runOpsPolicyTick } from "./ops-policies";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig, OpsRun, StackOpsPolicy } from "./ops-types";
import type { SnapshotSummary } from "./snapshot-types";
import { createStackSnapshot, deleteStackSnapshot, restoreSnapshotInPlace } from "./snapshots";
import { acquireStackLocks } from "./stack-locks";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));
vi.mock("./ops-config", () => ({ getOpsConfig: vi.fn() }));
vi.mock("./ops-runs", () => ({ recordOpsRun: vi.fn() }));
vi.mock("./ops-alerts", () => ({ recordOpsAlert: vi.fn() }));
vi.mock("./snapshots", () => ({ createStackSnapshot: vi.fn(), deleteStackSnapshot: vi.fn(), restoreSnapshotInPlace: vi.fn() }));

const runCommandMock = vi.mocked(runCommand);
const getOpsConfigMock = vi.mocked(getOpsConfig);
const recordOpsRunMock = vi.mocked(recordOpsRun);
const recordOpsAlertMock = vi.mocked(recordOpsAlert);
const createSnapshotMock = vi.mocked(createStackSnapshot);
const deleteSnapshotMock = vi.mocked(deleteStackSnapshot);
const restoreMock = vi.mocked(restoreSnapshotInPlace);

const SNAPSHOT_ID = "20260101-000000-abcd";
const NOW = new Date("2026-01-01T00:00:00.000Z");

interface FakeStack {
    name: string;
    path: string;
    isManagedByDockge: boolean;
    status: number;
    getOperation: ReturnType<typeof vi.fn>;
    getComposeOptions: ReturnType<typeof vi.fn>;
    deploy: ReturnType<typeof vi.fn>;
    getServiceStatusList: ReturnType<typeof vi.fn>;
}

function makeFakeStack(name: string, overrides: Partial<FakeStack> = {}): FakeStack {
    return {
        name,
        path: "/tmp/stacks/" + name,
        isManagedByDockge: true,
        status: RUNNING,
        getOperation: vi.fn(() => undefined),
        getComposeOptions: vi.fn((command: string, ...extra: string[]) => ["compose", command, ...extra]),
        deploy: vi.fn(async () => 0),
        getServiceStatusList: vi.fn(async () => new Map<string, unknown[]>([["web", [{ status: "running", name: "web-1" }]]])),
        ...overrides,
    };
}

function healthyMap(): Map<string, unknown[]> {
    return new Map<string, unknown[]>([["web", [{ status: "running", name: "web-1" }]]]);
}

function unhealthyMap(status = "unhealthy"): Map<string, unknown[]> {
    return new Map<string, unknown[]>([["web", [{ status, name: "web-1" }]]]);
}

function makeConfig(policy: Partial<StackOpsPolicy> = {}, overrides: Partial<OpsConfig> = {}): OpsConfig {
    const base: OpsConfig = {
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
            thresholds: { staleBackupHours: 24, storeMinFreeMb: 1024, diskUsedPercent: 90, nodeOffline: true, containers: true },
            cooldownMinutes: 30,
        },
        policies: {
            app: { mode: "notify", preBackup: false, rollback: false, heal: false, autoSleep: false, ...policy },
        },
        hygiene: {
            enabled: false,
            pruneDanglingImages: false,
            pruneBuildCache: false,
            pruneOrphanVolumes: false,
            minFreePercent: 10,
            intervalHours: 24,
        },
        logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
        updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 0, healCooldownMinutes: 30 },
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
        autoSleep: { enabled: false, idleMinutes: 60 },
    };
    return { ...base, ...overrides };
}

function commandResult(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, timedOut: false, ...overrides };
}

function makeRun(overrides: Partial<OpsRun> = {}): OpsRun {
    return {
        id: 1,
        kind: "update",
        stackName: "app",
        status: "updated",
        detail: null,
        startedAt: NOW.toISOString(),
        finishedAt: NOW.toISOString(),
        durationMs: 0,
        ...overrides,
    };
}

function makeSummary(stackName: string): SnapshotSummary {
    return {
        snapshotId: SNAPSHOT_ID,
        stackName,
        createdAt: NOW.toISOString(),
        sizeBytes: 0,
        nodeId: "node-a",
        impilaVersion: "1.2.3",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };
}

interface DockerOptions {
    refs?: string[];
    before?: Record<string, string>;
    after?: Record<string, string>;
    pullFailure?: boolean;
    imagesFailure?: boolean;
}

function installDocker(options: DockerOptions = {}) {
    const refs = options.refs ?? ["nginx:latest"];
    const before = options.before ?? { "nginx:latest": "sha256:old" };
    const after = options.after ?? { "nginx:latest": "sha256:new" };
    const calls: Array<{ args: string[]; cwd?: string; timeoutMs?: number }> = [];
    const current: Record<string, string> = { ...before };
    runCommandMock.mockImplementation(async (file, args, opts = {}) => {
        if (file !== "docker") {
            return commandResult({ code: 1, stderr: "unexpected executable" });
        }
        calls.push({ args: [...args], cwd: opts.cwd, timeoutMs: opts.timeoutMs });
        if (args[0] === "compose" && args.includes("--images")) {
            if (options.imagesFailure) {
                return commandResult({ code: 1, stderr: "images failed" });
            }
            return commandResult({ stdout: refs.join("\n") });
        }
        if (args[0] === "compose" && args.includes("pull")) {
            if (options.pullFailure) {
                return commandResult({ code: 1, stderr: "pull failed" });
            }
            for (const ref of refs) {
                if (after[ref] !== undefined) {
                    current[ref] = after[ref];
                }
            }
            return commandResult();
        }
        if (args[0] === "image" && args[1] === "inspect") {
            const ref = args[args.length - 1];
            const id = current[ref];
            if (!id) {
                return commandResult({ code: 1, stderr: "no such image" });
            }
            return commandResult({ stdout: id + "\n" });
        }
        if (args[0] === "tag") {
            current[args[2]] = args[1];
            return commandResult();
        }
        return commandResult({ code: 1, stderr: "unexpected docker args: " + args.join(" ") });
    });
    return { calls };
}

function makeHarness() {
    const stacks = new Map<string, FakeStack>();
    const latestHeal = { value: undefined as unknown };
    const runtime = {
        stackService: {
            getStack: vi.fn(async (name: string) => {
                const stack = stacks.get(name);
                if (!stack) {
                    throw new Error("Stack not found");
                }
                return stack;
            }),
        },
        opsRuns: {
            latestForStack: vi.fn(() => latestHeal.value),
        },
    } as unknown as Runtime;
    return { runtime, stacks, latestHeal };
}

beforeEach(() => {
    runCommandMock.mockReset();
    getOpsConfigMock.mockReset();
    recordOpsRunMock.mockReset();
    recordOpsAlertMock.mockReset();
    createSnapshotMock.mockReset();
    deleteSnapshotMock.mockReset();
    restoreMock.mockReset();
    getOpsConfigMock.mockResolvedValue(makeConfig());
    recordOpsRunMock.mockImplementation((_runtime, input) =>
        makeRun({
            kind: input.kind,
            stackName: input.stackName ?? null,
            status: input.status,
            detail: input.detail ?? null,
        }),
    );
    recordOpsAlertMock.mockResolvedValue(null);
    createSnapshotMock.mockImplementation(async (_runtime, _sink, _actor, input) => {
        const summary = makeSummary(String(input.stackName));
        input.onFinalized?.(summary);
        return summary;
    });
    deleteSnapshotMock.mockResolvedValue(undefined);
    restoreMock.mockResolvedValue({ stackName: "app" });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("runOpsPolicyTick update detection and notify", () => {
    it("records an available update and alerts with the configured cooldown", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        const config = makeConfig({ mode: "notify" });
        config.alerts.cooldownMinutes = 45;
        getOpsConfigMock.mockResolvedValue(config);
        const docker = installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).not.toHaveBeenCalled();
        expect(createSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.kind).toBe("update");
        expect(run.stackName).toBe("app");
        expect(run.status).toBe("available");
        expect(run.detail).toContain("nginx:latest");
        expect(run.detail).toContain("sha256:new");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-available");
        expect(alert.dedupeKey).toBe("update-available:app");
        expect(alert.cooldownMinutes).toBe(45);
        expect(alert.subject).toContain("app");
        expect(alert.payload).toMatchObject({ stackName: "app" });
        expect(docker.calls.some((call) => call.args.includes("pull"))).toBe(true);
        expect(docker.calls.find((call) => call.args.includes("pull"))?.cwd).toBe(stack.path);
        expect(
            docker.calls.some((call) => call.args[0] === "tag" && call.args[1] === "sha256:old" && call.args[2] === "nginx:latest"),
        ).toBe(true);
        const release = acquireStackLocks(["app"]);
        release();
    });

    it("notify mode retags previous images so the next tick reports the update again", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app"));
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "notify" }));
        const docker = installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);
        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).toHaveBeenCalledTimes(2);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("available");
        expect(recordOpsRunMock.mock.calls[1][1].status).toBe("available");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(2);
        expect(docker.calls.filter((call) => call.args[0] === "tag")).toHaveLength(2);
        expect(docker.calls.filter((call) => call.args.includes("pull"))).toHaveLength(2);
    });

    it("does nothing when image IDs are unchanged", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app"));
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("notify mode checks a stopped stack", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app", { status: 0 }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("available");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
    });

    it("skips stacks with mode off, missing, unmanaged or running operations", async () => {
        const harness = makeHarness();
        const unmanaged = makeFakeStack("unmanaged", { isManagedByDockge: false });
        const busy = makeFakeStack("busy", { getOperation: vi.fn(() => ({ command: "up", startedAt: 1 })) });
        const off = makeFakeStack("off");
        harness.stacks.set("unmanaged", unmanaged);
        harness.stacks.set("busy", busy);
        harness.stacks.set("off", off);
        getOpsConfigMock.mockResolvedValue(
            makeConfig(
                {},
                {
                    policies: {
                        unmanaged: { mode: "notify", preBackup: false, rollback: false, heal: false, autoSleep: false },
                        busy: { mode: "notify", preBackup: false, rollback: false, heal: false, autoSleep: false },
                        off: { mode: "off", preBackup: false, rollback: false, heal: true, autoSleep: false },
                        missing: { mode: "notify", preBackup: false, rollback: false, heal: false, autoSleep: false },
                    },
                },
            ),
        );
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(runCommandMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
        expect(unmanaged.deploy).not.toHaveBeenCalled();
        expect(busy.deploy).not.toHaveBeenCalled();
        expect(off.deploy).not.toHaveBeenCalled();
    });

    it("skips a stack whose lock is already held", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app"));
        installDocker();
        const release = acquireStackLocks(["app"]);
        try {
            await runOpsPolicyTick(harness.runtime, NOW);
            expect(runCommandMock).not.toHaveBeenCalled();
            expect(recordOpsRunMock).not.toHaveBeenCalled();
            expect(recordOpsAlertMock).not.toHaveBeenCalled();
        } finally {
            release();
        }
    });
});

describe("runOpsPolicyTick update flow", () => {
    it("applies an update with a pre-backup snapshot and records updated", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", preBackup: true }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(createSnapshotMock).toHaveBeenCalledTimes(1);
        const snapshotInput = createSnapshotMock.mock.calls[0][3];
        expect(snapshotInput).toMatchObject({ stackName: "app", target: "local", lock: false });
        expect(stack.deploy).toHaveBeenCalledTimes(1);
        expect(createSnapshotMock.mock.invocationCallOrder[0]).toBeLessThan(stack.deploy.mock.invocationCallOrder[0]);
        expect(stack.getServiceStatusList).toHaveBeenCalledTimes(1);
        expect(restoreMock).not.toHaveBeenCalled();
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock.mock.calls[0][1]).toEqual({
            stackName: "app",
            snapshotId: SNAPSHOT_ID,
            target: "local",
            lock: false,
        });
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.kind).toBe("update");
        expect(run.status).toBe("updated");
        expect(run.detail).toContain(SNAPSHOT_ID);
        expect(run.detail).toContain('"snapshotDeleted":true');
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("skips update mode on a stopped stack", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", { status: 0 });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update" }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(runCommandMock).not.toHaveBeenCalled();
        expect(createSnapshotMock).not.toHaveBeenCalled();
        expect(stack.deploy).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("aborts the update when the pre-update snapshot fails and restores previous image tags", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", preBackup: true }));
        createSnapshotMock.mockRejectedValueOnce(new Error("no space"));
        const docker = installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).not.toHaveBeenCalled();
        expect(stack.getServiceStatusList).not.toHaveBeenCalled();
        expect(restoreMock).not.toHaveBeenCalled();
        expect(
            docker.calls.some((call) => call.args[0] === "tag" && call.args[1] === "sha256:old" && call.args[2] === "nginx:latest"),
        ).toBe(true);
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.status).toBe("failed");
        expect(run.detail).toContain("pre-backup");
        expect(run.detail).toContain("no space");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-failed");
        expect(alert.dedupeKey).toBe("update-failed:app:" + NOW.getTime());
        expect(alert.cooldownMinutes).toBe(0);
    });

    it("deletes a finalized snapshot on pre-backup failure and detects the update again next tick", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", preBackup: true }));
        createSnapshotMock.mockImplementationOnce(async (_runtime, _sink, _actor, input) => {
            input.onFinalized?.(makeSummary(String(input.stackName)));
            throw new Error("restarting the stack failed");
        });
        const docker = installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);
        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(2);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("failed");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain("pre-backup");
        expect(recordOpsRunMock.mock.calls[1][1].status).toBe("updated");
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(2);
        expect(deleteSnapshotMock.mock.calls[0][1]).toEqual({
            stackName: "app",
            snapshotId: SNAPSHOT_ID,
            target: "local",
            lock: false,
        });
        expect(docker.calls.filter((call) => call.args[0] === "tag")).toHaveLength(1);
        expect(docker.calls.filter((call) => call.args.includes("pull"))).toHaveLength(2);
    });

    it("records an update-check failure and alerts when pulling images fails", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update" }));
        installDocker({ pullFailure: true });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).not.toHaveBeenCalled();
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.status).toBe("failed");
        expect(run.detail).toContain("update-check");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-check-failed");
        expect(alert.dedupeKey).toBe("update-check-failed:app");
        expect(alert.cooldownMinutes).toBe(30);
    });

    it("records a failed check and alerts in notify mode when detection fails", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app"));
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "notify" }));
        installDocker({ pullFailure: true });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("failed");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-check-failed");
        expect(alert.dedupeKey).toBe("update-check-failed:app");
        expect(alert.cooldownMinutes).toBe(30);
    });

    it("rolls back when deploy fails and rollback is enabled", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            deploy: vi.fn(async () => {
                throw new Error("deploy boom");
            }),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", rollback: true }));
        installDocker();

        const docker = installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(createSnapshotMock).toHaveBeenCalledTimes(1);
        expect(stack.getServiceStatusList).toHaveBeenCalledTimes(1);
        expect(restoreMock).toHaveBeenCalledTimes(1);
        expect(restoreMock.mock.calls[0][3]).toEqual({
            stackName: "app",
            snapshotId: SNAPSHOT_ID,
            start: true,
            lock: false,
        });
        const tagCall = docker.calls.find((call) => call.args[0] === "tag");
        expect(tagCall?.args).toEqual(["tag", "sha256:old", "nginx:latest"]);
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock.mock.calls[0][1]).toEqual({
            stackName: "app",
            snapshotId: SNAPSHOT_ID,
            target: "local",
            lock: false,
        });
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("rolled-back");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain('"snapshotDeleted":true');
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-rolled-back");
        expect(alert.dedupeKey).toBe("update-rolled-back:app:" + NOW.getTime());
        expect(alert.cooldownMinutes).toBe(0);
    });

    it("records rollback-failed and alerts when the rollback fails", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            deploy: vi.fn(async () => {
                throw new Error("deploy boom");
            }),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", rollback: true }));
        restoreMock.mockRejectedValueOnce(new Error("rollback boom"));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.status).toBe("rollback-failed");
        expect(run.detail).toContain("rollback boom");
        expect(run.detail).toContain(SNAPSHOT_ID);
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-failed");
        expect(alert.message).toContain("deploy boom");
        expect(alert.message).toContain("rollback boom");
        expect(alert.payload).toMatchObject({ status: "rollback-failed", snapshotId: SNAPSHOT_ID });
    });

    it("records failed without rollback when deploy fails and rollback is disabled", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            deploy: vi.fn(async () => {
                throw new Error("deploy boom");
            }),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", preBackup: true }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(createSnapshotMock).toHaveBeenCalledTimes(1);
        expect(restoreMock).not.toHaveBeenCalled();
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("failed");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain(SNAPSHOT_ID);
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("update-failed");
    });

    it("fails verification when no service status is reported", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn(async () => new Map<string, unknown[]>()),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update" }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).toHaveBeenCalledTimes(1);
        expect(restoreMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("failed");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain("No service status");
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("update-failed");
    });

    it("fails verification on an unhealthy container and rolls back", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn().mockResolvedValueOnce(unhealthyMap()).mockResolvedValueOnce(healthyMap()),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", rollback: true }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.getServiceStatusList).toHaveBeenCalledTimes(2);
        expect(restoreMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("rolled-back");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain("unhealthy");
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("update-rolled-back");
    });

    it("records rollback-failed when verification after the rollback fails", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn(async () => unhealthyMap()),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", rollback: true }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.getServiceStatusList).toHaveBeenCalledTimes(2);
        expect(restoreMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.status).toBe("rollback-failed");
        expect(run.detail).toContain("unhealthy");
        expect(run.detail).toContain(SNAPSHOT_ID);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("update-failed");
        expect(alert.payload).toMatchObject({ status: "rollback-failed", snapshotId: SNAPSHOT_ID });
    });

    it("records rollback-failed when restoring previous image tags fails during rollback", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            deploy: vi.fn(async () => {
                throw new Error("deploy boom");
            }),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update", rollback: true }));
        installDocker();
        const baseImpl = runCommandMock.getMockImplementation();
        runCommandMock.mockImplementation(async (file, args, opts) => {
            if (args[0] === "tag") {
                return commandResult({ code: 1, stderr: "tag failed" });
            }
            return baseImpl ? baseImpl(file, args, opts) : commandResult({ code: 1, stderr: "unexpected" });
        });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(restoreMock).not.toHaveBeenCalled();
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.status).toBe("rollback-failed");
        expect(run.detail).toContain("tag failed");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("update-failed");
    });

    it("fails verification when no container is running or healthy", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn(async () => unhealthyMap("exited")),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "update" }));
        installDocker();

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(restoreMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("failed");
        expect(recordOpsRunMock.mock.calls[0][1].detail).toContain("No running or healthy");
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("update-failed");
    });
});

describe("runOpsPolicyTick heal", () => {
    it("heals unhealthy containers on a running stack and records healed", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn().mockResolvedValueOnce(unhealthyMap()).mockResolvedValueOnce(healthyMap()),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "notify", heal: true }));
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.kind).toBe("heal");
        expect(run.stackName).toBe("app");
        expect(run.status).toBe("healed");
        expect(run.detail).toContain("unhealthy");
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("respects healCooldownMinutes using the latest heal run", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn(async () => unhealthyMap()),
        });
        harness.stacks.set("app", stack);
        harness.latestHeal.value = {
            id: 5,
            kind: "heal",
            stack_name: "app",
            status: "healed",
            detail: null,
            started_at: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
            finished_at: new Date(NOW.getTime() - 9 * 60_000).toISOString(),
            duration_ms: 60_000,
        };
        const config = makeConfig({ mode: "notify", heal: true });
        config.updates.healCooldownMinutes = 30;
        getOpsConfigMock.mockResolvedValue(config);
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(
            (harness.runtime as unknown as { opsRuns: { latestForStack: ReturnType<typeof vi.fn> } }).opsRuns.latestForStack,
        ).toHaveBeenCalledWith("app", "heal");
        expect(stack.deploy).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("heals again after the cooldown has expired", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            getServiceStatusList: vi.fn().mockResolvedValueOnce(unhealthyMap()).mockResolvedValueOnce(healthyMap()),
        });
        harness.stacks.set("app", stack);
        harness.latestHeal.value = {
            id: 5,
            kind: "heal",
            stack_name: "app",
            status: "healed",
            detail: null,
            started_at: new Date(NOW.getTime() - 60 * 60_000).toISOString(),
            finished_at: new Date(NOW.getTime() - 59 * 60_000).toISOString(),
            duration_ms: 60_000,
        };
        const config = makeConfig({ mode: "notify", heal: true });
        config.updates.healCooldownMinutes = 30;
        getOpsConfigMock.mockResolvedValue(config);
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        expect(recordOpsRunMock.mock.calls[0][1].status).toBe("healed");
    });

    it("records heal failure and alerts heal-failed", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app", {
            deploy: vi.fn(async () => {
                throw new Error("heal boom");
            }),
            getServiceStatusList: vi.fn(async () => unhealthyMap("exited")),
        });
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "notify", heal: true }));
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const run = recordOpsRunMock.mock.calls[0][1];
        expect(run.kind).toBe("heal");
        expect(run.status).toBe("failed");
        expect(run.detail).toContain("heal boom");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("heal-failed");
        expect(alert.dedupeKey).toBe("heal-failed:app:" + NOW.getTime());
        expect(alert.cooldownMinutes).toBe(0);
    });

    it("does not heal when the stack has no unhealthy containers", async () => {
        const harness = makeHarness();
        const stack = makeFakeStack("app");
        harness.stacks.set("app", stack);
        getOpsConfigMock.mockResolvedValue(makeConfig({ mode: "notify", heal: true }));
        installDocker({ before: { "nginx:latest": "sha256:same" }, after: { "nginx:latest": "sha256:same" } });

        await runOpsPolicyTick(harness.runtime, NOW);

        expect(stack.deploy).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("never throws out of the tick when a policy fails", async () => {
        const harness = makeHarness();
        harness.stacks.set("app", makeFakeStack("app"));
        getOpsConfigMock.mockRejectedValueOnce(new Error("config broken"));
        await expect(runOpsPolicyTick(harness.runtime, NOW)).resolves.toBeUndefined();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });
});
