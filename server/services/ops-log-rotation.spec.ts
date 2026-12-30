import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATED_STACK, RUNNING } from "../../common/util-common";
import { LOG_ROTATION_OVERRIDE_FILENAME } from "../../common/log-rotation";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import { getOpsLogRotationStatus, runOpsLogRotation } from "./ops-log-rotation";
import { syncLogRotationOverrides } from "./ops-log-rotation-sync";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig, OpsLogRotationConfig, OpsRun } from "./ops-types";
import { acquireStackLocks } from "./stack-locks";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));
vi.mock("./ops-config", () => ({ getOpsConfig: vi.fn() }));
vi.mock("./ops-runs", () => ({ recordOpsRun: vi.fn() }));
vi.mock("./ops-alerts", () => ({ recordOpsAlert: vi.fn() }));

const runCommandMock = vi.mocked(runCommand);
const getOpsConfigMock = vi.mocked(getOpsConfig);
const recordOpsRunMock = vi.mocked(recordOpsRun);
const recordOpsAlertMock = vi.mocked(recordOpsAlert);

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeConfig(logRotation: Partial<OpsLogRotationConfig> = {}): OpsConfig {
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
            thresholds: { staleBackupHours: 24, storeMinFreeMb: 1024, diskUsedPercent: 90, nodeOffline: true, containers: true },
            cooldownMinutes: 30,
        },
        policies: {},
        hygiene: {
            enabled: false,
            pruneDanglingImages: true,
            pruneBuildCache: true,
            pruneOrphanVolumes: false,
            minFreePercent: 10,
            intervalHours: 24,
        },
        logRotation: { enabled: true, maxSize: "10m", maxFiles: 3, ...logRotation },
        updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 5, healCooldownMinutes: 30 },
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
}

function commandResult(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, timedOut: false, ...overrides };
}

function makeFakeRun(input: { kind: string; status: string; stackName?: string | null }): OpsRun {
    return {
        id: 1,
        kind: input.kind,
        stackName: input.stackName ?? null,
        status: input.status,
        detail: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        durationMs: 1000,
    };
}

interface ContainerState {
    id: string;
    service: string;
    driver: string;
    maxSize: string | null;
    maxFiles: string | null;
    running: boolean;
}

function inspectJson(container: ContainerState): unknown {
    const options: Record<string, string> = {};
    if (container.maxSize !== null) {
        options["max-size"] = container.maxSize;
    }
    if (container.maxFiles !== null) {
        options["max-file"] = container.maxFiles;
    }
    return {
        Name: "/" + container.service + "-1",
        State: { Running: container.running, Status: container.running ? "running" : "exited" },
        Config: { Labels: { "com.docker.compose.service": container.service } },
        HostConfig: { LogConfig: { Type: container.driver, Config: options } },
    };
}

interface FakeStackOptions {
    name: string;
    files?: Record<string, string>;
    running?: boolean;
    operation?: boolean;
    containers?: ContainerState[];
    deployError?: string;
    afterDeploy?: (containers: ContainerState[]) => ContainerState[];
    inspectError?: string;
}

interface FakeStack {
    name: string;
    dir: string;
    containers: ContainerState[];
    stack: Record<string, unknown>;
    deploy: ReturnType<typeof vi.fn>;
}

function makeStack(options: FakeStackOptions): FakeStack {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-log-rotation-ops-"));
    tempDirs.push(dir);
    const files = options.files ?? { "compose.yaml": "services:\n  web:\n    image: nginx\n" };
    for (const [rel, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, rel), content, "utf8");
    }
    const prefixId = (container: ContainerState): ContainerState => ({
        ...container,
        id: container.id.startsWith(options.name + ":") ? container.id : options.name + ":" + container.id,
    });
    const containers = (options.containers ?? []).map(prefixId);
    const deploy = vi.fn(async () => {
        if (options.deployError) {
            throw new Error(options.deployError);
        }
        if (options.afterDeploy) {
            const next = options.afterDeploy(containers).map(prefixId);
            containers.splice(0, containers.length, ...next);
        }
        return 0;
    });
    const stack = {
        path: dir,
        status: options.running === false ? CREATED_STACK : RUNNING,
        isManagedByDockge: true,
        managedKind: null,
        getOperation: vi.fn(() => (options.operation ? { command: "up" } : undefined)),
        getComposeOptions: vi.fn((command: string, ...extra: string[]) => ["compose", command, ...extra]),
        deploy,
        _name: options.name,
        _inspectError: options.inspectError,
    };
    return { name: options.name, dir, containers, stack, deploy };
}

