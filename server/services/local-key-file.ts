import { randomBytes } from "node:crypto";
import {
    chmodSync,
    closeSync,
    fchmodSync,
    fsyncSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    statSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import * as path from "node:path";
import { log } from "../log";

/** Size of every local encryption key (AES-256). */
export const LOCAL_KEY_BYTES = 32;
/** Key files are always created and tightened to owner read/write only. */
export const LOCAL_KEY_FILE_MODE = 0o600;

export class LocalKeyFileError extends Error {
    readonly name = "LocalKeyFileError";
}

export interface LocalKeyFileOptions {
    /** Human-readable store name used in error messages, e.g. "alert channel". */
    label: string;
    /** Log tag used for permission warnings. */
    logTag: string;
}

function errnoCode(error: unknown): string {
    if (typeof error === "object" && error !== null && "code" in error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (typeof code === "string") {
            return code;
        }
    }
    return "unknown";
}

function isErrno(error: unknown, code: string): boolean {
    return errnoCode(error) === code;
}

function capitalise(value: string): string {
    return value.length > 0 ? value[0].toUpperCase() + value.slice(1) : value;
}

/** Read a local key file, tightening overly broad permissions back to 0600. */
export function readLocalKeyFile(keyFilePath: string, options: LocalKeyFileOptions): Buffer | null {
    let raw: Buffer;
    try {
        raw = readFileSync(keyFilePath);
    } catch (error) {
        if (isErrno(error, "ENOENT")) {
            return null;
        }
        throw new LocalKeyFileError("Could not read " + options.label + " key file at " + keyFilePath + " (" + errnoCode(error) + ")");
    }
    if (raw.length !== LOCAL_KEY_BYTES) {
        throw new LocalKeyFileError(
            capitalise(options.label) + " key file at " + keyFilePath + " is invalid (expected " + LOCAL_KEY_BYTES + " bytes)",
        );
    }
    try {
        const mode = statSync(keyFilePath).mode & 0o777;
        if ((mode & 0o077) !== 0) {
            chmodSync(keyFilePath, LOCAL_KEY_FILE_MODE);
            log.warn(options.logTag, "Tightened " + options.label + " key file permissions to 0600: " + keyFilePath);
        }
    } catch {
        log.warn(options.logTag, "Could not verify permissions of " + options.label + " key file: " + keyFilePath);
    }
    return raw;
}

function createLocalKeyFile(keyFilePath: string, options: LocalKeyFileOptions): Buffer {
    const directory = path.dirname(keyFilePath);
    mkdirSync(directory, { recursive: true });
    const key = randomBytes(LOCAL_KEY_BYTES);
    const tempPath = path.join(
        directory,
        "." + path.basename(keyFilePath) + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp",
    );
    let fd: number | undefined;
    try {
        fd = openSync(tempPath, "wx", LOCAL_KEY_FILE_MODE);
        fchmodSync(fd, LOCAL_KEY_FILE_MODE);
        writeSync(fd, key);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        try {
            linkSync(tempPath, keyFilePath);
            return key;
        } catch (error) {
            if (isErrno(error, "EEXIST")) {
                const existing = readLocalKeyFile(keyFilePath, options);
                if (existing) {
                    return existing;
                }
            }
            throw new LocalKeyFileError(
                "Could not create " + options.label + " key file at " + keyFilePath + " (" + errnoCode(error) + ")",
            );
        }
    } catch (error) {
        if (error instanceof LocalKeyFileError) {
            throw error;
        }
        throw new LocalKeyFileError("Could not create " + options.label + " key file at " + keyFilePath + " (" + errnoCode(error) + ")");
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // ignore close failures while cleaning up
            }
        }
        try {
            unlinkSync(tempPath);
        } catch {
            // temp file may already be removed
        }
    }
}

/**
 * Load a local key file, or create it atomically (0600) only when no encrypted
 * rows depend on it. A missing key with encrypted rows present fails closed
 * instead of generating a replacement key.
 */
export function loadOrCreateLocalKey(keyFilePath: string, hasEncryptedRows: () => boolean, options: LocalKeyFileOptions): Buffer {
    const existing = readLocalKeyFile(keyFilePath, options);
    if (existing) {
        return existing;
    }
    if (hasEncryptedRows()) {
        const lateExisting = readLocalKeyFile(keyFilePath, options);
        if (lateExisting) {
            return lateExisting;
        }
        throw new LocalKeyFileError(
            capitalise(options.label) +
                " key file is missing at " +
                keyFilePath +
                " but encrypted " +
                options.label +
                " records exist; restore the key file from backup (it will not be regenerated)",
        );
    }
    return createLocalKeyFile(keyFilePath, options);
}
