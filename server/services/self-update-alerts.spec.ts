import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AlertEventRepository, OpsRunRepository, SettingRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import type { CommandResult } from "./commands";
import { getOpsConfig } from "./ops-config";
import type { SelfUpdatePreBackup } from "./ops-types";
import { SELF_UPDATE_RESULT_FILE, SelfUpdateService } from "./self-update";
import type { SelfUpdatePreBackupRunner } from "./self-update-backup";
import { SettingsService } from "./settings";

const CONTAINER_ID = "c".repeat(64);
const OLD_IMAGE_ID = "sha256:" + "1".repeat(64);
const NEW_IMAGE_ID = "sha256:" + "2".repeat(64);
const NEWER_IMAGE_ID = "sha256:" + "3".repeat(64);
const IMAGE_REF = "ghcr.io/kele23/impila.dev:latest";
const WEBHOOK_SECRET = "super-secret-webhook-token";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const db of openDbs.splice(0)) {
        try {
            db.close();
        } catch {
            // ignore
        }
    }
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, timedOut: false, ...overrides };
}

function containerInspect(dataDir: string): Record<string, unknown> {
    return {
        Id: CONTAINER_ID,
        Name: "/impila",
        Image: OLD_IMAGE_ID,
        Config: { Image: IMAGE_REF },
        HostConfig: { AutoRemove: false },
        Mounts: [
            { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" },
            { Type: "bind", Source: dataDir, Destination: dataDir },
        ],
    };
}

function imageInspect(id: string, version: string): string {
    return JSON.stringify([
        {
            Id: id,
            RepoDigests: [IMAGE_REF.split(":")[0] + "@sha256:" + "f".repeat(64)],
            Config: { Labels: { "org.opencontainers.image.version": version } },
        },
    ]);
}

interface RunnerState {
    dataDir: string;
    remoteImageId: string;
    remoteVersion: string;
    calls: Array<{ args: string[] }>;
}

function makeRunner(state: RunnerState) {
    return async (_file: string, args: string[]): Promise<CommandResult> => {
        state.calls.push({ args });
        if (args[0] === "inspect") {
            return result({ stdout: JSON.stringify([containerInspect(state.dataDir)]) });
        }
        if (args[0] === "pull") {
            return result({ stdout: "pulled" });
        }
        if (args[0] === "image" && args[1] === "inspect") {
            const ref = args[2];
            if (ref === OLD_IMAGE_ID) {
                return result({ stdout: imageInspect(OLD_IMAGE_ID, "1.5.0") });
            }
            return result({ stdout: imageInspect(state.remoteImageId, state.remoteVersion) });
        }
        if (args[0] === "run") {
            return result({ stdout: "helper-id" });
        }
        return result({ code: 1, stderr: "unexpected docker call: " + args.join(" ") });
    };
}

async function makeRuntime(): Promise<{
    runtime: Runtime;
    dataDir: string;
    db: Database;
    settings: SettingsService;
    alertEvents: AlertEventRepository;
    opsRuns: OpsRunRepository;
}> {
    const dataDir = await mkdtemp(path.join(tmpdir(), "impila-self-update-alerts-"));
    tempDirs.push(dataDir);
    const db = new Database(dataDir);
    db.open();
    openDbs.push(db);
    const settings = new SettingsService(new SettingRepository(db));
    const alertEvents = new AlertEventRepository(db);
    const opsRuns = new OpsRunRepository(db);
    const runtime = {
        config: { dataDir, stacksDir: path.join(dataDir, "stacks"), backupDir: path.join(dataDir, "backups") },
        packageVersion: "1.5.0",
        sessions: new Map(),
        settings,
        alertEvents,
        opsRuns,
        stackService: { getStackList: vi.fn(async () => new Map<string, unknown>()) },
    } as unknown as Runtime;
    return { runtime, dataDir, db, settings, alertEvents, opsRuns };
}

async function configureWebhook(
    settings: SettingsService,
    webhook: { enabled: boolean; url: string; secret: string },
    cooldownMinutes = 360,
): Promise<void> {
    await settings.set(
        "ops",
        {
            alerts: {
                webhook,
                thresholds: { staleBackupHours: 48, storeMinFreeMb: 1024, diskUsedPercent: 90, nodeOffline: true, containers: true },
                cooldownMinutes,
            },
        },
        "ops",
    );
}

function stubWebhook(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
}

function makeService(runtime: Runtime, dataDir: string, state: RunnerState, preUpdateSnapshots?: SelfUpdatePreBackupRunner) {
    return new SelfUpdateService(runtime, {
        runner: makeRunner(state),
        hostname: () => CONTAINER_ID.slice(0, 12),
        readMountInfo: async () => "",
        now: () => new Date("2026-02-03T04:05:06.000Z"),
        ...(preUpdateSnapshots ? { preUpdateSnapshots } : {}),
    });
}

describe("self-update webhook alerts", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = stubWebhook();
    });

    it("records one update-available alert per target digest and delivers a secret-free payload", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: true, url: "https://hooks.example.com/impila", secret: WEBHOOK_SECRET });
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state);

        await service.check();
        await service.check();

        const events = ctx.alertEvents.list({ limit: 10 });
        expect(events).toHaveLength(1);
        expect(events[0].kind).toBe("self-update-available");
        expect(events[0].dedupe_key).toBe("self-update-available:" + NEW_IMAGE_ID);
        expect(events[0].status).toBe("sent");
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://hooks.example.com/impila");
        const bodyText = String(init.body);
        expect(bodyText).not.toContain(WEBHOOK_SECRET);
        const body = JSON.parse(bodyText) as { event: string; data: Record<string, unknown> };
        expect(body.event).toBe("self-update-available");
        expect(body.data).toMatchObject({
            containerName: "impila",
            image: IMAGE_REF,
            currentImageId: OLD_IMAGE_ID,
            latestImageId: NEW_IMAGE_ID,
            currentVersion: "1.5.0",
            latestVersion: "1.6.0",
        });

        // A different target digest gets its own alert even inside the cooldown.
        state.remoteImageId = NEWER_IMAGE_ID;
        state.remoteVersion = "1.7.0";
        await service.check();
        expect(ctx.alertEvents.list({ limit: 10 })).toHaveLength(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("respects the webhook disabled setting and records skipped events without sending", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: false, url: "", secret: "" });
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state);

        await service.check();

        const events = ctx.alertEvents.list({ limit: 10 });
        expect(events).toHaveLength(1);
        expect(events[0].kind).toBe("self-update-available");
        expect(events[0].status).toBe("skipped");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("records a failed helper outcome once and re-alerts only for a new result", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: true, url: "https://hooks.example.com/impila", secret: WEBHOOK_SECRET });
        const failure = {
            status: "failed",
            at: "2026-02-03T04:06:00.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "Starting the updated container failed (HTTP 500): boom; the previous container was restored",
        };
        await writeFile(path.join(ctx.dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify(failure));
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state);

        await service.getStatus();
        await service.getStatus();

        const runs = ctx.opsRuns.list({ kind: "self-update", limit: 10 });
        expect(runs).toHaveLength(1);
        expect(runs[0].status).toBe("failed");
        const events = ctx.alertEvents.list({ limit: 10 });
        expect(events).toHaveLength(1);
        expect(events[0].kind).toBe("self-update-failed");
        expect(events[0].dedupe_key).toBe("self-update-failed:2026-02-03T04:06:00.000Z");
        expect(events[0].status).toBe("sent");
        const bodyText = String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body);
        expect(bodyText).not.toContain(WEBHOOK_SECRET);
        expect(JSON.parse(bodyText).data).toMatchObject({
            stage: "helper-result",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            message: failure.message,
        });

        await writeFile(path.join(ctx.dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify({ ...failure, at: "2026-02-03T04:07:00.000Z" }));
        await service.getStatus();
        expect(ctx.alertEvents.list({ limit: 10 })).toHaveLength(2);
        expect(ctx.opsRuns.list({ kind: "self-update", limit: 10 })).toHaveLength(2);
    });

    it("alerts on a pre-update snapshot failure and aborts the update", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: true, url: "https://hooks.example.com/impila", secret: WEBHOOK_SECRET });
        const failed: SelfUpdatePreBackup = {
            status: "failed",
            at: "2026-02-03T04:05:06.000Z",
            snapshots: [],
            skippedReason: null,
            error: "Pre-update snapshot of stack app failed: no space left on device",
            retentionDeleted: 0,
            retentionError: null,
        };
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state, async () => failed);

        await service.check();
        const status = await service.apply();

        expect(status.applying).toBe(false);
        expect(state.calls.some((call) => call.args[0] === "run")).toBe(false);
        const events = ctx.alertEvents.list({ limit: 10 });
        const preBackupEvent = events.find((event) => event.kind === "self-update-pre-backup-failed");
        expect(preBackupEvent).toBeDefined();
        expect(preBackupEvent?.dedupe_key).toBe("self-update-pre-backup-failed:2026-02-03T04:05:06.000Z");
        expect(preBackupEvent?.status).toBe("sent");
        const preBackupCall = fetchMock.mock.calls.find((call) => {
            const init = call[1] as RequestInit | undefined;
            return init?.headers && JSON.stringify(init.headers).includes("self-update-pre-backup-failed");
        });
        expect(preBackupCall).toBeDefined();
        const bodyText = String((preBackupCall as [string, RequestInit])[1].body);
        expect(bodyText).not.toContain(WEBHOOK_SECRET);
        expect(JSON.parse(bodyText).data).toMatchObject({
            stage: "pre-backup",
            error: failed.error,
            latestImageId: NEW_IMAGE_ID,
        });
    });

    it("proceeds with zero local stacks and records a skipped pre-update backup", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: false, url: "", secret: "" });
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state);

        await service.check();
        const status = await service.apply();

        expect(status.applying).toBe(true);
        expect(status.preUpdateSnapshot?.status).toBe("skipped");
        expect(status.preUpdateSnapshot?.skippedReason).toBe("No local stacks to snapshot");
        expect(state.calls.filter((call) => call.args[0] === "run")).toHaveLength(1);
        const runs = ctx.opsRuns.list({ kind: "self-update", limit: 10 });
        expect(runs.some((run) => run.status === "started")).toBe(true);
        // The default preBackup config stays enabled after normalization.
        expect((await getOpsConfig(ctx.runtime)).selfUpdate.preBackup).toBe(true);
    });

    it("closes the started self-update run with the helper result", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: false, url: "", secret: "" });
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };
        const service = makeService(ctx.runtime, ctx.dataDir, state);

        await service.check();
        const applied = await service.apply();
        expect(applied.applying).toBe(true);
        const startedRuns = ctx.opsRuns.list({ kind: "self-update", limit: 10 });
        expect(startedRuns).toHaveLength(1);
        expect(startedRuns[0].status).toBe("started");
        expect(startedRuns[0].finished_at).toBeNull();

        await writeFile(
            path.join(ctx.dataDir, SELF_UPDATE_RESULT_FILE),
            JSON.stringify({
                status: "success",
                at: "2026-02-03T04:06:00.000Z",
                fromImageId: OLD_IMAGE_ID,
                toImageId: NEW_IMAGE_ID,
                fromVersion: "1.5.0",
                toVersion: "1.6.0",
                message: "Recreated impila",
            }),
        );
        await service.getStatus();

        const runs = ctx.opsRuns.list({ kind: "self-update", limit: 10 });
        expect(runs).toHaveLength(1);
        expect(runs[0].id).toBe(startedRuns[0].id);
        expect(runs[0].status).toBe("success");
        expect(runs[0].finished_at).toBe("2026-02-03T04:06:00.000Z");
        expect(runs[0].duration_ms).toBe(54_000);
        const detail = JSON.parse(runs[0].detail ?? "{}") as Record<string, unknown>;
        expect(detail.stage).toBe("helper-result");
        expect(detail.preUpdateSnapshot).toMatchObject({ status: "skipped", skippedReason: "No local stacks to snapshot" });
    });

    it("does not duplicate a recorded result after restart when the marker was never persisted", async () => {
        const ctx = await makeRuntime();
        await configureWebhook(ctx.settings, { enabled: false, url: "", secret: "" });
        await mkdir(path.join(ctx.dataDir, "self-update-result-processed.json"));
        const failure = {
            status: "failed",
            at: "2026-02-03T04:06:00.000Z",
            fromImageId: OLD_IMAGE_ID,
            toImageId: NEW_IMAGE_ID,
            fromVersion: "1.5.0",
            toVersion: "1.6.0",
            message: "The new container did not stay running; the previous container was restored",
        };
        await writeFile(path.join(ctx.dataDir, SELF_UPDATE_RESULT_FILE), JSON.stringify(failure));
        const state: RunnerState = { dataDir: ctx.dataDir, remoteImageId: NEW_IMAGE_ID, remoteVersion: "1.6.0", calls: [] };

        await makeService(ctx.runtime, ctx.dataDir, state).getStatus();
        expect(ctx.opsRuns.list({ kind: "self-update", limit: 10 })).toHaveLength(1);
        expect(ctx.alertEvents.list({ limit: 10 })).toHaveLength(1);

        await makeService(ctx.runtime, ctx.dataDir, state).getStatus();
        expect(ctx.opsRuns.list({ kind: "self-update", limit: 10 })).toHaveLength(1);
        expect(ctx.alertEvents.list({ limit: 10 })).toHaveLength(1);
    });
});
