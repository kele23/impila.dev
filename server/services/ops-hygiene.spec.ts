import { promises as fsAsync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { runOpsHygiene } from "./ops-hygiene";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig, OpsHygieneConfig, OpsRun } from "./ops-types";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));
vi.mock("./ops-config", () => ({ getOpsConfig: vi.fn() }));
vi.mock("./ops-runs", () => ({ recordOpsRun: vi.fn() }));
vi.mock("./ops-alerts", () => ({ recordOpsAlert: vi.fn() }));

const runCommandMock = vi.mocked(runCommand);
const getOpsConfigMock = vi.mocked(getOpsConfig);
const recordOpsRunMock = vi.mocked(recordOpsRun);
const recordOpsAlertMock = vi.mocked(recordOpsAlert);

function makeConfig(hygiene: Partial<OpsHygieneConfig> = {}): OpsConfig {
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
            enabled: true,
            pruneDanglingImages: true,
            pruneBuildCache: true,
            pruneOrphanVolumes: true,
            minFreePercent: 10,
            intervalHours: 24,
            ...hygiene,
        },
        logRotation: { enabled: false, maxSize: "10m", maxFiles: 3 },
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

function makeRun(overrides: Partial<OpsRun> = {}): OpsRun {
    return {
        id: 1,
        kind: "prune",
        stackName: null,
        status: "success",
        detail: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        durationMs: 1000,
        ...overrides,
    };
}

interface DockerOptions {
    volumes?: string[];
    labels?: Record<string, string>;
    imageFailure?: boolean;
    volumeListFailure?: boolean;
    inspectFailure?: string[];
    rmFailure?: string[];
}

function installDocker(options: DockerOptions = {}) {
    const calls: Array<{ args: string[] }> = [];
    const volumes = options.volumes ?? [];
    const labels = options.labels ?? {};
    const inspectFailures = new Set(options.inspectFailure ?? []);
    const rmFailures = new Set(options.rmFailure ?? []);
    runCommandMock.mockImplementation(async (file, args) => {
        if (file !== "docker") {
            return commandResult({ code: 1, stderr: "unexpected executable" });
        }
        calls.push({ args: [...args] });
        if (args[0] === "image" && args[1] === "prune") {
            if (options.imageFailure) {
                return commandResult({ code: 1, stderr: "image prune boom" });
            }
            return commandResult({ stdout: "Total reclaimed space: 0B" });
        }
        if (args[0] === "builder" && args[1] === "prune") {
            return commandResult({ stdout: "Total: 0B" });
        }
        if (args[0] === "volume" && args[1] === "ls") {
            if (options.volumeListFailure) {
                return commandResult({ code: 1, stderr: "volume ls boom" });
            }
            return commandResult({ stdout: volumes.join("\n") });
        }
        if (args[0] === "volume" && args[1] === "inspect") {
            const name = args[args.length - 1];
            if (inspectFailures.has(name)) {
                return commandResult({ code: 1, stderr: "inspect boom" });
            }
            const label = labels[name];
            return commandResult({ stdout: label === undefined ? "" : label + "\n" });
        }
        if (args[0] === "volume" && args[1] === "rm") {
            const name = args[2];
            if (rmFailures.has(name)) {
                return commandResult({ code: 1, stderr: "rm boom" });
            }
            return commandResult({ stdout: name });
        }
        return commandResult({ code: 1, stderr: "unexpected docker args: " + args.join(" ") });
    });
    return { calls };
}

let dataDir = "";
let runtime: Runtime;
let getStackListMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
    dataDir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-hygiene-"));
    getStackListMock = vi.fn(async () => new Map<string, unknown>([["app", {}]]));
    runtime = { config: { dataDir }, stackService: { getStackList: getStackListMock } } as unknown as Runtime;
    runCommandMock.mockReset();
    getOpsConfigMock.mockReset();
    recordOpsRunMock.mockReset();
    recordOpsAlertMock.mockReset();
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
});

