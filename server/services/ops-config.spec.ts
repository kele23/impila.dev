import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AlertChannelRepository, SettingRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import { AlertChannelService, alertChannelKeyFilePath } from "./alert-channel-store";
import { SettingsService } from "./settings";
import { defaultOpsConfig, getOpsConfig, getOpsConfigPublic, setOpsConfig } from "./ops-config";
import { autoPlacementStateFor } from "./ops-auto-placement-state";
import { autoSleepStatesFor } from "./ops-auto-sleep-state";
import type { OpsConfigPublic } from "./ops-types";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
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

function makeRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-ops-config-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const settings = new SettingsService(new SettingRepository(db));
    const alertChannels = new AlertChannelService(new AlertChannelRepository(db), dir);
    const runtime = { settings, alertChannels } as unknown as Runtime;
    return { runtime, settings, db, dir, alertChannels };
}

function fullInput(): OpsConfigPublic & { alerts: { webhook: { secret?: string } } } {
    return {
        alerts: {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "super-secret", secretSet: true } as unknown as {
                enabled: boolean;
                url: string;
                secretSet: boolean;
            },
            telegram: {
                enabled: true,
                chatId: "-1001234567890",
                messageThreadId: 7,
                botTokenSet: true,
            },
            email: {
                enabled: true,
                host: "smtp.example.com",
                port: 587,
                security: "starttls",
                username: "alerts@example.com",
                from: "impila@example.com",
                recipients: ["ops@example.com"],
                timeoutSeconds: 15,
                tlsVerify: true,
                passwordSet: true,
            },
            thresholds: {
                staleBackupHours: 12,
                storeMinFreeMb: 256,
                diskUsedPercent: 80,
                nodeOffline: false,
                containers: true,
            },
            cooldownMinutes: 15,
        },
        policies: { demo: { mode: "update", preBackup: true, rollback: true, heal: true, autoSleep: true } },
        hygiene: {
            enabled: true,
            pruneDanglingImages: false,
            pruneBuildCache: true,
            pruneOrphanVolumes: true,
            minFreePercent: 20,
            intervalHours: 12,
        },
        logRotation: { enabled: true, maxSize: "20m", maxFiles: 5 },
        updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 5, healCooldownMinutes: 45 },
        selfUpdate: { enabled: true, autoApply: true, preBackup: false, checkIntervalMinutes: 180 },
        placement: {
            enabled: true,
            maxCpuLoadPerCore: 1.5,
            maxMemoryUsedPercent: 70,
            minDiskFreePercent: 20,
            maxStacks: 30,
            maxRunningStacks: 12,
            auto: { enabled: true, intervalMinutes: 30, cooldownMinutes: 120, maxMovesPerRun: 2 },
        },
        autoSleep: { enabled: true, idleMinutes: 120 },
    };
}

function inputWithoutSecret() {
    const full = fullInput();
    return {
        alerts: {
            webhook: { enabled: full.alerts.webhook.enabled, url: full.alerts.webhook.url, secret: "super-secret" },
            telegram: {
                enabled: full.alerts.telegram.enabled,
                chatId: full.alerts.telegram.chatId,
                messageThreadId: full.alerts.telegram.messageThreadId,
                botToken: "123456789:AAHfake-token-value-1234567890abc",
            },
            email: {
                enabled: full.alerts.email.enabled,
                host: full.alerts.email.host,
                port: full.alerts.email.port,
                security: full.alerts.email.security,
                username: full.alerts.email.username,
                from: full.alerts.email.from,
                recipients: full.alerts.email.recipients,
                timeoutSeconds: full.alerts.email.timeoutSeconds,
                tlsVerify: full.alerts.email.tlsVerify,
                password: "smtp-super-secret",
            },
            thresholds: full.alerts.thresholds,
            cooldownMinutes: full.alerts.cooldownMinutes,
        },
        policies: full.policies,
        hygiene: full.hygiene,
        logRotation: full.logRotation,
        updates: full.updates,
        selfUpdate: full.selfUpdate,
        placement: full.placement,
        autoSleep: full.autoSleep,
    };
}

