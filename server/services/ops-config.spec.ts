import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { SettingRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import { SettingsService } from "./settings";
import { defaultOpsConfig, getOpsConfig, getOpsConfigPublic, setOpsConfig } from "./ops-config";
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
    const runtime = { settings } as unknown as Runtime;
    return { runtime, settings, db };
}

function fullInput(): OpsConfigPublic & { alerts: { webhook: { secret?: string } } } {
    return {
        alerts: {
            webhook: { enabled: true, url: "https://hooks.example/impila", secret: "super-secret", secretSet: true } as unknown as {
                enabled: boolean;
                url: string;
                secretSet: boolean;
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
        policies: { demo: { mode: "update", preBackup: true, rollback: true, heal: true } },
        hygiene: {
            enabled: true,
            pruneDanglingImages: false,
            pruneBuildCache: true,
            pruneOrphanVolumes: true,
            minFreePercent: 20,
            intervalHours: 12,
        },
        updates: { checkIntervalMinutes: 60, verifyDelaySeconds: 5, healCooldownMinutes: 45 },
        selfUpdate: { enabled: true, autoApply: true, preBackup: false, checkIntervalMinutes: 180 },
        placement: {
            enabled: true,
            maxCpuLoadPerCore: 1.5,
            maxMemoryUsedPercent: 70,
            minDiskFreePercent: 20,
            maxStacks: 30,
            maxRunningStacks: 12,
        },
    };
}

function inputWithoutSecret() {
    const full = fullInput();
    return {
        alerts: {
            webhook: { enabled: full.alerts.webhook.enabled, url: full.alerts.webhook.url, secret: "super-secret" },
            thresholds: full.alerts.thresholds,
            cooldownMinutes: full.alerts.cooldownMinutes,
        },
        policies: full.policies,
        hygiene: full.hygiene,
        updates: full.updates,
        selfUpdate: full.selfUpdate,
        placement: full.placement,
    };
}

describe("ops config", () => {
    it("returns documented defaults and deep-merges partial stored values", async () => {
        const { runtime, settings } = makeRuntime();
        expect(defaultOpsConfig()).toEqual({
            alerts: {
                webhook: { enabled: false, url: "", secret: "" },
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
            updates: { checkIntervalMinutes: 360, verifyDelaySeconds: 10, healCooldownMinutes: 30 },
            selfUpdate: { enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 },
            placement: {
                enabled: false,
                maxCpuLoadPerCore: 0.85,
                maxMemoryUsedPercent: 85,
                minDiskFreePercent: 15,
                maxStacks: 50,
                maxRunningStacks: 25,
            },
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
        expect(config.policies.demo).toEqual({ mode: "notify", preBackup: false, rollback: true, heal: true });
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
        });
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
                updates: { checkIntervalMinutes: 0, verifyDelaySeconds: -1, healCooldownMinutes: "x" },
                selfUpdate: { enabled: "yes", autoApply: 1, checkIntervalMinutes: 0 },
                placement: { maxStacks: 2_000_000, maxRunningStacks: 2_000_000 },
            },
            "ops",
        );
        const config = await getOpsConfig(runtime);
        expect(config.alerts.cooldownMinutes).toBe(360);
        expect(config.policies["bad name"]).toBeUndefined();
        expect(config.policies.demo).toEqual({ mode: "notify", preBackup: true, rollback: true, heal: false });
        expect(config.hygiene.minFreePercent).toBe(15);
        expect(config.updates).toEqual({ checkIntervalMinutes: 360, verifyDelaySeconds: 10, healCooldownMinutes: 30 });
        expect(config.selfUpdate).toEqual({ enabled: false, autoApply: false, preBackup: true, checkIntervalMinutes: 1440 });
        expect(config.placement.maxStacks).toBe(50);
        expect(config.placement.maxRunningStacks).toBe(25);

        await settings.set("ops", { placement: { maxStacks: 1_000_000, maxRunningStacks: 1_000_000 } }, "ops");
        const capped = await getOpsConfig(runtime);
        expect(capped.placement.maxStacks).toBe(1_000_000);
        expect(capped.placement.maxRunningStacks).toBe(1_000_000);
    });

    it("saves validated config, masks the secret and preserves or clears it explicitly", async () => {
        const { runtime } = makeRuntime();
        const input = inputWithoutSecret();
        const saved = await setOpsConfig(runtime, input);
        expect(saved.alerts.webhook).toEqual({ enabled: true, url: "https://hooks.example/impila", secretSet: true });
        expect(saved.alerts.thresholds).toEqual(input.alerts.thresholds);
        expect(saved.policies).toEqual(input.policies);
        expect(saved.hygiene).toEqual(input.hygiene);
        expect(saved.updates).toEqual(input.updates);
        expect(saved.selfUpdate).toEqual(input.selfUpdate);
        expect(saved.placement).toEqual(input.placement);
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
            { input: { hygiene: { minFreePercent: 101 } }, error: /at most 100/ },
            { input: { hygiene: { intervalHours: 0 } }, error: /greater than 0/ },
            { input: { hygiene: { pruneBuildCache: "no" } }, error: /must be a boolean/ },
            { input: { hygiene: { unknown: true } }, error: /Unknown hygiene field/ },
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
        ];
        for (const testCase of invalidInputs) {
            await expect(setOpsConfig(runtime, testCase.input), JSON.stringify(testCase.input)).rejects.toThrow(testCase.error);
        }
        // None of the invalid writes changed the stored defaults.
        expect(await getOpsConfig(runtime)).toEqual(defaultOpsConfig());
    });
});
