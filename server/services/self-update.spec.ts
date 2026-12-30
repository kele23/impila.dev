import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Runtime } from "../runtime";
import type { CommandResult } from "./commands";
import type { SelfUpdatePreBackup } from "./ops-types";
import { SELF_UPDATE_PRE_BACKUP_FILE, type SelfUpdatePreBackupRunner } from "./self-update-backup";
import { SELF_UPDATE_PROCESSED_FILE, SELF_UPDATE_RESULT_FILE, SelfUpdateService } from "./self-update";

const alertMocks = vi.hoisted(() => ({ recordOpsAlert: vi.fn() }));
const runMocks = vi.hoisted(() => ({
    recordOpsRun: vi.fn(),
    updateOpsRun: vi.fn(),
    listOpsRuns: vi.fn(),
}));
const configMocks = vi.hoisted(() => ({ getOpsConfig: vi.fn() }));

vi.mock("./ops-alerts", () => alertMocks);
vi.mock("./ops-runs", () => runMocks);
vi.mock("./ops-config", () => configMocks);

const CONTAINER_ID = "c".repeat(64);
const OLD_IMAGE_ID = "sha256:" + "1".repeat(64);
const NEW_IMAGE_ID = "sha256:" + "2".repeat(64);
const IMAGE_REF = "ghcr.io/kele23/impila.dev:latest";

const tempDirs: string[] = [];

beforeEach(() => {
    vi.clearAllMocks();
    configMocks.getOpsConfig.mockResolvedValue({ selfUpdate: { preBackup: true } });
    alertMocks.recordOpsAlert.mockResolvedValue(null);
    runMocks.recordOpsRun.mockReturnValue({});
    runMocks.updateOpsRun.mockReturnValue(null);
    runMocks.listOpsRuns.mockReturnValue([]);
});

afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

async function makeDataDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "impila-self-update-"));
    tempDirs.push(dir);
    return dir;
}

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, timedOut: false, ...overrides };
}

