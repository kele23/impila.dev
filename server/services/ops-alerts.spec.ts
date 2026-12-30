import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUNNING } from "../../common/util-common";
import { Database } from "../db/database";
import {
    AlertChannelRepository,
    AlertEventRepository,
    SnapshotRunRepository,
    SnapshotScheduleRepository,
    SettingRepository,
} from "../db/repositories";
import type { Runtime } from "../runtime";
import { AlertChannelService } from "./alert-channel-store";
import { setOpsConfig } from "./ops-config";
import { SettingsService } from "./settings";
import {
    listAlertEvents,
    notifyBackupFailed,
    notifyGatewayMoveIssue,
    notifyPlacementIssue,
    recordOpsAlert,
    runOpsAlertEvaluation,
    testAlertChannel,
    testOpsWebhook,
    type OpsAlertSenderOverrides,
} from "./ops-alerts";
import type { OpsAlertThresholds } from "./ops-types";
import type { SnapshotRun } from "./snapshot-types";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const db of openDbs.splice(0)) {
        try {
            db.close();
        } catch {
            // ignore
        }
    }
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

const SAFE_THRESHOLDS: OpsAlertThresholds = {
    staleBackupHours: 24,
    storeMinFreeMb: 0,
    diskUsedPercent: 100,
    nodeOffline: false,
    containers: false,
};

function makeRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-ops-alerts-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const settings = new SettingsService(new SettingRepository(db));
    const alertEvents = new AlertEventRepository(db);
    const alertChannels = new AlertChannelService(new AlertChannelRepository(db), dir);
    const snapshotSchedules = new SnapshotScheduleRepository(db);
    const snapshotRuns = new SnapshotRunRepository(db);
    const getStackList = vi.fn(async () => new Map<string, unknown>());
    const peersList = vi.fn((): Array<Record<string, unknown>> => []);
    const getStatus = vi.fn((_nodeId: string): string => "offline");
    const getLocalInfo = vi.fn(() => ({ nodeId: "node-a", name: "Node A" }));
    const runtime = {
        alertEvents,
        alertChannels,
        settings,
        snapshotSchedules,
        snapshotRuns,
        config: { dataDir: dir, stacksDir: dir, backupDir: dir },
        stackService: { getStackList },
        peers: { list: peersList },
        peerManager: { getStatus, call: vi.fn() },
        nodeIdentity: { getLocalInfo },
        packageVersion: "1.5.0",
    } as unknown as Runtime;
    return {
        runtime,
        db,
        dir,
        settings,
        alertEvents,
        alertChannels,
        snapshotSchedules,
        snapshotRuns,
        getStackList,
        peersList,
        getStatus,
        getLocalInfo,
    };
}

async function configure(
    settings: SettingsService,
    options: {
        webhook?: { enabled: boolean; url: string; secret: string };
        thresholds?: Partial<OpsAlertThresholds>;
        cooldownMinutes?: number;
    } = {},
) {
    await settings.set(
        "ops",
        {
            alerts: {
                webhook: options.webhook ?? { enabled: false, url: "", secret: "" },
                thresholds: { ...SAFE_THRESHOLDS, ...options.thresholds },
                cooldownMinutes: options.cooldownMinutes ?? 0,
            },
        },
        "ops",
    );
}

function makeRun(overrides: Partial<SnapshotRun> = {}): SnapshotRun {
    return {
        id: 7,
        scheduleId: null,
        stackName: "demo",
        trigger: "manual",
        target: "local",
        snapshotId: null,
        status: "failed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        durationMs: 5000,
        sizeBytes: null,
        warnings: 0,
        error: "disk full",
        retentionDeleted: 0,
        retentionError: null,
        ...overrides,
    };
}