function makeRuntime(fakes: FakeStack[]) {
    const map = new Map(fakes.map((fake) => [fake.name, fake.stack]));
    const dirs = new Map(fakes.map((fake) => [fake.dir, fake]));
    const runtime = {
        stackService: { getStackList: vi.fn(async () => map) },
    } as unknown as Runtime;

    runCommandMock.mockImplementation(async (file, args, callOptions) => {
        if (file !== "docker") {
            return commandResult({ code: 1, stderr: "unexpected executable" });
        }
        const cwd = callOptions?.cwd ?? "";
        const fake = dirs.get(cwd);
        if (args[0] === "compose" && args[1] === "ps") {
            if (!fake) {
                return commandResult({ stdout: "" });
            }
            if ((fake.stack as { _inspectError?: string })._inspectError) {
                return commandResult({ code: 1, stderr: (fake.stack as { _inspectError?: string })._inspectError });
            }
            return commandResult({ stdout: fake.containers.map((container) => container.id).join("\n") });
        }
        if (args[0] === "inspect") {
            const ids = args.slice(1);
            const all = fakes.flatMap((entry) => entry.containers);
            const selected = ids
                .map((id) => all.find((container) => container.id === id))
                .filter((container): container is ContainerState => container !== undefined);
            return commandResult({ stdout: JSON.stringify(selected.map(inspectJson)) });
        }
        return commandResult({ code: 1, stderr: "unexpected docker command: " + args.join(" ") });
    });
    return runtime;
}

function compliantContainers(service = "web"): ContainerState[] {
    return [{ id: service + "-c1", service, driver: "json-file", maxSize: "10m", maxFiles: "3", running: true }];
}

function staleContainers(service = "web"): ContainerState[] {
    return [{ id: service + "-c1", service, driver: "json-file", maxSize: "1m", maxFiles: "1", running: true }];
}

const NOW = new Date("2026-01-01T00:00:00.000Z");

beforeEach(() => {
    vi.clearAllMocks();
    getOpsConfigMock.mockResolvedValue(makeConfig());
    recordOpsRunMock.mockImplementation((_runtime, input) => makeFakeRun(input));
    recordOpsAlertMock.mockResolvedValue(null);
});

