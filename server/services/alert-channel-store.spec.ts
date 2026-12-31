import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, statSync, chmodSync, rmSync } from "node:fs";
import { Database } from "../db/database";
import { AlertChannelRepository } from "../db/repositories";
import {
    ALERT_CHANNEL_KEY_FILE_MODE,
    AlertChannelDecryptError,
    AlertChannelEncryptionError,
    AlertChannelService,
    alertChannelKeyFilePath,
    decryptAlertChannelSecret,
    encryptAlertChannelSecret,
    hasAlertChannelSecretMagic,
} from "./alert-channel-store";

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
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-alert-channels-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const repo = new AlertChannelRepository(db);
    const service = new AlertChannelService(repo, dir);
    return { dir, db, repo, service };
}

describe("alert channel encryption envelope", () => {
    it("encrypts with AES-256-GCM bound to the channel and rejects tampering", () => {
        const key = randomBytes(32);
        const secret = JSON.stringify({ botToken: "123456789:AAHsuper-secret-token" });
        const encrypted = encryptAlertChannelSecret(key, "telegram", secret);
        expect(hasAlertChannelSecretMagic(encrypted)).toBe(true);
        expect(encrypted.toString("utf8")).not.toContain("super-secret-token");
        expect(decryptAlertChannelSecret(key, "telegram", encrypted)).toBe(secret);
        // Channel name is authenticated as AAD, so ciphertext cannot move between channels.
        expect(() => decryptAlertChannelSecret(key, "email", encrypted)).toThrow(AlertChannelDecryptError);
        expect(() => decryptAlertChannelSecret(randomBytes(32), "telegram", encrypted)).toThrow(AlertChannelDecryptError);
        expect(() => decryptAlertChannelSecret(key, "telegram", encrypted.subarray(0, 12))).toThrow(AlertChannelDecryptError);
        const tampered = Buffer.from(encrypted);
        tampered[tampered.length - 1] ^= 0xff;
        expect(() => decryptAlertChannelSecret(key, "telegram", tampered)).toThrow(AlertChannelDecryptError);
        expect(() => decryptAlertChannelSecret(key, "telegram", Buffer.from("plaintext"))).toThrow(AlertChannelDecryptError);
        expect(() => encryptAlertChannelSecret(randomBytes(16), "telegram", secret)).toThrow(AlertChannelEncryptionError);
        // Nonces are random so the same secret produces different ciphertext.
        expect(encryptAlertChannelSecret(key, "telegram", secret).equals(encrypted)).toBe(false);
    });
});