afterEach(async () => {
    await fsAsync.rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
});

const now = new Date("2026-01-01T00:00:00.000Z");

describe("runOpsHygiene", () => {
    it("manual runs all configured flags regardless of enabled and threshold", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: false, minFreePercent: 0 }));
        const recorded = makeRun();
        recordOpsRunMock.mockReturnValue(recorded);
        const docker = installDocker({
            volumes: ["keep_data", "orphan_data"],
            labels: { keep_data: "app", orphan_data: "removed-project" },
        });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run).toBe(recorded);
        expect(docker.calls.map((call) => call.args)).toEqual([
            ["image", "prune", "-f"],
            ["builder", "prune", "-f"],
            ["volume", "ls", "--filter", "label=com.docker.compose.project", "--format", "{{.Name}}"],
            ["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', "keep_data"],
            ["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', "orphan_data"],
            ["volume", "rm", "orphan_data"],
        ]);
        expect(docker.calls.some((call) => call.args[0] === "volume" && call.args[1] === "prune")).toBe(false);
        expect(recordOpsRunMock).toHaveBeenCalledTimes(1);
        const input = recordOpsRunMock.mock.calls[0][1];
        expect(input.kind).toBe("prune");
        expect(input.status).toBe("success");
        const detail = JSON.parse(input.detail ?? "{}") as {
            manual: boolean;
            trigger: string;
            commands: unknown[];
            volumes: { ok: boolean; volumes: Array<{ name: string; project: string | null; action: string }> };
        };
        expect(detail.manual).toBe(true);
        expect(detail.trigger).toBe("manual");
        expect(detail.commands).toHaveLength(2);
        expect(detail.volumes.ok).toBe(true);
        expect(detail.volumes.volumes).toEqual([
            { name: "keep_data", project: "app", action: "kept" },
            { name: "orphan_data", project: "removed-project", action: "removed" },
        ]);
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("matches stack project names case-insensitively and keeps matching volumes", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneDanglingImages: false, pruneBuildCache: false, pruneOrphanVolumes: true }));
        getStackListMock.mockResolvedValue(new Map<string, unknown>([["App", {}]]));
        const docker = installDocker({
            volumes: ["app_data"],
            labels: { app_data: "app" },
        });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run?.status).toBe("success");
        expect(docker.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm")).toBe(false);
        expect(recordOpsAlertMock).not.toHaveBeenCalled();
    });

    it("skips volume removal and marks the run failed when stack listing fails", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneDanglingImages: false, pruneBuildCache: false, pruneOrphanVolumes: true }));
        getStackListMock.mockRejectedValue(new Error("stack list boom"));
        const docker = installDocker({
            volumes: ["orphan_data"],
            labels: { orphan_data: "removed-project" },
        });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run?.status).toBe("failed");
        expect(docker.calls).toHaveLength(0);
        const input = recordOpsRunMock.mock.calls[0][1];
        expect(input.status).toBe("failed");
        const detail = JSON.parse(input.detail ?? "{}") as {
            volumes: { ok: boolean; error?: string; volumes: unknown[] };
        };
        expect(detail.volumes.ok).toBe(false);
        expect(detail.volumes.error).toContain("Failed to list stacks before volume removal");
        expect(detail.volumes.error).toContain("stack list boom");
        expect(detail.volumes.volumes).toEqual([]);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("prune-failed");
        expect(alert.message).toContain("Failed to list stacks");
    });

    it("leaves volumes untouched and marks the run failed when inspection fails", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneDanglingImages: false, pruneBuildCache: false, pruneOrphanVolumes: true }));
        const docker = installDocker({
            volumes: ["mystery_data"],
            labels: { mystery_data: "removed-project" },
            inspectFailure: ["mystery_data"],
        });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run?.status).toBe("failed");
        expect(docker.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm")).toBe(false);
        const input = recordOpsRunMock.mock.calls[0][1];
        const detail = JSON.parse(input.detail ?? "{}") as {
            volumes: { ok: boolean; volumes: Array<{ action: string; error?: string }> };
        };
        expect(detail.volumes.ok).toBe(false);
        expect(detail.volumes.volumes[0].action).toBe("skipped");
        expect(detail.volumes.volumes[0].error).toContain("inspect boom");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
    });

    it("skips a volume with a missing project label and reports failure", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneDanglingImages: false, pruneBuildCache: false, pruneOrphanVolumes: true }));
        const docker = installDocker({ volumes: ["mystery_data"], labels: {} });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run?.status).toBe("failed");
        expect(docker.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm")).toBe(false);
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
    });

    it("returns null when manual mode has no flags configured", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneDanglingImages: false, pruneBuildCache: false, pruneOrphanVolumes: false }));
        const run = await runOpsHygiene(runtime, now, { manual: true });
        expect(run).toBeNull();
        expect(runCommandMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });

    it("automatic mode skips when disabled", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: false, minFreePercent: 100 }));
        const run = await runOpsHygiene(runtime, now);
        expect(run).toBeNull();
        expect(runCommandMock).not.toHaveBeenCalled();
        expect(getStackListMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });

    it("automatic mode skips when free space is above the threshold", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ enabled: true, minFreePercent: 0 }));
        const run = await runOpsHygiene(runtime, now);
        expect(run).toBeNull();
        expect(runCommandMock).not.toHaveBeenCalled();
        expect(recordOpsRunMock).not.toHaveBeenCalled();
    });

    it("automatic mode runs configured flags when free space is at or below the threshold", async () => {
        getOpsConfigMock.mockResolvedValue(
            makeConfig({
                enabled: true,
                minFreePercent: 100,
                pruneBuildCache: false,
                pruneOrphanVolumes: false,
            }),
        );
        installDocker();
        const run = await runOpsHygiene(runtime, now);
        expect(run).not.toBeNull();
        expect(runCommandMock).toHaveBeenCalledTimes(1);
        expect(runCommandMock.mock.calls[0][1]).toEqual(["image", "prune", "-f"]);
        const input = recordOpsRunMock.mock.calls[0][1];
        expect(input.status).toBe("success");
        const detail = JSON.parse(input.detail ?? "{}") as Record<string, unknown>;
        expect(detail.trigger).toBe("auto");
        expect(typeof detail.freePercent).toBe("number");
    });

    it("records failure and raises prune-failed alert when a prune command fails", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneBuildCache: false, pruneOrphanVolumes: false }));
        installDocker({ imageFailure: true });

        const run = await runOpsHygiene(runtime, now, { manual: true });

        expect(run?.status).toBe("failed");
        const input = recordOpsRunMock.mock.calls[0][1];
        expect(input.status).toBe("failed");
        const detail = JSON.parse(input.detail ?? "{}") as { commands: Array<{ ok: boolean; error?: string }> };
        expect(detail.commands[0].ok).toBe(false);
        expect(detail.commands[0].error).toContain("image prune boom");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        const alert = recordOpsAlertMock.mock.calls[0][1];
        expect(alert.kind).toBe("prune-failed");
        expect(alert.dedupeKey).toBe("prune-failed:" + now.getTime());
        expect(alert.cooldownMinutes).toBe(0);
        expect(alert.subject).toContain("Docker hygiene prune failed");
        expect(alert.message).toContain("image prune boom");
    });

    it("treats a rejected command execution as a failed prune", async () => {
        getOpsConfigMock.mockResolvedValue(makeConfig({ pruneBuildCache: false, pruneOrphanVolumes: false }));
        runCommandMock.mockRejectedValue(new Error("spawn failed"));
        const run = await runOpsHygiene(runtime, now, { manual: true });
        expect(run?.status).toBe("failed");
        expect(recordOpsAlertMock).toHaveBeenCalledTimes(1);
        expect(recordOpsAlertMock.mock.calls[0][1].kind).toBe("prune-failed");
    });
});