describe("ops config", () => {
    it("clears tracked auto-sleep windows when auto-sleep is disabled", async () => {
        const { runtime } = makeRuntime();
        await setOpsConfig(runtime, { autoSleep: { enabled: true, idleMinutes: 60 } });
        autoSleepStatesFor(runtime).set("app", {
            lastActivityAt: 1,
            lastSampleAt: 1,
            containerNet: new Map([["web-1", 5]]),
            gatewayRequests: 4,
        });
        await setOpsConfig(runtime, { autoSleep: { enabled: false } });
        expect(autoSleepStatesFor(runtime).size).toBe(0);
    });

    it("clears tracked auto-placement cooldowns on disable or placement config change", async () => {
        const { runtime } = makeRuntime();
        await setOpsConfig(runtime, {
            placement: {
                enabled: true,
                auto: { enabled: true, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
            },
        });
        autoPlacementStateFor(runtime).lastMoves.set("app", 123);
        await setOpsConfig(runtime, { alerts: { cooldownMinutes: 30 } });
        expect(autoPlacementStateFor(runtime).lastMoves.get("app")).toBe(123);
        await setOpsConfig(runtime, { placement: { auto: { intervalMinutes: 30 } } });
        expect(autoPlacementStateFor(runtime).lastMoves.size).toBe(0);
        autoPlacementStateFor(runtime).lastMoves.set("app", 456);
        await setOpsConfig(runtime, { placement: { auto: { enabled: false } } });
        expect(autoPlacementStateFor(runtime).lastMoves.size).toBe(0);
        autoPlacementStateFor(runtime).lastMoves.set("app", 789);
        await setOpsConfig(runtime, { placement: { enabled: false } });
        expect(autoPlacementStateFor(runtime).lastMoves.size).toBe(0);
    });

    it("preserves a stored autoSleep opt-in when a policy payload omits the field", async () => {
        const { runtime } = makeRuntime();
        await setOpsConfig(runtime, {
            policies: { demo: { mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: true } },
        });
        const legacy = await setOpsConfig(runtime, {
            policies: { demo: { mode: "notify", preBackup: true, rollback: true, heal: false } },
        });
        expect(legacy.policies.demo.autoSleep).toBe(true);
        const cleared = await setOpsConfig(runtime, {
            policies: { demo: { mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: false } },
        });
        expect(cleared.policies.demo.autoSleep).toBe(false);
        const fresh = await setOpsConfig(runtime, {
            policies: { other: { mode: "notify", preBackup: true, rollback: true, heal: false } },
        });
        expect(fresh.policies.other.autoSleep).toBe(false);
    });

    it("returns documented defaults and deep-merges partial stored values", async () => {
        const { runtime, settings } = makeRuntime();
        expect(defaultOpsConfig()).toEqual({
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
                enabled: false,
                maxCpuLoadPerCore: 0.85,
                maxMemoryUsedPercent: 85,
                minDiskFreePercent: 15,
                maxStacks: 50,
                maxRunningStacks: 25,
                auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
            },
            autoSleep: { enabled: false, idleMinutes: 60 },
        });
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());

        await settings.set(
            "ops",
            {
                alerts: { thresholds: { staleBackupHours: 6 }, cooldownMinutes: 5 },
                policies: { demo: { mode: "notify", preBackup: false, rollback: true, heal: true } },
                hygiene: { enabled: true, minFreePercent: 30 },
                updates: { verifyDelaySeconds: 3 },
                selfUpdate: { enabled: true, checkIntervalMinutes: 30 },
            },
            "ops",
        );
        const config = await getOpsConfig(runtime);
        expect(config.alerts.thresholds).toEqual({
            staleBackupHours: 6,
            storeMinFreeMb: 1024,
            diskUsedPercent: 90,
            nodeOffline: true,
            containers: true,
        });
        expect(config.alerts.cooldownMinutes).toBe(5);
        expect(config.alerts.webhook).toEqual({ enabled: false, url: "", secret: "" });
        expect(config.policies.demo).toEqual({ mode: "notify", preBackup: false, rollback: true, heal: true, autoSleep: false });
        expect(config.hygiene).toEqual({
            enabled: true,
            pruneDanglingImages: true,
            pruneBuildCache: true,
            pruneOrphanVolumes: false,
            minFreePercent: 30,
            intervalHours: 24,
        });
        expect(config.updates).toEqual({ checkIntervalMinutes: 360, verifyDelaySeconds: 3, healCooldownMinutes: 30 });
        expect(config.selfUpdate).toEqual({ enabled: true, autoApply: false, preBackup: true, checkIntervalMinutes: 30 });
        expect(config.placement).toEqual({
            enabled: false,
            maxCpuLoadPerCore: 0.85,
            maxMemoryUsedPercent: 85,
            minDiskFreePercent: 15,
            maxStacks: 50,
            maxRunningStacks: 25,
            auto: { enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 },
        });
        expect(config.autoSleep).toEqual({ enabled: false, idleMinutes: 60 });
    });

    it("falls back to defaults for corrupt stored values", async () => {
        const { runtime, settings } = makeRuntime();
        await settings.set("ops", { alerts: { webhook: { enabled: "yes", url: 42 }, thresholds: { diskUsedPercent: 150 } } }, "ops");
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());

        await settings.set("ops", "not json at all", "ops");
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());

        await settings.set(
            "ops",
            {
                alerts: { cooldownMinutes: -5 },
                policies: { "bad name": { mode: "off" }, demo: { mode: "bogus", preBackup: true, rollback: true, heal: false } },
                hygiene: { minFreePercent: 200 },
                logRotation: { enabled: "yes", maxSize: "giant", maxFiles: 0 },
                updates: { checkIntervalMinutes: 0, verifyDelaySeconds: -1, healCooldownMinutes: "x" },
                selfUpdate: { enabled: "yes", autoApply: 1, checkIntervalMinutes: 0 },
                placement: {
                    maxStacks: 2_000_000,
                    maxRunningStacks: 2_000_000,
                    auto: { enabled: "yes", intervalMinutes: 0, cooldownMinutes: -1, maxMovesPerRun: 99 },
                },
                autoSleep: { enabled: "yes", idleMinutes: 2 },
            },
            "ops",
        );
        const config = await getOpsConfig(runtime);
        expect(config.alerts.cooldownMinutes).toBe(360);
        expect(config.policies["bad name"]).toBeUndefined();
        expect(config.policies.demo).toEqual({ mode: "notify", preBackup: true, rollback: true, heal: false, autoSleep: false });
        expect(config.hygiene.minFreePercent).toBe(15);
        expect(config.logRotation).toEqual({ enabled: false, maxSize: "10m", maxFiles: 3 });
        expect(config.updates).toEqual({ checkIntervalMinutes: 360, verifyDelaySeconds: 10, healCooldownMinutes: 30 });
        expect(config.selfUpdate).toEqual({ enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 });
        expect(config.placement.maxStacks).toBe(50);
        expect(config.placement.maxRunningStacks).toBe(25);
        expect(config.placement.auto).toEqual({ enabled: false, intervalMinutes: 15, cooldownMinutes: 60, maxMovesPerRun: 1 });
        expect(config.autoSleep).toEqual({ enabled: false, idleMinutes: 60 });

        await settings.set("ops", { placement: { maxStacks: 1_000_000, maxRunningStacks: 1_000_000 } }, "ops");
        const capped = await getOpsConfig(runtime);
        expect(capped.placement.maxStacks).toBe(1_000_000);
        expect(capped.placement.maxRunningStacks).toBe(1_000_000);
        await settings.set(
            "ops",
            { placement: { auto: { enabled: true, intervalMinutes: 1_440, cooldownMinutes: 10_080, maxMovesPerRun: 10 } } },
            "ops",
        );
        expect((await getOpsConfig(runtime)).placement.auto).toEqual({
            enabled: true,
            intervalMinutes: 1_440,
            cooldownMinutes: 10_080,
            maxMovesPerRun: 10,
        });
    });

    it("saves validated config, masks the secret and preserves or clears it explicitly", async () => {
        const { runtime } = makeRuntime();
        const input = inputWithoutSecret();
        const saved = await setOpsConfig(runtime, input);
        expect(saved.alerts.webhook).toEqual({ enabled: true, url: "https://hooks.example/impila", secretSet: true });
        expect(saved.alerts.thresholds).toEqual(input.alerts.thresholds);
        expect(saved.policies).toEqual(input.policies);
        expect(saved.hygiene).toEqual(input.hygiene);
        expect(saved.logRotation).toEqual(input.logRotation);
        expect(saved.updates).toEqual(input.updates);
        expect(saved.selfUpdate).toEqual(input.selfUpdate);
        expect(saved.placement).toEqual(input.placement);
        expect(saved.autoSleep).toEqual(input.autoSleep);
        expect("secret" in saved.alerts.webhook).toBe(false);
        expect(JSON.stringify(saved)).not.toContain("super-secret");

        const internal = await getOpsConfig(runtime);
        expect(internal.alerts.webhook.secret).toBe("super-secret");
        const publicConfig = await getOpsConfigPublic(runtime);
        expect(publicConfig.alerts.webhook.secretSet).toBe(true);
        expect(JSON.stringify(publicConfig)).not.toContain("super-secret");

        // A public config (with secretSet and no secret) can be saved back without changing the secret.
        const roundTripped = await setOpsConfig(runtime, publicConfig);
        expect(roundTripped.alerts.webhook.secretSet).toBe(true);
        expect((await getOpsConfig(runtime)).alerts.webhook.secret).toBe("super-secret");

        // Omitting secret keeps the stored one.
        const kept = await setOpsConfig(runtime, {
            alerts: {
                webhook: { enabled: true, url: "http://hooks.example/new" },
            },
        });
        expect(kept.alerts.webhook).toEqual({ enabled: true, url: "http://hooks.example/new", secretSet: true });
        expect((await getOpsConfig(runtime)).alerts.webhook.secret).toBe("super-secret");
        expect((await getOpsConfig(runtime)).policies).toEqual(input.policies);

        // Empty string clears the secret.
        const cleared = await setOpsConfig(runtime, {
            alerts: { webhook: { enabled: false, url: "", secret: "" } },
        });
        expect(cleared.alerts.webhook).toEqual({ enabled: false, url: "", secretSet: false });
        expect((await getOpsConfig(runtime)).alerts.webhook.secret).toBe("");
        // Disabled webhooks may keep a non-http url; enabling requires http/https.
        await setOpsConfig(runtime, { alerts: { webhook: { enabled: false, url: "not-a-url" } } });
        await expect(setOpsConfig(runtime, { alerts: { webhook: { enabled: true } } })).rejects.toThrow(/http or https/);
    });

    it("stores Telegram and email secrets encrypted, masks them and preserves or clears them", async () => {
        const { runtime, db, dir, alertChannels } = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        const password = "smtp-super-secret";
        const hookSecret = "hook-super-secret";
        const saved = await setOpsConfig(runtime, {
            alerts: {
                webhook: { enabled: true, url: "https://hooks.example/impila", secret: hookSecret },
                telegram: { enabled: true, botToken: token, chatId: "-1001234567890", messageThreadId: 7 },
                email: {
                    enabled: true,
                    host: "smtp.example.com",
                    port: 587,
                    security: "starttls",
                    username: "alerts@example.com",
                    password,
                    from: "impila@example.com",
                    recipients: ["ops@example.com"],
                    timeoutSeconds: 15,
                    tlsVerify: true,
                },
            },
        });
        expect(saved.alerts.telegram).toEqual({
            enabled: true,
            chatId: "-1001234567890",
            messageThreadId: 7,
            botTokenSet: true,
        });
        expect(saved.alerts.email).toMatchObject({
            enabled: true,
            host: "smtp.example.com",
            passwordSet: true,
        });
        for (const secret of [token, password, hookSecret]) {
            expect(JSON.stringify(saved)).not.toContain(secret);
        }
        const rawSettings = db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'ops'")?.value ?? "";
        for (const secret of [token, password, hookSecret]) {
            expect(rawSettings).not.toContain(secret);
        }
        const rows = db.all<{ channel: string; config: string; secret: Uint8Array | null }>("SELECT * FROM ops_alert_channel");
        expect(rows.map((row) => row.channel).sort()).toEqual(["email", "telegram", "webhook"]);
        for (const row of rows) {
            expect(row.secret).toBeInstanceOf(Uint8Array);
            const raw = row.config + Buffer.from(row.secret ?? new Uint8Array()).toString("base64");
            for (const secret of [token, password, hookSecret]) {
                expect(raw).not.toContain(secret);
            }
        }
        if (process.platform !== "win32") {
            expect(fs.statSync(alertChannelKeyFilePath(dir)).mode & 0o777).toBe(0o600);
        }
        const internal = await getOpsConfig(runtime);
        expect(internal.alerts.webhook.secret).toBe(hookSecret);
        expect(internal.alerts.telegram.botToken).toBe(token);
        expect(internal.alerts.email.password).toBe(password);

        // Omitted secrets are preserved while other fields change.
        const updated = await setOpsConfig(runtime, {
            alerts: {
                telegram: { enabled: true, chatId: "@my_alerts_channel" },
                email: { enabled: true, host: "smtp2.example.com" },
            },
        });
        expect(updated.alerts.telegram).toMatchObject({ chatId: "@my_alerts_channel", botTokenSet: true });
        expect(updated.alerts.email).toMatchObject({ host: "smtp2.example.com", passwordSet: true });
        expect((await getOpsConfig(runtime)).alerts.telegram.botToken).toBe(token);
        expect((await getOpsConfig(runtime)).alerts.email.password).toBe(password);

        // A fetched public config can be saved back without dropping secrets.
        const publicConfig = await getOpsConfigPublic(runtime);
        const roundTripped = await setOpsConfig(runtime, publicConfig);
        expect(roundTripped.alerts.telegram.botTokenSet).toBe(true);
        expect(roundTripped.alerts.email.passwordSet).toBe(true);
        expect((await getOpsConfig(runtime)).alerts.telegram.botToken).toBe(token);
        expect((await getOpsConfig(runtime)).alerts.email.password).toBe(password);

        // Explicit empty strings clear the stored secrets.
        const cleared = await setOpsConfig(runtime, {
            alerts: {
                webhook: { enabled: false, url: "", secret: "" },
                telegram: { enabled: false, botToken: "" },
                email: { enabled: false, password: "" },
            },
        });
        expect(cleared.alerts.webhook.secretSet).toBe(false);
        expect(cleared.alerts.telegram.botTokenSet).toBe(false);
        expect(cleared.alerts.email.passwordSet).toBe(false);
        expect(alertChannels.hasEncryptedSecret("webhook")).toBe(false);
        expect(alertChannels.hasEncryptedSecret("telegram")).toBe(false);
        expect(alertChannels.hasEncryptedSecret("email")).toBe(false);
        const clearedInternal = await getOpsConfig(runtime);
        expect(clearedInternal.alerts.webhook.secret).toBe("");
        expect(clearedInternal.alerts.telegram.botToken).toBe("");
        expect(clearedInternal.alerts.email.password).toBe("");
    });

    it("migrates a legacy plaintext webhook secret into encrypted storage", async () => {
        const { runtime, db, settings } = makeRuntime();
        await settings.set(
            "ops",
            { alerts: { webhook: { enabled: true, url: "https://hooks.example/impila", secret: "legacy-plain-secret" } } },
            "ops",
        );
        const config = await getOpsConfig(runtime);
        expect(config.alerts.webhook.secret).toBe("legacy-plain-secret");
        const rawSettings = db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'ops'")?.value ?? "";
        expect(rawSettings).not.toContain("legacy-plain-secret");
        const row = db.get<{ secret: Uint8Array | null }>("SELECT secret FROM ops_alert_channel WHERE channel = 'webhook'");
        expect(row?.secret).toBeInstanceOf(Uint8Array);
        expect(Buffer.from(row?.secret ?? new Uint8Array()).toString("utf8")).not.toContain("legacy-plain-secret");
        expect((await getOpsConfig(runtime)).alerts.webhook.secret).toBe("legacy-plain-secret");
        expect((await getOpsConfigPublic(runtime)).alerts.webhook.secretSet).toBe(true);
    });

    it("fails closed when the key file is missing and treats corrupt channel secrets as unset", async () => {
        const { runtime, db, dir, settings } = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        await setOpsConfig(runtime, {
            alerts: { telegram: { enabled: true, botToken: token, chatId: "-1001234567890" } },
        });
        const keyPath = alertChannelKeyFilePath(dir);
        const savedKey = fs.readFileSync(keyPath);
        fs.rmSync(keyPath);
        const missingRuntime = {
            settings,
            alertChannels: new AlertChannelService(new AlertChannelRepository(db), dir),
        } as unknown as Runtime;
        await expect(getOpsConfig(missingRuntime)).rejects.toThrow(/key file is missing/i);
        fs.writeFileSync(keyPath, savedKey, { mode: 0o600 });
        const recovered = await getOpsConfig(missingRuntime);
        expect(recovered.alerts.telegram.botToken).toBe(token);

        db.run("UPDATE ops_alert_channel SET secret = ? WHERE channel = ?", [new Uint8Array(Buffer.from("corrupt")), "telegram"]);
        const corruptRuntime = {
            settings,
            alertChannels: new AlertChannelService(new AlertChannelRepository(db), dir),
        } as unknown as Runtime;
        const corrupt = await getOpsConfig(corruptRuntime);
        expect(corrupt.alerts.telegram.botToken).toBe("");
        expect((await getOpsConfigPublic(corruptRuntime)).alerts.telegram.botTokenSet).toBe(false);
    });

    it("keeps the legacy webhook secret in settings when encrypted migration fails", async () => {
        const { settings, db } = makeRuntime();
        await settings.set(
            "ops",
            {
                alerts: {
                    webhook: { enabled: true, url: "https://hooks.example/impila", secret: "legacy-keep-secret" },
                    thresholds: { staleBackupHours: 48 },
                },
            },
            "ops",
        );
        const failingChannels = {
            list: () => [],
            hasEncryptedSecret: () => false,
            get: () => null,
            set: () => {
                throw new Error("key file cannot be created");
            },
        } as unknown as AlertChannelService;
        const runtime = { settings, alertChannels: failingChannels } as unknown as Runtime;
        const loaded = await getOpsConfig(runtime);
        expect(loaded.alerts.webhook.secret).toBe("legacy-keep-secret");
        // An unrelated save must not scrub the plaintext secret while it is not
        // stored encrypted yet.
        await setOpsConfig(runtime, { alerts: { thresholds: { staleBackupHours: 12 } } });
        const rawSettings = db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'ops'")?.value ?? "";
        expect(rawSettings).toContain("legacy-keep-secret");
        expect((await getOpsConfig(runtime)).alerts.webhook.secret).toBe("legacy-keep-secret");
        expect((await getOpsConfigPublic(runtime)).alerts.webhook.secretSet).toBe(true);
    });

    it("validates Telegram and email channel fields, ranges and limits", async () => {
        const { runtime } = makeRuntime();
        const token = "123456789:AAHfake-token-value-1234567890abc";
        const invalidInputs: Array<{ input: unknown; error: RegExp }> = [
            { input: { alerts: { telegram: { enabled: true } } }, error: /botToken is required/ },
            { input: { alerts: { telegram: { enabled: "yes" } } }, error: /enabled must be a boolean/ },
            { input: { alerts: { telegram: { botTokenSet: "yes" } } }, error: /botTokenSet must be a boolean/ },
            { input: { alerts: { telegram: { botToken: "bad token" } } }, error: /valid Telegram bot token/ },
            { input: { alerts: { telegram: { botToken: "x".repeat(513) } } }, error: /at most 512/ },
            { input: { alerts: { telegram: { chatId: "bad chat" } } }, error: /numeric chat id/ },
            { input: { alerts: { telegram: { chatId: "@bad" } } }, error: /numeric chat id/ },
            { input: { alerts: { telegram: { messageThreadId: 0 } } }, error: /at least 1/ },
            { input: { alerts: { telegram: { messageThreadId: "x" } } }, error: /must be a number/ },
            { input: { alerts: { telegram: { unknown: true } } }, error: /Unknown alerts.telegram field/ },
            { input: { alerts: { telegram: { enabled: true, botToken: token } } }, error: /chatId is required/ },
            { input: { alerts: { email: { enabled: true } } }, error: /host is required/ },
            { input: { alerts: { email: { enabled: "yes" } } }, error: /enabled must be a boolean/ },
            { input: { alerts: { email: { passwordSet: "yes" } } }, error: /passwordSet must be a boolean/ },
            { input: { alerts: { email: { host: "bad host" } } }, error: /valid hostname/ },
            { input: { alerts: { email: { port: 0 } } }, error: /1 to 65535/ },
            { input: { alerts: { email: { port: 70000 } } }, error: /1 to 65535/ },
            { input: { alerts: { email: { port: 587.5 } } }, error: /1 to 65535/ },
            { input: { alerts: { email: { security: "ssl" } } }, error: /starttls, tls or none/ },
            { input: { alerts: { email: { username: "a\r\nb" } } }, error: /username must be/ },
            { input: { alerts: { email: { username: "x".repeat(256) } } }, error: /at most 255/ },
            { input: { alerts: { email: { password: "a\nb" } } }, error: /password must be/ },
            { input: { alerts: { email: { password: "x".repeat(1025) } } }, error: /at most 1024/ },
            { input: { alerts: { email: { from: "bad" } } }, error: /from must be a valid email/ },
            { input: { alerts: { email: { recipients: ["bad"] } } }, error: /valid email addresses/ },
            { input: { alerts: { email: { recipients: ["a@example.com", 5] } } }, error: /list of email addresses/ },
            { input: { alerts: { email: { recipients: 5 } } }, error: /list of email addresses/ },
            {
                input: { alerts: { email: { recipients: Array.from({ length: 21 }, (_, index) => "u" + index + "@example.com") } } },
                error: /at most 20/,
            },
            { input: { alerts: { email: { timeoutSeconds: 0 } } }, error: /at least 1/ },
            { input: { alerts: { email: { timeoutSeconds: 61 } } }, error: /at most 60/ },
            { input: { alerts: { email: { timeoutSeconds: "15" } } }, error: /must be a number/ },
            { input: { alerts: { email: { tlsVerify: "yes" } } }, error: /tlsVerify must be a boolean/ },
            { input: { alerts: { email: { unknown: 1 } } }, error: /Unknown alerts.email field/ },
            {
                input: {
                    alerts: {
                        email: {
                            enabled: true,
                            host: "smtp.example.com",
                            from: "impila@example.com",
                            recipients: ["ops@example.com"],
                            username: "alerts@example.com",
                        },
                    },
                },
                error: /password is required when a username is set/,
            },
            {
                input: {
                    alerts: {
                        email: { enabled: true, host: "smtp.example.com", from: "impila@example.com", recipients: [] },
                    },
                },
                error: /requires at least one address/,
            },
        ];
        for (const testCase of invalidInputs) {
            await expect(setOpsConfig(runtime, testCase.input), JSON.stringify(testCase.input)).rejects.toThrow(testCase.error);
        }
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());
    });

    it("strictly validates types, ranges, policy keys and unknown fields", async () => {
        const { runtime } = makeRuntime();
        const invalidInputs: Array<{ input: unknown; error: RegExp }> = [
            { input: null, error: /object/ },
            { input: [], error: /object/ },
            { input: { nope: true }, error: /Unknown config field/ },
            { input: { alerts: "bad" }, error: /alerts must be an object/ },
            { input: { alerts: { webhook: { enabled: "yes" } } }, error: /enabled must be a boolean/ },
            { input: { alerts: { webhook: { enabled: true, url: "ftp://example.com" } } }, error: /http or https/ },
            { input: { alerts: { webhook: { enabled: true, url: "" } } }, error: /http or https/ },
            { input: { alerts: { webhook: { enabled: true, url: "not-a-url" } } }, error: /http or https/ },
            { input: { alerts: { webhook: { url: 5 } } }, error: /url must be a string/ },
            { input: { alerts: { webhook: { secret: 5 } } }, error: /secret must be a string/ },
            { input: { alerts: { webhook: { enabled: false, extra: 1 } } }, error: /Unknown alerts.webhook field/ },
            { input: { alerts: { thresholds: { staleBackupHours: 0 } } }, error: /greater than 0/ },
            { input: { alerts: { thresholds: { staleBackupHours: "24" } } }, error: /must be a number/ },
            { input: { alerts: { thresholds: { storeMinFreeMb: -1 } } }, error: /at least 0/ },
            { input: { alerts: { thresholds: { diskUsedPercent: 101 } } }, error: /at most 100/ },
            { input: { alerts: { thresholds: { nodeOffline: 1 } } }, error: /must be a boolean/ },
            { input: { alerts: { cooldownMinutes: -1 } }, error: /at least 0/ },
            { input: { policies: [] }, error: /policies must be an object/ },
            {
                input: { policies: { "../evil": { mode: "off", preBackup: true, rollback: true, heal: false } } },
                error: /Invalid stack name/,
            },
            {
                input: { policies: { demo: { mode: "sometimes", preBackup: true, rollback: true, heal: false } } },
                error: /off, notify or update/,
            },
            { input: { policies: { demo: { mode: "off", preBackup: true, rollback: true } } }, error: /\.heal is required/ },
            {
                input: { policies: { demo: { mode: "off", preBackup: "yes", rollback: true, heal: false } } },
                error: /preBackup must be a boolean/,
            },
            {
                input: { policies: { demo: { mode: "off", preBackup: true, rollback: true, heal: false, autoSleep: "yes" } } },
                error: /autoSleep must be a boolean/,
            },
            { input: { hygiene: { minFreePercent: 101 } }, error: /at most 100/ },
            { input: { hygiene: { intervalHours: 0 } }, error: /greater than 0/ },
            { input: { hygiene: { pruneBuildCache: "no" } }, error: /must be a boolean/ },
            { input: { hygiene: { unknown: true } }, error: /Unknown hygiene field/ },
            { input: { logRotation: "bad" }, error: /logRotation must be an object/ },
            { input: { logRotation: { enabled: "yes" } }, error: /logRotation\.enabled must be a boolean/ },
            { input: { logRotation: { maxSize: 10 } }, error: /logRotation\.maxSize must be a string/ },
            { input: { logRotation: { maxSize: "10" } }, error: /Docker size from 1m to 100g/ },
            { input: { logRotation: { maxSize: "999k" } }, error: /Docker size from 1m to 100g/ },
            { input: { logRotation: { maxSize: "101g" } }, error: /Docker size from 1m to 100g/ },
            { input: { logRotation: { maxFiles: 0 } }, error: /at least 1/ },
            { input: { logRotation: { maxFiles: 51 } }, error: /at most 50/ },
            { input: { logRotation: { maxFiles: 1.5 } }, error: /must be an integer/ },
            { input: { logRotation: { extra: true } }, error: /Unknown logRotation field/ },
            { input: { updates: { checkIntervalMinutes: 0 } }, error: /greater than 0/ },
            { input: { updates: { verifyDelaySeconds: -1 } }, error: /at least 0/ },
            { input: { updates: { healCooldownMinutes: "5" } }, error: /must be a number/ },
            { input: { updates: { other: 1 } }, error: /Unknown updates field/ },
            { input: { selfUpdate: { enabled: "yes" } }, error: /enabled must be a boolean/ },
            { input: { selfUpdate: { preBackup: "yes" } }, error: /preBackup must be a boolean/ },
            { input: { selfUpdate: { checkIntervalMinutes: 4 } }, error: /at least 5/ },
            { input: { selfUpdate: { checkIntervalMinutes: "60" } }, error: /must be a number/ },
            { input: { selfUpdate: { other: true } }, error: /Unknown selfUpdate field/ },
            { input: { placement: "bad" }, error: /placement must be an object/ },
            { input: { placement: { enabled: "yes" } }, error: /placement\.enabled must be a boolean/ },
            { input: { placement: { maxCpuLoadPerCore: 0 } }, error: /greater than 0/ },
            { input: { placement: { maxCpuLoadPerCore: 101 } }, error: /at most 100/ },
            { input: { placement: { maxMemoryUsedPercent: 101 } }, error: /at most 100/ },
            { input: { placement: { minDiskFreePercent: -1 } }, error: /at least 0/ },
            { input: { placement: { maxStacks: 0 } }, error: /at least 1/ },
            { input: { placement: { maxStacks: 2.5 } }, error: /must be an integer/ },
            { input: { placement: { maxRunningStacks: -1 } }, error: /at least 0/ },
            { input: { placement: { extra: true } }, error: /Unknown placement field/ },
            { input: { placement: { auto: "bad" } }, error: /placement\.auto must be an object/ },
            { input: { placement: { auto: { enabled: "yes" } } }, error: /placement\.auto\.enabled must be a boolean/ },
            { input: { placement: { auto: { intervalMinutes: 4 } } }, error: /at least 5/ },
            { input: { placement: { auto: { intervalMinutes: 1_441 } } }, error: /at most 1440/ },
            { input: { placement: { auto: { intervalMinutes: 30.5 } } }, error: /must be an integer/ },
            { input: { placement: { auto: { cooldownMinutes: 4 } } }, error: /at least 5/ },
            { input: { placement: { auto: { cooldownMinutes: 10_081 } } }, error: /at most 10080/ },
            { input: { placement: { auto: { maxMovesPerRun: 0 } } }, error: /at least 1/ },
            { input: { placement: { auto: { maxMovesPerRun: 11 } } }, error: /at most 10/ },
            { input: { placement: { auto: { extra: true } } }, error: /Unknown placement\.auto field/ },
            { input: { autoSleep: "bad" }, error: /autoSleep must be an object/ },
            { input: { autoSleep: { enabled: "yes" } }, error: /autoSleep\.enabled must be a boolean/ },
            { input: { autoSleep: { idleMinutes: 4 } }, error: /at least 5/ },
            { input: { autoSleep: { idleMinutes: 10081 } }, error: /at most 10080/ },
            { input: { autoSleep: { idleMinutes: 30.5 } }, error: /must be an integer/ },
            { input: { autoSleep: { idleMinutes: "60" } }, error: /must be a number/ },
            { input: { autoSleep: { extra: true } }, error: /Unknown autoSleep field/ },
        ];
        for (const testCase of invalidInputs) {
            await expect(setOpsConfig(runtime, testCase.input), JSON.stringify(testCase.input)).rejects.toThrow(testCase.error);
        }
        // None of the invalid writes changed the stored defaults.
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());
    });
});