describe("alert channel store", () => {
    it("stores encrypted secrets with a 0600 key file, preserves omitted secrets and clears explicitly", () => {
        const { dir, repo, service } = makeStore();
        const keyPath = alertChannelKeyFilePath(dir);
        expect(fs.existsSync(keyPath)).toBe(false);
        service.set(
            "telegram",
            { enabled: true, chatId: "-100123", messageThreadId: null },
            JSON.stringify({ botToken: "123456789:AAHsuper-secret-token" }),
        );
        if (process.platform !== "win32") {
            expect(statSync(keyPath).mode & 0o777).toBe(ALERT_CHANNEL_KEY_FILE_MODE);
        }
        expect(readFileSync(keyPath).length).toBe(32);
        const row = repo.get("telegram");
        expect(row?.secret).toBeInstanceOf(Uint8Array);
        const rawRow = JSON.stringify({ config: row?.config, secret: Buffer.from(row?.secret ?? new Uint8Array()).toString("base64") });
        expect(rawRow).not.toContain("super-secret-token");
        expect(row?.config).not.toContain("super-secret-token");
        const loaded = service.get("telegram");
        expect(loaded?.secret).toBe(JSON.stringify({ botToken: "123456789:AAHsuper-secret-token" }));
        expect(loaded?.corrupt).toBe(false);
        expect(loaded?.config).toEqual({ enabled: true, chatId: "-100123", messageThreadId: null });
        // Omitting the secret keeps the stored ciphertext.
        service.set("telegram", { enabled: false, chatId: "-100999", messageThreadId: 9 }, undefined);
        expect(service.get("telegram")?.secret).toContain("super-secret-token");
        expect(service.get("telegram")?.config.chatId).toBe("-100999");
        // Explicit empty/null clears the secret and keeps config.
        service.set("telegram", { enabled: false, chatId: "-100999", messageThreadId: 9 }, "");
        expect(repo.get("telegram")?.secret).toBeNull();
        expect(service.hasEncryptedSecret("telegram")).toBe(false);
        expect(service.get("telegram")?.secret).toBeNull();
        // clearSecret only removes the secret.
        service.set("email", { enabled: true, host: "smtp.example.com" }, JSON.stringify({ password: "smtp-secret" }));
        service.clearSecret("email");
        expect(service.get("email")?.secret).toBeNull();
        expect(service.get("email")?.config.host).toBe("smtp.example.com");
    });

    it("tightens overly broad key file permissions back to 0600", () => {
        const { dir, repo, service } = makeStore();
        service.set("webhook", {}, JSON.stringify({ secret: "hook-secret" }));
        const keyPath = alertChannelKeyFilePath(dir);
        if (process.platform !== "win32") {
            chmodSync(keyPath, 0o644);
            expect(statSync(keyPath).mode & 0o777).toBe(0o644);
        }
        const reloaded = new AlertChannelService(repo, dir);
        expect(reloaded.get("webhook")?.secret).toContain("hook-secret");
        if (process.platform !== "win32") {
            expect(statSync(keyPath).mode & 0o777).toBe(0o600);
        }
    });

    it("fails closed when the key file is missing while encrypted rows exist, and recovers when restored", () => {
        const { dir, repo, service } = makeStore();
        service.set("telegram", { enabled: true, chatId: "-100123" }, JSON.stringify({ botToken: "123456789:AAHtoken-value-12345" }));
        const keyPath = alertChannelKeyFilePath(dir);
        const savedKey = readFileSync(keyPath);
        rmSync(keyPath);
        const restarted = new AlertChannelService(repo, dir);
        expect(() => restarted.get("telegram")).toThrow(/key file is missing/i);
        expect(() =>
            restarted.set(
                "telegram",
                { enabled: true, chatId: "-100123" },
                JSON.stringify({ botToken: "123456789:AAHnew-token-value-1234" }),
            ),
        ).toThrow(/key file is missing/i);
        expect(repo.countEncrypted()).toBe(1);
        // Restoring the backup key file recovers the secret; it is never regenerated.
        fs.writeFileSync(keyPath, savedKey, { mode: 0o600 });
        const recovered = new AlertChannelService(repo, dir);
        expect(recovered.get("telegram")?.secret).toContain("AAHtoken-value-12345");
    });

    it("creates no key file for reads when no encrypted rows exist", () => {
        const { dir, service } = makeStore();
        expect(service.get("telegram")).toBeNull();
        expect(fs.existsSync(alertChannelKeyFilePath(dir))).toBe(false);
    });

    it("treats corrupt ciphertext as an unset secret without crashing reads", () => {
        const { dir, repo, service } = makeStore();
        service.set("telegram", { enabled: true, chatId: "-100123" }, JSON.stringify({ botToken: "123456789:AAHtoken-value-12345" }));
        const existing = repo.get("telegram");
        repo.upsert({
            channel: "telegram",
            config: existing?.config ?? "{}",
            secret: randomBytes(48),
            updatedAt: new Date().toISOString(),
        });
        const restarted = new AlertChannelService(repo, dir);
        const loaded = restarted.get("telegram");
        expect(loaded?.secret).toBeNull();
        expect(loaded?.corrupt).toBe(true);
        expect(loaded?.config.chatId).toBe("-100123");
        // Corrupt settings JSON also degrades to an empty config.
        repo.upsert({
            channel: "email",
            config: "not json",
            secret: null,
            updatedAt: new Date().toISOString(),
        });
        expect(restarted.get("email")).toMatchObject({ secret: null, config: {}, corrupt: false });
    });

    it("migrates alert channel storage idempotently and adds the deliveries column", () => {
        const { db } = makeStore();
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(db.all<{ name: string }>("PRAGMA table_info(ops_alert_channel)").map((row) => row.name)).toEqual([
            "channel",
            "config",
            "secret",
            "updated_at",
        ]);
        expect(db.all<{ name: string }>("PRAGMA table_info(alert_event)").map((row) => row.name)).toContain("deliveries");
        db.exec("PRAGMA user_version = 15");
        db.close();
        const reopened = new Database(db.sqlitePath.replace(/[/\\]dockge\.db$/, ""));
        reopened.open();
        openDbs.push(reopened);
        expect(reopened.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(reopened.all<{ name: string }>("PRAGMA table_info(ops_alert_channel)").map((row) => row.name)).toContain("secret");
    });

    it("upgrades a version 15 database whose alert_event table lacks deliveries", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-alert-channels-v15-"));
        tempDirs.push(dir);
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(`
            CREATE TABLE alert_event (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                subject TEXT NOT NULL,
                message TEXT NOT NULL,
                payload TEXT,
                status TEXT NOT NULL,
                attempts INTEGER NOT NULL,
                error TEXT,
                created_at TEXT NOT NULL,
                sent_at TEXT
            );
            PRAGMA user_version = 15;
        `);
        seed.close();
        const db = new Database(dir);
        db.open();
        openDbs.push(db);
        expect(db.all<{ name: string }>("PRAGMA table_info(alert_event)").map((row) => row.name)).toContain("deliveries");
        expect(db.all<{ name: string }>("PRAGMA table_info(ops_alert_channel)").map((row) => row.name)).toContain("channel");
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
    });
});