describe("ops alerts", () => {
    it("enforces a 60-minute minimum suppression window even with cooldownMinutes 0", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { cooldownMinutes: 0 });
        const first = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "backup-failed:1",
            subject: "demo",
            message: "first",
            cooldownMinutes: 0,
        });
        expect(first).not.toBeNull();
        expect(first?.status).toBe("skipped");
        expect(
            await recordOpsAlert(ctx.runtime, {
                kind: "backup-failed",
                dedupeKey: "backup-failed:1",
                subject: "demo",
                message: "suppressed",
                cooldownMinutes: 0,
            }),
        ).toBeNull();
        const other = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "backup-failed:2",
            subject: "demo",
            message: "other key",
        });
        expect(other).not.toBeNull();

        // An event older than the cooldown no longer suppresses the key.
        ctx.alertEvents.insert({
            kind: "backup-stale",
            dedupeKey: "backup-stale:old",
            subject: "old",
            message: "old",
            createdAt: "2025-01-01T00:00:00.000Z",
        });
        const expired = await recordOpsAlert(ctx.runtime, {
            kind: "backup-stale",
            dedupeKey: "backup-stale:old",
            subject: "old",
            message: "fresh",
            cooldownMinutes: 60,
        });
        expect(expired?.message).toBe("fresh");
    });

    it("repeats a persistent low-disk alert at most once per 60 minutes with cooldown 0", async () => {
        vi.spyOn(fs.promises, "statfs").mockResolvedValue({
            bsize: 1024,
            blocks: 1000,
            bfree: 10,
            bavail: 10,
        } as never);
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            thresholds: { storeMinFreeMb: 1, diskUsedPercent: 100 },
            cooldownMinutes: 0,
        });
        const start = new Date("2026-01-10T00:00:00.000Z");
        await runOpsAlertEvaluation(ctx.runtime, start);
        expect(listAlertEvents(ctx.runtime)).toHaveLength(1);
        await runOpsAlertEvaluation(ctx.runtime, new Date(start.getTime() + 5 * 60_000));
        await runOpsAlertEvaluation(ctx.runtime, new Date(start.getTime() + 59 * 60_000));
        expect(listAlertEvents(ctx.runtime)).toHaveLength(1);
        await runOpsAlertEvaluation(ctx.runtime, new Date(start.getTime() + 60 * 60_000));
        expect(listAlertEvents(ctx.runtime)).toHaveLength(2);
        await runOpsAlertEvaluation(ctx.runtime, new Date(start.getTime() + 119 * 60_000));
        expect(listAlertEvents(ctx.runtime)).toHaveLength(2);
    });

    it("allows a fresh event after an exhausted failed delivery is 60 minutes old but keeps skipped suppression", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { cooldownMinutes: 360 });
        const nowMs = Date.now();
        const insertExisting = (dedupeKey: string, ageMinutes: number, status: string, attempts: number) => {
            return ctx.alertEvents.insert({
                kind: "backup-failed",
                dedupeKey,
                subject: "demo",
                message: "old",
                status,
                attempts,
                error: status === "failed" ? "Webhook returned HTTP 500" : "No alert webhook configured",
                createdAt: new Date(nowMs - ageMinutes * 60_000).toISOString(),
            });
        };
        insertExisting("fresh-allowed", 61, "failed", 3);
        const allowed = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "fresh-allowed",
            subject: "demo",
            message: "fresh",
        });
        expect(allowed?.message).toBe("fresh");

        insertExisting("still-recent", 30, "failed", 3);
        expect(
            await recordOpsAlert(ctx.runtime, {
                kind: "backup-failed",
                dedupeKey: "still-recent",
                subject: "demo",
                message: "suppressed",
            }),
        ).toBeNull();

        insertExisting("not-exhausted", 61, "failed", 2);
        expect(
            await recordOpsAlert(ctx.runtime, {
                kind: "backup-failed",
                dedupeKey: "not-exhausted",
                subject: "demo",
                message: "suppressed",
            }),
        ).toBeNull();

        // Skipped events are not failed deliveries: they suppress for the full configured window.
        insertExisting("skipped-recent", 30, "skipped", 0);
        insertExisting("skipped-old", 61, "skipped", 0);
        expect(
            await recordOpsAlert(ctx.runtime, {
                kind: "backup-failed",
                dedupeKey: "skipped-recent",
                subject: "demo",
                message: "suppressed",
            }),
        ).toBeNull();
        expect(
            await recordOpsAlert(ctx.runtime, {
                kind: "backup-failed",
                dedupeKey: "skipped-old",
                subject: "demo",
                message: "suppressed",
            }),
        ).toBeNull();
    });

    it("stores events with status skipped and the no-channel error", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings);
        const event = await recordOpsAlert(ctx.runtime, {
            kind: "host-disk",
            dedupeKey: "host-disk",
            subject: "Host disk",
            message: "disk almost full",
            payload: { label: "data", usedPercent: 95 },
        });
        expect(event).toMatchObject({
            kind: "host-disk",
            dedupeKey: "host-disk",
            subject: "Host disk",
            message: "disk almost full",
            payload: { label: "data", usedPercent: 95 },
            status: "skipped",
            attempts: 0,
            error: "No alert channel configured",
            sentAt: null,
        });
        expect(event?.id).toBeGreaterThan(0);
        expect(Number.isFinite(Date.parse(event?.createdAt ?? ""))).toBe(true);
        const stored = ctx.alertEvents.getById(event?.id as number);
        expect(stored?.status).toBe("skipped");
        expect(stored?.error).toBe("No alert channel configured");
        expect(listAlertEvents(ctx.runtime)).toEqual([event]);
    });

    it("delivers signed JSON webhooks and records success", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "s3cret" },
            cooldownMinutes: 0,
        });
        const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);

        const event = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "backup-failed:7",
            subject: "demo",
            message: "disk full",
            payload: { stackName: "demo", runId: 7 },
        });
        expect(event).toMatchObject({
            status: "sent",
            attempts: 1,
            error: null,
        });
        expect(event?.sentAt).toEqual(expect.any(String));
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("https://hooks.example/impila");
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("error");
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const headers = init.headers as Record<string, string>;
        expect(headers["Content-Type"]).toBe("application/json");
        expect(headers["User-Agent"]).toContain("Impila");
        expect(headers["X-Impila-Event"]).toBe("backup-failed");
        const body = init.body as string;
        const expectedSignature = createHmac("sha256", "s3cret").update(body).digest("hex");
        expect(headers["X-Impila-Signature"]).toBe("sha256=" + expectedSignature);
        expect(JSON.parse(body)).toEqual({
            event: "backup-failed",
            subject: "demo",
            message: "disk full",
            stack: "demo",
            node: { nodeId: "node-a", name: "Node A" },
            timestamp: event?.createdAt,
            data: { stackName: "demo", runId: 7 },
        });
        expect(JSON.stringify(event)).not.toContain("s3cret");
        expect(JSON.stringify(headers)).toContain("sha256=");

        // Without a secret the signature header is omitted and the body has no stack without payload.stackName.
        await setOpsConfig(ctx.runtime, {
            alerts: { webhook: { enabled: true, url: "https://hooks.example/impila", secret: "" }, cooldownMinutes: 0 },
        });
        const fetchSecond = vi.fn(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchSecond);
        await recordOpsAlert(ctx.runtime, {
            kind: "host-disk",
            dedupeKey: "host-disk",
            subject: "Host disk",
            message: "full",
            payload: { path: "/data" },
        });
        const [, secondInit] = fetchSecond.mock.calls[0] as unknown as [string, RequestInit];
        expect((secondInit.headers as Record<string, string>)["X-Impila-Signature"]).toBeUndefined();
        const secondBody = JSON.parse(secondInit.body as string);
        expect(secondBody.stack).toBeUndefined();
    });

    it("truncates long webhook payload strings to 500 characters", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "" },
            cooldownMinutes: 0,
        });
        const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
        const long = "x".repeat(700);
        const event = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "long-payload",
            subject: "s".repeat(600),
            message: "m".repeat(700),
            payload: {
                stackName: "demo",
                error: long,
                nested: { message: "y".repeat(800), detail: "z".repeat(600) },
                list: ["a".repeat(700)],
            },
        });
        expect(event?.subject.length).toBeLessThanOrEqual(500);
        expect(event?.message.length).toBeLessThanOrEqual(500);
        const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        const body = JSON.parse(init.body as string);
        expect(body.subject.length).toBe(500);
        expect(body.message.length).toBe(500);
        expect(body.message.endsWith("...")).toBe(true);
        expect(body.data.error.length).toBe(500);
        expect(body.data.error.endsWith("...")).toBe(true);
        expect(body.data.nested.message.length).toBe(500);
        expect(body.data.nested.detail.length).toBe(500);
        expect(body.data.list[0].length).toBe(500);
        const storedRow = ctx.alertEvents.getById(event?.id as number);
        expect(storedRow).toBeDefined();
        const stored = JSON.parse(storedRow?.payload as string);
        expect(stored.error.length).toBe(500);
    });

    it("validates webhook URLs, refuses redirects and still allows local webhooks", async () => {
        const ctx = makeRuntime();
        const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
        const now = new Date("2026-01-10T00:00:00.000Z");
        await configure(ctx.settings, { webhook: { enabled: false, url: "not-a-url", secret: "" } });
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({
            ok: false,
            error: "Webhook URL must be a valid http or https URL",
        });
        await configure(ctx.settings, { webhook: { enabled: false, url: "ftp://example.com/hook", secret: "" } });
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({
            ok: false,
            error: "Webhook URL must use http or https",
        });
        expect(fetchMock).not.toHaveBeenCalled();

        // Private/loopback destinations are intentionally allowed for self-hosted admins.
        await configure(ctx.settings, { webhook: { enabled: false, url: "http://127.0.0.1:9000/hook", secret: "" } });
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({ ok: true });
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("http://127.0.0.1:9000/hook");
        expect(init.redirect).toBe("error");

        // Invalid configured destinations fail delivery as failed events without calling fetch.
        fetchMock.mockClear();
        await configure(ctx.settings, {
            webhook: { enabled: true, url: "not-a-url", secret: "" },
            cooldownMinutes: 0,
        });
        const failed = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "invalid-url",
            subject: "demo",
            message: "bad url",
        });
        expect(failed).toMatchObject({
            status: "failed",
            attempts: 1,
            error: "Webhook URL must be a valid http or https URL",
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("records delivery failures without throwing", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "" },
            cooldownMinutes: 0,
        });
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response("boom", { status: 500 }))
            .mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
        vi.stubGlobal("fetch", fetchMock);
        const httpFailure = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "a",
            subject: "demo",
            message: "failed http",
        });
        expect(httpFailure).toMatchObject({
            status: "failed",
            attempts: 1,
            error: "Webhook returned HTTP 500",
            sentAt: null,
        });
        const networkFailure = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "b",
            subject: "demo",
            message: "failed network",
        });
        expect(networkFailure).toMatchObject({
            status: "failed",
            attempts: 1,
            error: "connect ECONNREFUSED",
            sentAt: null,
        });
    });

    it("retries pending and failed events with fewer than 3 attempts", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "" },
            cooldownMinutes: 0,
        });
        const fetchMock = vi.fn().mockRejectedValueOnce(new Error("temporary outage"));
        vi.stubGlobal("fetch", fetchMock);
        const failed = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "failed-1",
            subject: "demo",
            message: "first try",
        });
        expect(failed?.status).toBe("failed");

        const pendingFresh = ctx.alertEvents.insert({
            kind: "backup-stale",
            dedupeKey: "pending-0",
            subject: "demo",
            message: "pending zero",
            payload: { stackName: "demo" },
            status: "pending",
            attempts: 0,
            createdAt: "2025-12-31T23:00:00.000Z",
        });
        const pendingTwo = ctx.alertEvents.insert({
            kind: "backup-stale",
            dedupeKey: "pending-2",
            subject: "demo",
            message: "pending two",
            payload: { stackName: "demo" },
            status: "pending",
            attempts: 2,
            createdAt: "2025-12-31T23:30:00.000Z",
        });
        const exhausted = ctx.alertEvents.insert({
            kind: "backup-stale",
            dedupeKey: "failed-3",
            subject: "demo",
            message: "exhausted",
            status: "failed",
            attempts: 3,
            createdAt: "2025-12-31T22:00:00.000Z",
        });
        const skipped = ctx.alertEvents.insert({
            kind: "backup-stale",
            dedupeKey: "skipped",
            subject: "demo",
            message: "skipped",
            status: "skipped",
            attempts: 0,
            error: "No alert webhook configured",
            createdAt: "2025-12-31T21:00:00.000Z",
        });

        fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
        const now = new Date(Date.parse(failed?.createdAt ?? "") + 60_000);
        await runOpsAlertEvaluation(ctx.runtime, now);
        expect(fetchMock).toHaveBeenCalledTimes(4);

        const failedAfter = ctx.alertEvents.getById(failed?.id as number);
        expect(failedAfter).toMatchObject({ status: "sent", attempts: 2, error: null, sent_at: now.toISOString() });
        const pendingFreshAfter = ctx.alertEvents.getById(pendingFresh.id);
        expect(pendingFreshAfter).toMatchObject({ status: "sent", attempts: 1, sent_at: now.toISOString() });
        const pendingTwoAfter = ctx.alertEvents.getById(pendingTwo.id);
        expect(pendingTwoAfter).toMatchObject({ status: "sent", attempts: 3, sent_at: now.toISOString() });
        expect(ctx.alertEvents.getById(exhausted.id)?.status).toBe("failed");
        expect(ctx.alertEvents.getById(skipped.id)?.status).toBe("skipped");

        // A second evaluation has nothing left to retry.
        fetchMock.mockClear();
        await runOpsAlertEvaluation(ctx.runtime, new Date(now.getTime() + 60_000));
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("evaluates stale backups per enabled schedule and dedupes by cooldown", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { thresholds: { staleBackupHours: 24 }, cooldownMinutes: 360 });
        const base = {
            target: "local",
            frequency: "daily",
            atTime: "03:00",
            weekday: null,
            timezone: "UTC",
            keepLast: 7,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
            nextRunAt: "2026-01-11T03:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        ctx.snapshotSchedules.upsert({ ...base, stackName: "alpha", enabled: true });
        ctx.snapshotSchedules.upsert({ ...base, stackName: "beta", enabled: true });
        ctx.snapshotSchedules.upsert({ ...base, stackName: "gamma", enabled: false });
        ctx.snapshotSchedules.upsert({ ...base, stackName: "never", enabled: true });
        ctx.snapshotSchedules.upsert({
            ...base,
            stackName: "fresh",
            enabled: true,
            createdAt: "2026-01-09T23:00:00.000Z",
            updatedAt: "2026-01-09T23:00:00.000Z",
        });
        const insertSuccess = (stackName: string, finishedAt: string) =>
            ctx.snapshotRuns.insert({
                scheduleId: null,
                stackName,
                trigger: "schedule",
                target: "local",
                status: "success",
                startedAt: finishedAt,
                finishedAt,
            });
        insertSuccess("alpha", "2026-01-01T00:00:00.000Z");
        insertSuccess("beta", "2026-01-09T23:00:00.000Z");
        insertSuccess("gamma", "2025-01-01T00:00:00.000Z");
        const now = new Date("2026-01-10T00:00:00.000Z");
        await runOpsAlertEvaluation(ctx.runtime, now);
        const events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(2);
        const alpha = events.find((event) => event.dedupeKey === "backup-stale:alpha");
        const never = events.find((event) => event.dedupeKey === "backup-stale:never");
        expect(alpha).toMatchObject({
            kind: "backup-stale",
            dedupeKey: "backup-stale:alpha",
            subject: "alpha",
            status: "skipped",
            payload: {
                stackName: "alpha",
                lastSuccessAt: "2026-01-01T00:00:00.000Z",
                thresholdHours: 24,
            },
        });
        expect(never).toMatchObject({
            kind: "backup-stale",
            dedupeKey: "backup-stale:never",
            subject: "never",
            status: "skipped",
            payload: {
                stackName: "never",
                lastSuccessAt: null,
                thresholdHours: 24,
            },
        });
        // The fresh no-success schedule and the recent beta success do not alert.
        expect(events.map((event) => event.dedupeKey).sort()).toEqual(["backup-stale:alpha", "backup-stale:never"]);
        await runOpsAlertEvaluation(ctx.runtime, new Date(now.getTime() + 60_000));
        expect(listAlertEvents(ctx.runtime)).toHaveLength(2);
        await runOpsAlertEvaluation(ctx.runtime, new Date(now.getTime() + 7 * 3_600_000));
        expect(listAlertEvents(ctx.runtime)).toHaveLength(4);
    });

    it("evaluates backup store free space and host disk usage", async () => {
        const statfsMock = vi.spyOn(fs.promises, "statfs").mockResolvedValue({
            bsize: 1024,
            blocks: 1000,
            bfree: 10,
            bavail: 10,
        } as never);
        const store = makeRuntime();
        await configure(store.settings, { thresholds: { storeMinFreeMb: 1, diskUsedPercent: 100 } });
        await runOpsAlertEvaluation(store.runtime, new Date("2026-01-10T00:00:00.000Z"));
        let events = listAlertEvents(store.runtime);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: "store-low-space",
            dedupeKey: "store-low-space",
            payload: {
                label: "backup",
                totalBytes: 1_024_000,
                freeBytes: 10_240,
                freePercent: 1,
                freeMb: 0,
                thresholdMb: 1,
            },
        });
        expect(JSON.stringify(events[0].payload)).not.toContain(store.dir);
        expect(statfsMock).toHaveBeenCalled();

        const host = makeRuntime();
        await configure(host.settings, { thresholds: { storeMinFreeMb: 0, diskUsedPercent: 50 } });
        await runOpsAlertEvaluation(host.runtime, new Date("2026-01-10T00:00:00.000Z"));
        events = listAlertEvents(host.runtime);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: "host-disk",
            dedupeKey: "host-disk",
            payload: {
                label: "data",
                totalBytes: 1_024_000,
                freeBytes: 10_240,
                freePercent: 1,
                usedPercent: 99,
                thresholdPercent: 50,
            },
        });
        expect(JSON.stringify(events[0].payload)).not.toContain(host.dir);
    });

    it("evaluates unhealthy/exited/dead containers on running stacks only", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { thresholds: { containers: false } });
        const runningStack = {
            status: RUNNING,
            getServiceStatusList: vi.fn(
                async () =>
                    new Map<string, unknown[]>([
                        [
                            "web",
                            [
                                { name: "demo-web-1", status: "running" },
                                { name: "demo-web-2", status: "exited" },
                            ],
                        ],
                        ["db", [{ name: "demo-db-1", status: "unhealthy" }]],
                        ["job", [{ name: "demo-job-1", status: "dead" }]],
                    ]),
            ),
        };
        const stoppedStack = {
            status: 4,
            getServiceStatusList: vi.fn(async () => new Map<string, unknown[]>([["web", [{ name: "stopped-1", status: "exited" }]]])),
        };
        ctx.getStackList.mockResolvedValue(
            new Map<string, unknown>([
                ["demo", runningStack],
                ["stopped", stoppedStack],
            ]),
        );
        const now = new Date("2026-01-10T00:00:00.000Z");
        await runOpsAlertEvaluation(ctx.runtime, now);
        expect(listAlertEvents(ctx.runtime)).toEqual([]);
        expect(stoppedStack.getServiceStatusList).not.toHaveBeenCalled();

        await configure(ctx.settings, { thresholds: { containers: true } });
        await runOpsAlertEvaluation(ctx.runtime, now);
        const events = listAlertEvents(ctx.runtime);
        expect(events.map((event) => event.dedupeKey).sort()).toEqual([
            "container-down:demo:db:demo-db-1",
            "container-down:demo:job:demo-job-1",
            "container-down:demo:web:demo-web-2",
        ]);
        expect(events.every((event) => event.kind === "container-down")).toBe(true);
        const exited = events.find((event) => event.dedupeKey.endsWith("demo-web-2"));
        expect(exited?.payload).toEqual({
            stackName: "demo",
            service: "web",
            containerName: "demo-web-2",
            status: "exited",
        });
        expect(stoppedStack.getServiceStatusList).not.toHaveBeenCalled();
    });

    it("alerts for offline peers only when the threshold is enabled", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { thresholds: { nodeOffline: false } });
        ctx.peersList.mockReturnValue([
            { node_id: "peer-a", name: "Peer A", remote_name: null },
            { node_id: "peer-b", name: "", remote_name: "Remote B" },
        ]);
        ctx.getStatus.mockImplementation((nodeId: string) => (nodeId === "peer-a" ? "offline" : "online"));
        const now = new Date("2026-01-10T00:00:00.000Z");
        await runOpsAlertEvaluation(ctx.runtime, now);
        expect(listAlertEvents(ctx.runtime)).toEqual([]);

        await configure(ctx.settings, { thresholds: { nodeOffline: true } });
        await runOpsAlertEvaluation(ctx.runtime, now);
        const events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: "node-offline",
            dedupeKey: "node-offline:peer-a",
            subject: "Peer A",
            payload: { nodeId: "peer-a", name: "Peer A" },
        });
    });

    it("isolates failing sources during evaluation", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, { thresholds: { nodeOffline: true, containers: true } });
        vi.spyOn(ctx.snapshotSchedules, "list").mockImplementation(() => {
            throw new Error("schedules unavailable");
        });
        vi.spyOn(fs.promises, "statfs").mockRejectedValue(new Error("statfs failed"));
        ctx.getStackList.mockRejectedValue(new Error("docker unavailable"));
        ctx.peersList.mockImplementation(() => {
            throw new Error("peers unavailable");
        });
        await expect(runOpsAlertEvaluation(ctx.runtime, new Date("2026-01-10T00:00:00.000Z"))).resolves.toBeUndefined();
    });

    it("records backup-failed alerts and suppresses repeats within 60 minutes", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings);
        const run = makeRun();
        await notifyBackupFailed(ctx.runtime, run);
        let events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: "backup-failed",
            dedupeKey: "backup-failed:7",
            subject: "demo",
            status: "skipped",
            error: "No alert channel configured",
            payload: {
                stackName: "demo",
                runId: 7,
                trigger: "manual",
                target: "local",
                error: "disk full",
            },
        });
        await notifyBackupFailed(ctx.runtime, run);
        events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(1);
    });

    it("records placement-refused alerts with reasons, dedupes per stack and lists other stacks", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings);
        await notifyPlacementIssue(ctx.runtime, {
            stackName: "web",
            status: "refused",
            message: "Placement refused for stack web",
            reasons: ["guard-ineligible", "placement-disabled"],
            auditRunId: 12,
        });
        let events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: "placement-refused",
            dedupeKey: "placement-refused:web",
            subject: "web",
            status: "skipped",
            payload: {
                stackName: "web",
                outcome: "refused",
                target: null,
                reasons: ["guard-ineligible", "placement-disabled"],
                rollback: null,
                auditRunId: 12,
            },
        });
        expect(events[0].message).toContain("guard-ineligible, placement-disabled");
        // Same stack inside the 60-minute minimum window is suppressed.
        await notifyPlacementIssue(ctx.runtime, {
            stackName: "web",
            status: "refused",
            message: "Again",
            reasons: ["guard-ineligible"],
        });
        expect(listAlertEvents(ctx.runtime)).toHaveLength(1);
        // A different stack (or a failure kind) is a different dedupe key.
        await notifyPlacementIssue(ctx.runtime, {
            stackName: "api",
            status: "refused",
            message: "Refused api",
        });
        await notifyPlacementIssue(ctx.runtime, {
            stackName: "web",
            status: "failed",
            message: "Health gate failed",
            target: { nodeId: "node-b", name: "Node B" },
            rollback: "restored",
            auditRunId: 13,
        });
        events = listAlertEvents(ctx.runtime);
        expect(events.map((event) => event.kind).sort()).toEqual(["placement-failed", "placement-refused", "placement-refused"]);
        const failed = events.find((event) => event.kind === "placement-failed");
        expect(failed).toMatchObject({
            dedupeKey: "placement-failed:web",
            subject: "web",
            payload: {
                stackName: "web",
                outcome: "failed",
                target: { nodeId: "node-b", name: "Node B" },
                rollback: "restored",
                auditRunId: 13,
            },
        });
        expect(failed?.message).toContain("Node B");
        expect(failed?.message).toContain("Health gate failed");
        expect(failed?.message).toContain("Rollback: restored");
    });

    it("records gateway-aware move refusals and failures with dedupe per stack", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings);
        await notifyGatewayMoveIssue(ctx.runtime, {
            stackName: "web",
            source: "",
            target: "node-b",
            status: "refused",
            message: "Stack 'web' is not eligible for a gateway-aware move: sole-replica",
            routes: ["route-1"],
        });
        await notifyGatewayMoveIssue(ctx.runtime, {
            stackName: "web",
            source: "",
            target: "node-b",
            status: "failed",
            message: "Failed to activate gateway route route-1",
            rollback: "rollback-failed",
        });
        await notifyGatewayMoveIssue(ctx.runtime, {
            stackName: "web",
            source: "",
            target: "node-b",
            status: "refused",
            message: "Duplicate inside suppression window",
        });
        const events = listAlertEvents(ctx.runtime);
        expect(events).toHaveLength(2);
        const refused = events.find((event) => event.kind === "gateway-move-refused");
        expect(refused).toMatchObject({
            dedupeKey: "gateway-move-refused:web",
            subject: "web",
            payload: {
                stackName: "web",
                source: null,
                target: "node-b",
                outcome: "refused",
                rollback: null,
                routes: ["route-1"],
            },
        });
        expect(refused?.message).toContain("from this node to node-b refused");
        const failed = events.find((event) => event.kind === "gateway-move-failed");
        expect(failed).toMatchObject({
            dedupeKey: "gateway-move-failed:web",
            payload: {
                outcome: "failed",
                rollback: "rollback-failed",
                target: "node-b",
            },
        });
        expect(failed?.message).toContain("Rollback: rollback-failed");
    });

    it("sends test webhooks even when alerts are disabled and creates no alert row", async () => {
        const ctx = makeRuntime();
        await configure(ctx.settings, {
            webhook: { enabled: false, url: "https://hooks.example/test", secret: "test-secret" },
        });
        const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
        const now = new Date("2026-01-10T00:00:00.000Z");
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("https://hooks.example/test");
        const headers = init.headers as Record<string, string>;
        expect(headers["X-Impila-Event"]).toBe("test");
        const body = init.body as string;
        expect(headers["X-Impila-Signature"]).toBe("sha256=" + createHmac("sha256", "test-secret").update(body).digest("hex"));
        expect(JSON.parse(body)).toMatchObject({
            event: "test",
            subject: "Impila test alert",
            node: { nodeId: "node-a", name: "Node A" },
            timestamp: "2026-01-10T00:00:00.000Z",
            data: { test: true },
        });
        expect(listAlertEvents(ctx.runtime)).toEqual([]);

        fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({ ok: false, error: "Webhook returned HTTP 500" });
        fetchMock.mockRejectedValueOnce(new Error("network down"));
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({ ok: false, error: "network down" });

        await configure(ctx.settings, { webhook: { enabled: false, url: "", secret: "" } });
        fetchMock.mockClear();
        expect(await testOpsWebhook(ctx.runtime, now)).toEqual({ ok: false, error: "No alert webhook configured" });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("never throws when storage or config access fails", async () => {
        const ctx = makeRuntime();
        const failingRepo = {
            latestByDedupeKey: () => {
                throw new Error("db down");
            },
            insert: () => {
                throw new Error("db down");
            },
            update: () => {
                throw new Error("db down");
            },
            list: () => [],
            listRetryable: () => [],
        };
        const runtime = {
            ...ctx.runtime,
            alertEvents: failingRepo,
            settings: {
                get: async () => {
                    throw new Error("settings down");
                },
            },
        } as unknown as Runtime;
        await expect(
            recordOpsAlert(runtime, {
                kind: "backup-failed",
                dedupeKey: "x",
                subject: "demo",
                message: "boom",
            }),
        ).resolves.toBeNull();
        await expect(runOpsAlertEvaluation(runtime, new Date())).resolves.toBeUndefined();
        expect(() => listAlertEvents(ctx.runtime, { limit: "bad" })).toThrow(/limit must be a number/);
        expect(() => listAlertEvents(ctx.runtime, { limit: 0 })).toThrow(/positive integer/);
        expect(() => listAlertEvents(ctx.runtime, { kind: 1 })).toThrow(/kind must be a string/);
    });

    it("delivers one recorded alert to webhook, Telegram and email channels with per-channel results", async () => {
        const ctx = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        const password = "smtp-super-secret";
        await setOpsConfig(ctx.runtime, {
            alerts: {
                webhook: { enabled: true, url: "https://hooks.example/impila", secret: "hook-secret" },
                telegram: { enabled: true, botToken: token, chatId: "-1001234567890" },
                email: {
                    enabled: true,
                    host: "smtp.example.com",
                    port: 587,
                    security: "starttls",
                    username: "alerts@example.com",
                    password,
                    from: "impila@example.com",
                    recipients: ["ops@example.com"],
                    timeoutSeconds: 5,
                    tlsVerify: true,
                },
                thresholds: { ...SAFE_THRESHOLDS },
                cooldownMinutes: 0,
            },
        });
        const senders: Required<OpsAlertSenderOverrides> = {
            webhook: vi.fn(async () => ({ ok: true })),
            telegram: vi.fn(async () => ({ ok: true })),
            email: vi.fn(async () => ({ ok: true })),
        };
        (ctx.runtime as unknown as { alertSenders: OpsAlertSenderOverrides }).alertSenders = senders;
        const event = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "multi-1",
            subject: "demo",
            message: "multi channel",
        });
        expect(senders.webhook).toHaveBeenCalledTimes(1);
        expect(senders.telegram).toHaveBeenCalledTimes(1);
        expect(senders.email).toHaveBeenCalledTimes(1);
        expect(event?.status).toBe("sent");
        expect(event?.attempts).toBe(1);
        expect(event?.error).toBeNull();
        expect(event?.sentAt).toBe(event?.createdAt);
        expect(event?.deliveries).toEqual([
            { channel: "webhook", status: "sent", attempts: 1, error: null, sentAt: event?.createdAt },
            { channel: "telegram", status: "sent", attempts: 1, error: null, sentAt: event?.createdAt },
            { channel: "email", status: "sent", attempts: 1, error: null, sentAt: event?.createdAt },
        ]);
        const serialized = JSON.stringify(event);
        for (const secret of [token, password, "hook-secret"]) {
            expect(serialized).not.toContain(secret);
            expect(ctx.alertEvents.getById(event?.id as number)?.deliveries ?? "").not.toContain(secret);
        }
    });

    it("isolates channel failures, redacts secrets and retries only the failed channel once", async () => {
        const ctx = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        const password = "smtp-super-secret";
        await setOpsConfig(ctx.runtime, {
            alerts: {
                webhook: { enabled: true, url: "https://hooks.example/impila", secret: "hook-secret" },
                telegram: { enabled: true, botToken: token, chatId: "-1001234567890" },
                email: {
                    enabled: true,
                    host: "smtp.example.com",
                    port: 587,
                    security: "starttls",
                    username: "alerts@example.com",
                    password,
                    from: "impila@example.com",
                    recipients: ["ops@example.com"],
                    timeoutSeconds: 5,
                    tlsVerify: true,
                },
                thresholds: { ...SAFE_THRESHOLDS },
                cooldownMinutes: 0,
            },
        });
        let telegramAttempts = 0;
        const senders: Required<OpsAlertSenderOverrides> = {
            webhook: vi.fn(async () => ({ ok: true })),
            telegram: vi.fn(async () => {
                telegramAttempts += 1;
                if (telegramAttempts === 1) {
                    return { ok: false, error: "Telegram failed with token " + token + " password " + password };
                }
                return { ok: true };
            }),
            email: vi.fn(async () => ({ ok: true })),
        };
        (ctx.runtime as unknown as { alertSenders: OpsAlertSenderOverrides }).alertSenders = senders;
        const event = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "multi-retry",
            subject: "demo",
            message: "retry only telegram",
        });
        expect(event?.status).toBe("failed");
        expect(event?.attempts).toBe(1);
        expect(event?.error).toContain("[redacted]");
        expect(event?.error).not.toContain(token);
        expect(event?.error).not.toContain(password);
        expect(event?.deliveries.map((entry) => [entry.channel, entry.status, entry.attempts])).toEqual([
            ["webhook", "sent", 1],
            ["telegram", "failed", 1],
            ["email", "sent", 1],
        ]);
        const firstError = event?.deliveries.find((entry) => entry.channel === "telegram")?.error ?? "";
        expect(firstError).not.toContain(token);
        expect(firstError).not.toContain(password);

        const retryAt = new Date(Date.parse(event?.createdAt as string) + 60_000);
        await runOpsAlertEvaluation(ctx.runtime, retryAt);
        expect(senders.webhook).toHaveBeenCalledTimes(1);
        expect(senders.email).toHaveBeenCalledTimes(1);
        expect(senders.telegram).toHaveBeenCalledTimes(2);
        const sent = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "multi-retry-other",
            subject: "demo",
            message: "no duplicate",
        });
        // The retried event is now sent; a fresh distinct key works too.
        expect(sent?.status).toBe("sent");
        const stored = listAlertEvents(ctx.runtime, { kind: "backup-failed" }).find((entry) => entry.id === event?.id);
        expect(stored?.status).toBe("sent");
        expect(stored?.attempts).toBe(2);
        expect(stored?.deliveries.find((entry) => entry.channel === "telegram")).toMatchObject({
            status: "sent",
            attempts: 2,
            error: null,
        });
        expect(stored?.deliveries.find((entry) => entry.channel === "webhook")).toMatchObject({ attempts: 1 });
    });

    it("stops retrying a channel after three attempts and keeps webhook delivery working", async () => {
        const ctx = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        await setOpsConfig(ctx.runtime, {
            alerts: {
                webhook: { enabled: true, url: "https://hooks.example/impila", secret: "" },
                telegram: { enabled: true, botToken: token, chatId: "-1001234567890" },
                thresholds: { ...SAFE_THRESHOLDS },
                cooldownMinutes: 0,
            },
        });
        const senders: Required<OpsAlertSenderOverrides> = {
            webhook: vi.fn(async () => ({ ok: true })),
            telegram: vi.fn(async () => ({ ok: false, error: "Telegram API returned HTTP 502" })),
            email: vi.fn(async () => ({ ok: true })),
        };
        (ctx.runtime as unknown as { alertSenders: OpsAlertSenderOverrides }).alertSenders = senders;
        const event = await recordOpsAlert(ctx.runtime, {
            kind: "backup-failed",
            dedupeKey: "multi-exhaust",
            subject: "demo",
            message: "exhaust telegram",
        });
        expect(event?.status).toBe("failed");
        const base = Date.parse(event?.createdAt as string);
        await runOpsAlertEvaluation(ctx.runtime, new Date(base + 60_000));
        await runOpsAlertEvaluation(ctx.runtime, new Date(base + 120_000));
        await runOpsAlertEvaluation(ctx.runtime, new Date(base + 180_000));
        expect(senders.webhook).toHaveBeenCalledTimes(1);
        expect(senders.telegram).toHaveBeenCalledTimes(3);
        expect(senders.email).not.toHaveBeenCalled();
        const stored = ctx.alertEvents.getById(event?.id as number);
        expect(stored?.status).toBe("failed");
        expect(stored?.attempts).toBe(3);
    });

    it("tests configured channels individually and together without creating events or leaking secrets", async () => {
        const ctx = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        const password = "smtp-super-secret";
        await setOpsConfig(ctx.runtime, {
            alerts: {
                webhook: { enabled: false, url: "https://hooks.example/impila", secret: "hook-secret" },
                telegram: { enabled: false, botToken: token, chatId: "-1001234567890" },
                email: {
                    enabled: false,
                    host: "smtp.example.com",
                    port: 587,
                    security: "starttls",
                    username: "alerts@example.com",
                    password,
                    from: "impila@example.com",
                    recipients: ["ops@example.com"],
                    timeoutSeconds: 5,
                    tlsVerify: true,
                },
                thresholds: { ...SAFE_THRESHOLDS },
            },
        });
        const senders: Required<OpsAlertSenderOverrides> = {
            webhook: vi.fn(async () => ({ ok: true })),
            telegram: vi.fn(async () => ({ ok: false, error: "Telegram failed for " + token })),
            email: vi.fn(async () => ({ ok: true })),
        };
        (ctx.runtime as unknown as { alertSenders: OpsAlertSenderOverrides }).alertSenders = senders;
        const now = new Date("2026-01-01T00:00:00.000Z");
        const all = await testAlertChannel(ctx.runtime, {}, now);
        expect(all.delivered).toBe(false);
        expect(all.results.map((entry) => entry.channel)).toEqual(["webhook", "telegram", "email"]);
        expect(all.results.find((entry) => entry.channel === "telegram")?.ok).toBe(false);
        expect(all.error).toContain("[redacted]");
        expect(JSON.stringify(all)).not.toContain(token);
        expect(JSON.stringify(all)).not.toContain(password);
        expect(JSON.stringify(all)).not.toContain("hook-secret");
        expect(senders.webhook).toHaveBeenCalledTimes(1);
        expect(senders.telegram).toHaveBeenCalledTimes(1);
        expect(senders.email).toHaveBeenCalledTimes(1);

        const single = await testAlertChannel(ctx.runtime, { channel: "email" }, now);
        expect(single).toEqual({ delivered: true, results: [{ channel: "email", ok: true }] });
        expect(senders.email).toHaveBeenCalledTimes(2);
        expect(senders.webhook).toHaveBeenCalledTimes(1);
        expect(senders.telegram).toHaveBeenCalledTimes(1);
        await expect(testAlertChannel(ctx.runtime, { channel: "sms" }, now)).rejects.toThrow(/webhook, telegram or email/);
        expect(ctx.alertEvents.list()).toEqual([]);

        const empty = await testAlertChannel(makeRuntime().runtime, {}, now);
        expect(empty).toEqual({ delivered: false, results: [], error: "No alert channel configured" });
    });
});