describe("runOpsLogRotation", () => {
    it("recreates only running non-compliant stacks and records a successful run", async () => {
        const fake = makeStack({
            name: "demo",
            containers: staleContainers(),
            afterDeploy: () => compliantContainers(),
        });
        const runtime = makeRuntime([fake]);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(fake.deploy).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
        expect(recordOpsRunMock).toHaveBeenCalledWith(
            runtime,
            expect.objectContaining({
                kind: "log-rotation",
                stackName: null,
                status: "success",
                startedAt: NOW.toISOString(),
            }),
        );
        const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
        expect(detail.stacks[0]).toMatchObject({ stackName: "demo", action: "recreated", recreated: true });
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
        expect(run?.kind).toBe("log-rotation");
    });

    it("does nothing for compliant or stopped stacks but prepares the override", async () => {
        const compliant = makeStack({ name: "done", containers: compliantContainers() });
        const stopped = makeStack({ name: "idle", running: false, containers: staleContainers() });
        const runtime = makeRuntime([compliant, stopped]);
        await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(compliant.deploy).not.toHaveBeenCalled();
        expect(stopped.deploy).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(compliant.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
        expect(fs.existsSync(path.join(stopped.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
        const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
        expect(detail.stacks).toEqual([
            expect.objectContaining({ stackName: "done", action: "compliant", recreated: false }),
            expect.objectContaining({ stackName: "idle", action: "prepared", recreated: false }),
        ]);
    });

    it("skips services with a non-rotatable driver and leaves them untouched", async () => {
        const fake = makeStack({
            name: "syslog",
            files: { "compose.yaml": "services:\n  web:\n    image: nginx\n    logging:\n      driver: syslog\n" },
            containers: [{ id: "c1", service: "web", driver: "syslog", maxSize: null, maxFiles: null, running: true }],
        });
        const runtime = makeRuntime([fake]);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(fake.deploy).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        expect(run?.status).toBe("success");
        const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
        expect(detail.stacks[0]).toMatchObject({ action: "unsupported" });
    });

    it("isolates failures: an invalid compose file fails and alerts while another stack is recreated", async () => {
        const broken = makeStack({ name: "broken", files: { "compose.yaml": "services: [\n" } });
        const working = makeStack({
            name: "working",
            containers: staleContainers(),
            afterDeploy: () => compliantContainers(),
        });
        const runtime = makeRuntime([broken, working]);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(run?.status).toBe("failed");
        expect(working.deploy).toHaveBeenCalledTimes(1);
        expect(recordOpsAlertMock).toHaveBeenCalledWith(
            runtime,
            expect.objectContaining({
                kind: "log-rotation-failed",
                dedupeKey: "log-rotation-failed:" + NOW.getTime(),
                cooldownMinutes: 0,
            }),
        );
        const payload = recordOpsAlertMock.mock.calls[0]?.[1].payload as { stacks: Array<{ stackName: string; error: string }> };
        expect(payload.stacks[0]?.stackName).toBe("broken");
        expect(payload.stacks[0]?.error).toMatch(/could not be parsed/i);
    });

    it("isolates recreate failures and verification failures", async () => {
        const deployFailed = makeStack({
            name: "deploy-failed",
            containers: staleContainers(),
            deployError: "compose up failed",
        });
        const stillStale = makeStack({
            name: "still-stale",
            containers: staleContainers(),
            afterDeploy: () => staleContainers(),
        });
        const runtime = makeRuntime([deployFailed, stillStale]);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(run?.status).toBe("failed");
        const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
        expect(detail.stacks[0].error).toMatch(/Recreate failed: compose up failed/);
        expect(detail.stacks[1].error).toMatch(/still not compliant/i);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
    });

    it("skips stacks with an active compose operation or held stack lock", async () => {
        const busy = makeStack({ name: "busy", operation: true, containers: staleContainers() });
        const locked = makeStack({ name: "locked", containers: staleContainers() });
        const runtime = makeRuntime([busy, locked]);
        const release = acquireStackLocks(["locked"]);
        try {
            const run = await runOpsLogRotation(runtime, NOW, { manual: true });
            expect(busy.deploy).not.toHaveBeenCalled();
            expect(locked.deploy).not.toHaveBeenCalled();
            expect(run?.status).toBe("success");
            const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
            expect(detail.stacks.map((stack: { action: string }) => stack.action)).toEqual(["skipped", "skipped"]);
        } finally {
            release();
        }
    });

    it("fails and alerts when container inspection fails", async () => {
        const fake = makeStack({ name: "demo", containers: staleContainers(), inspectError: "docker unavailable" });
        const runtime = makeRuntime([fake]);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(run?.status).toBe("failed");
        expect(fake.deploy).not.toHaveBeenCalled();
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
    });

    it("refuses manual apply while disabled and returns null for automatic runs", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: false }));
        const runtime = makeRuntime([]);
        await expect(runOpsLogRotation(runtime, NOW, { manual: true })).rejects.toThrow(/disabled/);
        await expect(runOpsLogRotation(runtime, NOW, { manual: false })).resolves.toBeNull();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });
});

