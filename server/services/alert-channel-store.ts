import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as path from "node:path";
import type { AlertChannelRepository, AlertChannelRow } from "../db/repositories";
import { log } from "../log";
import {
    LOCAL_KEY_BYTES,
    LOCAL_KEY_FILE_MODE,
    LocalKeyFileError,
    loadOrCreateLocalKey,
    readLocalKeyFile,
    type LocalKeyFileOptions,
} from "./local-key-file";

/** Key file lives beside the SQLite database in the Impila data directory. */
export const ALERT_CHANNEL_KEY_FILE_NAME = "ops-alert-channels.key";
export const ALERT_CHANNEL_KEY_BYTES = LOCAL_KEY_BYTES;
export const ALERT_CHANNEL_KEY_FILE_MODE = LOCAL_KEY_FILE_MODE;
export const ALERT_CHANNEL_CHANNELS = ["webhook", "telegram", "email"] as const;

const ALERT_CHANNEL_SECRET_MAGIC = Buffer.from("IMPILAAC", "ascii");
const ALERT_CHANNEL_SECRET_VERSION = 1;
const ALERT_CHANNEL_NONCE_BYTES = 12;
const ALERT_CHANNEL_AUTH_TAG_BYTES = 16;
const ALERT_CHANNEL_HEADER_BYTES = ALERT_CHANNEL_SECRET_MAGIC.length + 1 + ALERT_CHANNEL_NONCE_BYTES;
const ALERT_CHANNEL_AAD_PREFIX = "impila-alert-channel-secret-v1:";

const KEY_FILE_OPTIONS: LocalKeyFileOptions = { label: "alert channel", logTag: "ops" };

export class AlertChannelEncryptionError extends Error {
    readonly name = "AlertChannelEncryptionError";
}

export class AlertChannelDecryptError extends Error {
    readonly name = "AlertChannelDecryptError";
}

/** Path of the alert-channel secrets encryption key (kept outside SQLite). */
export function alertChannelKeyFilePath(dataDir: string): string {
    return path.join(dataDir, ALERT_CHANNEL_KEY_FILE_NAME);
}

function aad(channel: string): Buffer {
    return Buffer.from(ALERT_CHANNEL_AAD_PREFIX + channel, "utf8");
}

export function hasAlertChannelSecretMagic(value: Uint8Array): boolean {
    const buffer = Buffer.from(value);
    return (
        buffer.length >= ALERT_CHANNEL_SECRET_MAGIC.length &&
        buffer.subarray(0, ALERT_CHANNEL_SECRET_MAGIC.length).equals(ALERT_CHANNEL_SECRET_MAGIC)
    );
}

/** Encrypt a channel secret (JSON string) with AES-256-GCM bound to the channel name. */
export function encryptAlertChannelSecret(key: Buffer, channel: string, plaintext: string): Buffer {
    if (key.length !== ALERT_CHANNEL_KEY_BYTES) {
        throw new AlertChannelEncryptionError("alert channel encryption key must be " + ALERT_CHANNEL_KEY_BYTES + " bytes");
    }
    const nonce = randomBytes(ALERT_CHANNEL_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: ALERT_CHANNEL_AUTH_TAG_BYTES });
    cipher.setAAD(aad(channel));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
    return Buffer.concat([ALERT_CHANNEL_SECRET_MAGIC, Buffer.from([ALERT_CHANNEL_SECRET_VERSION]), nonce, ciphertext, cipher.getAuthTag()]);
}

/** Decrypt a channel secret; throws AlertChannelDecryptError for corrupt/unsupported data. */
export function decryptAlertChannelSecret(key: Buffer, channel: string, encrypted: Uint8Array): string {
    if (key.length !== ALERT_CHANNEL_KEY_BYTES) {
        throw new AlertChannelEncryptionError("alert channel encryption key must be " + ALERT_CHANNEL_KEY_BYTES + " bytes");
    }
    const buffer = Buffer.from(encrypted);
    if (!hasAlertChannelSecretMagic(buffer)) {
        throw new AlertChannelDecryptError("value is not encrypted with the alert channel format");
    }
    if (buffer.length < ALERT_CHANNEL_HEADER_BYTES + ALERT_CHANNEL_AUTH_TAG_BYTES) {
        throw new AlertChannelDecryptError("encrypted value is truncated");
    }
    const version = buffer[ALERT_CHANNEL_SECRET_MAGIC.length];
    if (version !== ALERT_CHANNEL_SECRET_VERSION) {
        throw new AlertChannelDecryptError("unsupported encrypted value version");
    }
    const nonceStart = ALERT_CHANNEL_SECRET_MAGIC.length + 1;
    const nonce = buffer.subarray(nonceStart, nonceStart + ALERT_CHANNEL_NONCE_BYTES);
    const tagStart = buffer.length - ALERT_CHANNEL_AUTH_TAG_BYTES;
    const ciphertext = buffer.subarray(ALERT_CHANNEL_HEADER_BYTES, tagStart);
    const tag = buffer.subarray(tagStart);
    try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: ALERT_CHANNEL_AUTH_TAG_BYTES });
        decipher.setAAD(aad(channel));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
        throw new AlertChannelDecryptError("encrypted value failed authentication");
    }
}