function containerInspect(
    overrides: { autoRemove?: boolean; mounts?: unknown[]; image?: string; dataDir?: string } = {},
): Record<string, unknown> {
    return {
        Id: CONTAINER_ID,
        Name: "/impila",
        Image: OLD_IMAGE_ID,
        Config: { Image: overrides.image ?? IMAGE_REF },
        HostConfig: { AutoRemove: overrides.autoRemove ?? false },
        Mounts: overrides.mounts ?? [
            { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" },
            { Type: "bind", Source: "/home/user/dockge/data", Destination: overrides.dataDir ?? "/app/data" },
        ],
    };
}

function imageInspect(
    id: string,
    version?: string,
    repoDigests: string[] = [IMAGE_REF.split(":")[0] + "@sha256:" + "f".repeat(64)],
): string {
    return JSON.stringify([
        {
            Id: id,
            RepoDigests: repoDigests,
            Config: version ? { Labels: { "org.opencontainers.image.version": version } } : { Labels: {} },
        },
    ]);
}

interface RunnerState {
    container?: Record<string, unknown> | null;
    dataDir?: string;
    remoteImageId?: string;
    remoteVersion?: string;
    pullFails?: boolean;
    helperLaunchFails?: boolean;
    calls: Array<{ args: string[] }>;
}

function makeRunner(state: RunnerState) {
    return async (_file: string, args: string[]): Promise<CommandResult> => {
        state.calls.push({ args });
        if (args[0] === "inspect") {
            if (state.container === null) {
                return result({ code: 1, stderr: "Error: No such object" });
            }
            return result({ stdout: JSON.stringify([state.container ?? containerInspect({ dataDir: state.dataDir })]) });
        }
        if (args[0] === "pull") {
            if (state.pullFails) {
                return result({ code: 1, stderr: "pull access denied" });
            }
            return result({ stdout: "pulled" });
        }
        if (args[0] === "image" && args[1] === "inspect") {
            const ref = args[2];
            if (ref === OLD_IMAGE_ID) {
                return result({ stdout: imageInspect(OLD_IMAGE_ID, "1.5.0") });
            }
            return result({ stdout: imageInspect(state.remoteImageId ?? NEW_IMAGE_ID, state.remoteVersion ?? "1.6.0") });
        }
        if (args[0] === "run") {
            if (state.helperLaunchFails) {
                return result({ code: 125, stderr: "docker: Error response from daemon" });
            }
            return result({ stdout: "abc123" });
        }
        return result({ code: 1, stderr: "unexpected docker call: " + args.join(" ") });
    };
}

function makeRuntime(dataDir: string, sessions?: Map<string, unknown>): Runtime {
    return {
        config: { dataDir },
        packageVersion: "1.5.0",
        sessions: sessions ?? new Map(),
    } as unknown as Runtime;
}

function skippedPreBackup(at: string, reason = "No local stacks to snapshot"): SelfUpdatePreBackup {
    return {
        status: "skipped",
        at,
        snapshots: [],
        skippedReason: reason,
        error: null,
        retentionDeleted: 0,
        retentionError: null,
    };
}

function makeService(
    dataDir: string,
    state: RunnerState,
    options: {
        sessions?: Map<string, unknown>;
        hostname?: () => string;
        mountInfo?: string;
        preUpdateSnapshots?: SelfUpdatePreBackupRunner;
    } = {},
) {
    const now = new Date("2026-02-03T04:05:06.000Z");
    state.dataDir = dataDir;
    const preUpdateSnapshots: SelfUpdatePreBackupRunner =
        options.preUpdateSnapshots ?? (async (_runtime, preOptions) => skippedPreBackup((preOptions?.now?.() ?? now).toISOString()));
    return new SelfUpdateService(makeRuntime(dataDir, options.sessions), {
        runner: makeRunner(state),
        hostname: options.hostname ?? (() => "hostname-not-an-id"),
        readMountInfo: async () => options.mountInfo ?? "",
        now: () => now,
        preUpdateSnapshots,
    });
}

describe("SelfUpdateService", () => {
    it("resolves the own container and reports supported status", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.getStatus();
        expect(status.supported).toBe(true);
        expect(status.reason).toBeNull();
        expect(status.containerId).toBe(CONTAINER_ID);
        expect(status.containerName).toBe("impila");
        expect(status.image).toBe(IMAGE_REF);
        expect(status.currentImageId).toBe(OLD_IMAGE_ID);
        expect(status.currentVersion).toBe("1.5.0");
        expect(status.updateAvailable).toBe(false);
    });

    it("detects an available update by comparing image IDs", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const sessions = new Map<string, { userID: string | null; emitAgent: ReturnType<typeof vi.fn> }>();
        const session = { userID: "user-1", emitAgent: vi.fn() };
        sessions.set("s1", session);
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12), sessions });
        const status = await service.check();
        expect(status.updateAvailable).toBe(true);
        expect(status.latestImageId).toBe(NEW_IMAGE_ID);
        expect(status.latestVersion).toBe("1.6.0");
        expect(status.currentImageId).toBe(OLD_IMAGE_ID);
        expect(status.currentVersion).toBe("1.5.0");
        expect(status.checking).toBe(false);
        expect(status.lastCheckedAt).toBe("2026-02-03T04:05:06.000Z");
        expect(status.error).toBeNull();
        expect(state.calls.some((call) => call.args[0] === "pull" && call.args[1] === IMAGE_REF)).toBe(true);
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
        expect(session.emitAgent).toHaveBeenCalledWith(
            "selfUpdate",
            expect.objectContaining({ ok: true, status: expect.objectContaining({ updateAvailable: true }) }),
        );
    });

    it("reports no update when the remote image ID matches", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], remoteImageId: OLD_IMAGE_ID, remoteVersion: "1.5.0" };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.check();
        expect(status.updateAvailable).toBe(false);
        expect(status.latestImageId).toBe(OLD_IMAGE_ID);
    });

    it("refuses to apply before a check found an update", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.apply();
        expect(status.applying).toBe(false);
        expect(status.error).toBe("No update is available; run a check first");
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
    });

    it("launches the detached helper with the socket, data mount and target image", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        const status = await service.apply();
        expect(status.applying).toBe(true);
        const runCall = state.calls.find((call) => call.args[0] === "run");
        expect(runCall).toBeDefined();
        const args = runCall?.args ?? [];
        expect(args).toContain("--detach");
        expect(args).toContain("--rm");
        expect(args).toContain("--network");
        expect(args).toContain("none");
        expect(args).toContain("--read-only");
        expect(args).toContain("--entrypoint");
        expect(args).toContain("node");
        const socketIndex = args.indexOf("/var/run/docker.sock:/var/run/docker.sock");
        expect(socketIndex).toBeGreaterThan(0);
        expect(args).toContain("/home/user/dockge/data:/helper-data");
        expect(args).toContain(OLD_IMAGE_ID);
        expect(args).toContain("/app/scripts/self-update-helper.mjs");
        expect(args.slice(args.indexOf("--container"))).toEqual([
            "--container",
            CONTAINER_ID,
            "--image",
            IMAGE_REF,
            "--image-id",
            NEW_IMAGE_ID,
            "--delay-seconds",
            "2",
            "--data-dir",
            "/helper-data",
            "--from-version",
            "1.5.0",
            "--to-version",
            "1.6.0",
        ]);
    });

    it("resets applying and reports an error when the helper cannot start", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], helperLaunchFails: true };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        const status = await service.apply();
        expect(status.applying).toBe(false);
        expect(status.error).toContain("docker run failed");
        expect(status.error).toContain("Error response from daemon");
    });

    it("auto-applies after a successful check when requested", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.check({ autoApply: true });
        expect(status.applying).toBe(true);
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(true);
    });

    it("reports unsupported when no container can be inspected", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], container: null };
        const service = makeService(dataDir, state, { hostname: () => "not-a-container" });
        const status = await service.getStatus();
        expect(status.supported).toBe(false);
        expect(status.reason).toContain("not running in a Docker container");
        const failed = await service.check();
        expect(failed.supported).toBe(false);
        expect(state.calls.some((call) => call.args[0] === "pull")).toBe(false);
    });

    it("reports unsupported for auto-remove containers", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], container: containerInspect({ autoRemove: true }) };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.getStatus();
        expect(status.supported).toBe(false);
        expect(status.reason).toContain("auto-remove");
    });

    it("reports unsupported when the Docker socket is not a bind mount", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = {
            calls: [],
            container: containerInspect({ mounts: [{ Type: "bind", Source: "/data", Destination: "/app/data" }] }),
        };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.getStatus();
        expect(status.supported).toBe(false);
        expect(status.reason).toContain("Docker socket");
    });

    it("reports unsupported for local images without a registry digest", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const runner = makeRunner(state);
        const service = new SelfUpdateService(makeRuntime(dataDir), {
            runner: async (file, args, options) => {
                if (args[0] === "image" && args[1] === "inspect" && args[2] === OLD_IMAGE_ID) {
                    state.calls.push({ args });
                    return result({ stdout: imageInspect(OLD_IMAGE_ID, "1.5.0", []) });
                }
                return runner(file, args);
            },
            hostname: () => CONTAINER_ID.slice(0, 12),
            readMountInfo: async () => "",
        });
        const status = await service.getStatus();
        expect(status.supported).toBe(false);
        expect(status.reason).toContain("local build");
    });

    it("captures pull failures without leaving the service stuck in checking", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], pullFails: true };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.check();
        expect(status.checking).toBe(false);
        expect(status.updateAvailable).toBe(false);
        expect(status.error).toContain("docker pull failed");
        expect(status.error).toContain("pull access denied");
        const retry = await service.check();
        expect(retry.checking).toBe(false);
    });

    it("reads the result file written by the helper after a restart", async () => {
        const dataDir = await makeDataDir();
        await writeFile(
            path.join(dataDir, SELF_UPDATE_RESULT_FILE),
            JSON.stringify({
                status: "success",
                at: "2026-02-03T04:05:06.000Z",
                fromImageId: OLD_IMAGE_ID,
                toImageId: NEW_IMAGE_ID,
                fromVersion: "1.5.0",
                toVersion: "1.6.0",
                message: "Recreated impila",
            }),
        );
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.getStatus();
        expect(status.lastResult).toEqual({
            status: "success",
            at: "2026-02-03T04:05:06.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "Recreated impila",
        });
    });

    it("clears the applying flag when the helper records a failure while the old app still runs", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        expect((await service.apply()).applying).toBe(true);

        await writeFile(
            path.join(dataDir, SELF_UPDATE_RESULT_FILE),
            JSON.stringify({
                status: "failed",
                at: "2026-02-03T04:06:00.000Z",
                fromImageId: OLD_IMAGE_ID,
                toImageId: NEW_IMAGE_ID,
                fromVersion: "1.5.0",
                toVersion: "1.6.0",
                message: "Unable to inspect the Impila container (HTTP 404); the previous container was restored",
            }),
        );
        const status = await service.getStatus();
        expect(status.applying).toBe(false);
        expect(status.updateAvailable).toBe(true);
        expect(status.lastResult?.status).toBe("failed");
        expect(status.lastResult?.message).toContain("HTTP 404");
    });

    it("uses a named data volume for the helper mount", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = {
            calls: [],
            container: containerInspect({
                mounts: [
                    { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" },
                    { Type: "volume", Name: "impila_data", Destination: dataDir },
                ],
            }),
        };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        await service.apply();
        const runCall = state.calls.find((call) => call.args[0] === "run");
        expect(runCall?.args).toContain("impila_data:/helper-data");
    });

    it("snapshots local stacks before launching the helper and exposes the backup in status", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const preBackup: SelfUpdatePreBackup = {
            status: "success",
            at: "2026-02-03T04:05:06.000Z",
            snapshots: [{ stackName: "app", snapshotId: "20260101-000000-aaaa", sizeBytes: 512 }],
            skippedReason: null,
            error: null,
            retentionDeleted: 1,
            retentionError: null,
        };
        const preUpdateSnapshots = vi.fn<SelfUpdatePreBackupRunner>(async (_runtime, options) => {
            expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
            expect(options?.now?.()).toEqual(new Date("2026-02-03T04:05:06.000Z"));
            return preBackup;
        });
        const service = makeService(dataDir, state, {
            hostname: () => CONTAINER_ID.slice(0, 12),
            preUpdateSnapshots,
        });
        await service.check();
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);

        const status = await service.apply();

        expect(preUpdateSnapshots).toHaveBeenCalledTimes(1);
        expect(status.applying).toBe(true);
        expect(status.preUpdateSnapshot).toEqual(preBackup);
        expect(state.calls.filter((call) => call.args[0] === "run")).toHaveLength(1);
        expect(runMocks.recordOpsRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ kind: "self-update", status: "started" }),
        );
        const persisted = JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_PRE_BACKUP_FILE), "utf8"));
        expect(persisted).toEqual(preBackup);
    });

    it("aborts before the helper when a required pre-update snapshot fails", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const failed: SelfUpdatePreBackup = {
            status: "failed",
            at: "2026-02-03T04:05:06.000Z",
            snapshots: [],
            skippedReason: null,
            error: "Pre-update snapshot of stack app failed: disk full",
            retentionDeleted: 0,
            retentionError: null,
        };
        const service = makeService(dataDir, state, {
            hostname: () => CONTAINER_ID.slice(0, 12),
            preUpdateSnapshots: async () => failed,
        });
        await service.check();
        const status = await service.apply();

        expect(status.applying).toBe(false);
        expect(status.error).toContain("Pre-update snapshot failed");
        expect(status.error).toContain("disk full");
        expect(status.preUpdateSnapshot).toEqual(failed);
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
        expect(alertMocks.recordOpsAlert).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: "self-update-pre-backup-failed",
                dedupeKey: "self-update-pre-backup-failed:2026-02-03T04:05:06.000Z",
                cooldownMinutes: 0,
                payload: expect.objectContaining({ stage: "pre-backup", error: failed.error }),
            }),
        );
        expect(runMocks.recordOpsRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ kind: "self-update", status: "failed" }),
        );
    });

    it("skips pre-update snapshots when backups are disabled but still applies the update", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        configMocks.getOpsConfig.mockResolvedValue({ selfUpdate: { preBackup: false } });
        const preUpdateSnapshots = vi.fn<SelfUpdatePreBackupRunner>(async () => skippedPreBackup("2026-02-03T04:05:06.000Z"));
        const service = makeService(dataDir, state, {
            hostname: () => CONTAINER_ID.slice(0, 12),
            preUpdateSnapshots,
        });
        await service.check();
        const status = await service.apply();

        expect(preUpdateSnapshots).not.toHaveBeenCalled();
        expect(status.applying).toBe(true);
        expect(status.preUpdateSnapshot?.status).toBe("skipped");
        expect(status.preUpdateSnapshot?.skippedReason).toContain("disabled");
        expect(state.calls.filter((call) => call.args[0] === "run")).toHaveLength(1);
    });

    it("runs the pre-update snapshot before the helper on the auto-apply path", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const preBackup: SelfUpdatePreBackup = {
            status: "success",
            at: "2026-02-03T04:05:06.000Z",
            snapshots: [{ stackName: "app", snapshotId: "20260101-000000-aaaa", sizeBytes: 10 }],
            skippedReason: null,
            error: null,
            retentionDeleted: 0,
            retentionError: null,
        };
        const preUpdateSnapshots = vi.fn<SelfUpdatePreBackupRunner>(async () => {
            expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
            return preBackup;
        });
        const service = makeService(dataDir, state, {
            hostname: () => CONTAINER_ID.slice(0, 12),
            preUpdateSnapshots,
        });
        const status = await service.check({ autoApply: true });

        expect(preUpdateSnapshots).toHaveBeenCalledTimes(1);
        expect(status.applying).toBe(true);
        expect(state.calls.filter((call) => call.args[0] === "run")).toHaveLength(1);
    });

    it("records the update-available alert per target digest with a safe payload", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        await service.check();

        const calls = alertMocks.recordOpsAlert.mock.calls.filter(
            (call) => (call[1] as { kind?: string }).kind === "self-update-available",
        );
        expect(calls).toHaveLength(2);
        expect((calls[0][1] as { dedupeKey: string }).dedupeKey).toBe("self-update-available:" + NEW_IMAGE_ID);
        expect((calls[1][1] as { dedupeKey: string }).dedupeKey).toBe((calls[0][1] as { dedupeKey: string }).dedupeKey);
        const payload = (calls[0][1] as { payload: Record<string, unknown> }).payload;
        expect(payload).toMatchObject({
            containerName: "impila",
            image: IMAGE_REF,
            currentImageId: OLD_IMAGE_ID,
            latestImageId: NEW_IMAGE_ID,
            currentVersion: "1.5.0",
            latestVersion: "1.6.0",
        });
        expect(JSON.stringify(calls[0][1])).not.toContain("secret");

        state.remoteImageId = OLD_IMAGE_ID;
        state.remoteVersion = "1.5.0";
        alertMocks.recordOpsAlert.mockClear();
        const upToDate = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await upToDate.check();
        expect(alertMocks.recordOpsAlert.mock.calls.some((call) => (call[1] as { kind?: string }).kind === "self-update-available")).toBe(
            false,
        );
    });

    it("records a failed helper outcome and its alert only once per result", async () => {
        const dataDir = await makeDataDir();
        const failure = {
            status: "failed",
            at: "2026-02-03T04:06:00.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "Unable to inspect the Impila container (HTTP 404); the previous container was restored",
        };
        await writeFile(path.join(dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify(failure));
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });

        await service.getStatus();
        await service.getStatus();

        expect(alertMocks.recordOpsAlert).toHaveBeenCalledTimes(1);
        expect(alertMocks.recordOpsAlert).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: "self-update-failed",
                dedupeKey: "self-update-failed:2026-02-03T04:06:00.000Z",
                payload: expect.objectContaining({ stage: "helper-result", message: failure.message }),
            }),
        );
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ kind: "self-update", status: "failed" }),
        );
        expect(JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_PROCESSED_FILE), "utf8"))).toEqual({
            at: failure.at,
        });

        // A restart sees the persisted marker and does not record the same result again.
        const restarted = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await restarted.getStatus();
        expect(alertMocks.recordOpsAlert).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);

        // A new helper result is processed again.
        await writeFile(path.join(dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify({ ...failure, at: "2026-02-03T04:07:00.000Z" }));
        await restarted.getStatus();
        expect(alertMocks.recordOpsAlert).toHaveBeenCalledTimes(2);
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(2);
    });

    it("keeps an in-memory guard when the processed marker cannot be persisted", async () => {
        const dataDir = await makeDataDir();
        // A directory at the marker path makes the atomic marker rename fail.
        await mkdir(path.join(dataDir, SELF_UPDATE_PROCESSED_FILE));
        const failure = {
            status: "failed",
            at: "2026-02-03T04:06:00.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "The new container did not start",
        };
        await writeFile(path.join(dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify(failure));
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });

        await service.getStatus();
        await service.getStatus();
        await service.getStatus();

        expect(alertMocks.recordOpsAlert).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
    });

    it("records a successful helper outcome once without sending a failure alert", async () => {
        const dataDir = await makeDataDir();
        const success = {
            status: "success",
            at: "2026-02-03T04:06:00.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "Recreated impila",
        };
        await writeFile(path.join(dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify(success));
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.getStatus();
        await service.getStatus();

        expect(runMocks.recordOpsRun).toHaveBeenCalledTimes(1);
        expect(runMocks.recordOpsRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ kind: "self-update", status: "success" }),
        );
        expect(alertMocks.recordOpsAlert).not.toHaveBeenCalled();
    });

    it("records a failed run and alert when the helper cannot be launched", async () => {
        const dataDir = await makeDataDir();
        const state: RunnerState = { calls: [], helperLaunchFails: true };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        await service.check();
        const status = await service.apply();

        expect(status.applying).toBe(false);
        expect(status.error).toContain("docker run failed");
        expect(alertMocks.recordOpsAlert).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: "self-update-failed",
                dedupeKey: "self-update-failed:2026-02-03T04:05:06.000Z",
                payload: expect.objectContaining({ stage: "helper-launch" }),
            }),
        );
        expect(runMocks.recordOpsRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ kind: "self-update", status: "failed" }),
        );
    });

    it("loads the persisted pre-update backup outcome after a restart", async () => {
        const dataDir = await makeDataDir();
        const record: SelfUpdatePreBackup = {
            status: "skipped",
            at: "2026-02-03T04:05:06.000Z",
            snapshots: [],
            skippedReason: "No local stacks to snapshot",
            error: null,
            retentionDeleted: 0,
            retentionError: null,
        };
        await writeFile(path.join(dataDir, SELF_UPDATE_PRE_BACKUP_FILE), JSON.stringify(record));
        const state: RunnerState = { calls: [] };
        const service = makeService(dataDir, state, { hostname: () => CONTAINER_ID.slice(0, 12) });
        const status = await service.getStatus();
        expect(status.preUpdateSnapshot).toEqual(record);
    });
});