describe("getOpsLogRotationStatus", () => {
    it("reports compliant, pending, unsupported and parse-error stacks and leaves files untouched", async () => {
        const compliant = makeStack({ name: "done", containers: compliantContainers() });
        const pending = makeStack({ name: "stale", containers: staleContainers() });
        const unsupported = makeStack({
            name: "syslog",
            files: { "compose.yaml": "services:\n  web:\n    image: nginx\n    logging:\n      driver: syslog\n" },
            containers: [{ id: "c1", service: "web", driver: "syslog", maxSize: null, maxFiles: null, running: true }],
        });
        const broken = makeStack({ name: "broken", files: { "compose.yaml": "services: [\n" } });
        const runtime = makeRuntime([compliant, pending, unsupported, broken]);
        const status = await getOpsLogRotationStatus(runtime, NOW);
        expect(status).toMatchObject({ enabled: true, maxSize: "10m", maxFiles: 3, checkedAt: NOW.toISOString() });
        expect(status.stacks.map((stack) => [stack.stackName, stack.status])).toEqual([
            ["broken", "error"],
            ["done", "compliant"],
            ["stale", "pending"],
            ["syslog", "unsupported"],
        ]);
        expect(status.stacks.find((stack) => stack.stackName === "stale")?.containers[0]).toMatchObject({
            service: "web",
            driver: "json-file",
            maxSize: "1m",
            compliant: false,
            supported: true,
        });
        expect(fs.existsSync(path.join(pending.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });

    it("reports managed stacks as skipped while disabled", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: false }));
        const fake = makeStack({ name: "demo", containers: compliantContainers() });
        const runtime = makeRuntime([fake]);
        await expect(getOpsLogRotationStatus(runtime, NOW)).resolves.toEqual({
            enabled: false,
            maxSize: "10m",
            maxFiles: 3,
            checkedAt: NOW.toISOString(),
            stacks: [
                {
                    stackName: "demo",
                    status: "skipped",
                    running: true,
                    services: 0,
                    overriddenServices: [],
                    unsupportedServices: [],
                    containers: [],
                    message: "Log rotation is disabled",
                },
            ],
        });
    });

    it("uses read-only compose options while inspecting status", async () => {
        const fake = makeStack({ name: "demo", containers: compliantContainers() });
        const mutating = vi.fn(() => {
            throw new Error("status must not mutate compose options");
        });
        const readOnly = vi.fn((command: string, ...extra: string[]) => ["compose", command, ...extra]);
        (fake.stack as Record<string, unknown>).getComposeOptions = mutating;
        (fake.stack as Record<string, unknown>).getComposeOptionsReadOnly = readOnly;
        const runtime = makeRuntime([fake]);
        const status = await getOpsLogRotationStatus(runtime, NOW);
        expect(status.stacks[0]?.status).toBe("compliant");
        expect(readOnly).toHaveBeenCalledWith("ps", "-a", "-q");
        expect(mutating).not.toHaveBeenCalled();
    });

    it("skips stacks that set COMPOSE_FILE in status, apply and override sync", async () => {
        const fake = makeStack({
            name: "custom",
            files: { "compose.yaml": "services:\n  web:\n    image: nginx\n", ".env": "COMPOSE_FILE=alt.yaml\n" },
            containers: staleContainers(),
        });
        fs.writeFileSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME), "stale\n", "utf8");
        const runtime = makeRuntime([fake]);
        const status = await getOpsLogRotationStatus(runtime, NOW);
        expect(status.stacks[0]).toMatchObject({ status: "unsupported" });
        expect(status.stacks[0]?.message).toMatch(/COMPOSE_FILE/);
        const run = await runOpsLogRotation(runtime, NOW, { manual: true });
        expect(run?.status).toBe("success");
        expect(fake.deploy).not.toHaveBeenCalled();
        const detail = JSON.parse(recordOpsRunMock.mock.calls[0]?.[1].detail ?? "{}");
        expect(detail.stacks[0]).toMatchObject({ action: "unsupported" });
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
        const sync = await syncLogRotationOverrides(runtime, { enabled: true, maxSize: "10m", maxFiles: 3 });
        expect(sync.stacks[0]).toMatchObject({ action: "skipped" });
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
    });
});

describe("syncLogRotationOverrides", () => {
    it("writes overrides when enabled, removes them when disabled and skips managed stacks", async () => {
        const fake = makeStack({ name: "demo" });
        const gateway = makeStack({ name: "gateway" });
        (gateway.stack as { managedKind: string | null }).managedKind = "gateway";
        fs.writeFileSync(path.join(gateway.dir, LOG_ROTATION_OVERRIDE_FILENAME), "stale", "utf8");
        const runtime = makeRuntime([fake, gateway]);

        const enabled = await syncLogRotationOverrides(runtime, { enabled: true, maxSize: "10m", maxFiles: 3 });
        expect(enabled.stacks).toContainEqual({ stackName: "demo", action: "written" });
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(true);
        expect(fs.existsSync(path.join(gateway.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);

        const disabled = await syncLogRotationOverrides(runtime, { enabled: false, maxSize: "10m", maxFiles: 3 });
        expect(disabled.stacks).toContainEqual({ stackName: "demo", action: "removed" });
        expect(fs.existsSync(path.join(fake.dir, LOG_ROTATION_OVERRIDE_FILENAME))).toBe(false);
    });

    it("reports per-stack parse errors without throwing", async () => {
        const broken = makeStack({ name: "broken", files: { "compose.yaml": "services: [\n" } });
        const runtime = makeRuntime([broken]);
        const result = await syncLogRotationOverrides(runtime, { enabled: true, maxSize: "10m", maxFiles: 3 });
        expect(result.stacks[0]).toMatchObject({ stackName: "broken", action: "error" });
    });
});