export interface StoredAlertChannel {
    channel: string;
    config: Record<string, unknown>;
    /** Decrypted secret payload, or null when absent/corrupt. */
    secret: string | null;
    updatedAt: string;
    /** True when a stored ciphertext could not be decrypted. */
    corrupt: boolean;
}

function parseConfig(json: string): Record<string, unknown> {
    try {
        const parsed = JSON.parse(json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // fall through to empty config
    }
    return {};
}

function wrapKeyError(error: unknown): never {
    if (error instanceof AlertChannelEncryptionError) {
        throw error;
    }
    if (error instanceof LocalKeyFileError) {
        throw new AlertChannelEncryptionError(error.message);
    }
    throw error;
}

/**
 * Persists alert channel settings and encrypted secrets in SQLite. Secrets
 * are encrypted with a per-installation 0600 key file in the data directory.
 * Reading decrypted secrets fails closed when the key file is missing while
 * encrypted rows exist; corrupt ciphertext is reported as an absent secret
 * after a warning (never logged with its contents).
 */
export class AlertChannelService {
    private encryptionKey?: Buffer;

    constructor(
        private readonly repo: AlertChannelRepository,
        private readonly dataDir: string,
    ) {}

    private getKey(): Buffer {
        if (!this.encryptionKey) {
            try {
                this.encryptionKey = loadOrCreateLocalKey(
                    alertChannelKeyFilePath(this.dataDir),
                    () => this.repo.countEncrypted() > 0,
                    KEY_FILE_OPTIONS,
                );
            } catch (error) {
                wrapKeyError(error);
            }
        }
        return this.encryptionKey as Buffer;
    }

    /** True when an encrypted secret row exists for the channel (never decrypts). */
    hasEncryptedSecret(channel: string): boolean {
        return this.repo.get(channel)?.secret != null;
    }

    get(channel: string): StoredAlertChannel | null {
        const row: AlertChannelRow | undefined = this.repo.get(channel);
        if (!row) {
            return null;
        }
        let secret: string | null = null;
        let corrupt = false;
        if (row.secret != null) {
            let key: Buffer;
            try {
                key = this.getKey();
            } catch (error) {
                wrapKeyError(error);
            }
            try {
                secret = decryptAlertChannelSecret(key, channel, row.secret);
            } catch (error) {
                corrupt = true;
                secret = null;
                log.warn(
                    "ops",
                    "Alert channel " +
                        channel +
                        " has unreadable encrypted secret data; treating it as unset" +
                        (error instanceof Error ? " (" + error.message + ")" : ""),
                );
            }
        }
        return { channel, config: parseConfig(row.config), secret, updatedAt: row.updated_at, corrupt };
    }

    list(): StoredAlertChannel[] {
        const result: StoredAlertChannel[] = [];
        for (const row of this.repo.list()) {
            const loaded = this.get(row.channel);
            if (loaded) {
                result.push(loaded);
            }
        }
        return result;
    }

    /**
     * Upsert non-secret channel config and (optionally) its secret. Passing
     * secret=undefined keeps the stored secret; "" or null clears it.
     */
    set(channel: string, config: Record<string, unknown>, secret: string | null | undefined, now: Date = new Date()): StoredAlertChannel {
        const existing = this.repo.get(channel);
        let encrypted: Uint8Array | null;
        if (secret === undefined) {
            encrypted = existing?.secret ?? null;
        } else if (secret === null || secret.length === 0) {
            encrypted = null;
        } else {
            let key: Buffer;
            try {
                key = this.getKey();
            } catch (error) {
                wrapKeyError(error);
            }
            encrypted = encryptAlertChannelSecret(key, channel, secret);
        }
        this.repo.upsert({
            channel,
            config: JSON.stringify(config),
            secret: encrypted,
            updatedAt: now.toISOString(),
        });
        return this.get(channel) as StoredAlertChannel;
    }

    /** Clear only the secret while keeping the channel config. */
    clearSecret(channel: string, now: Date = new Date()): void {
        const existing = this.repo.get(channel);
        if (!existing) {
            return;
        }
        this.repo.upsert({
            channel,
            config: existing.config,
            secret: null,
            updatedAt: now.toISOString(),
        });
    }

    /** Whether the key file exists or encrypted rows require it (for diagnostics). */
    keyFilePresent(): boolean {
        try {
            return readLocalKeyFile(alertChannelKeyFilePath(this.dataDir), KEY_FILE_OPTIONS) !== null;
        } catch {
            return true;
        }
    }
}
