/**
 * Shared container log rotation settings and validation.
 *
 * Rotation relies on Docker's json-file (or local) log driver options
 * max-size/max-file, which are fixed when a container is created. Impila
 * therefore writes a generated Compose override inside each managed stack
 * directory and passes it to docker compose with -f; the user's compose file
 * stays untouched and vanilla Dockge compatible.
 */

/** Hidden generated Compose override; never part of the user's compose source. */
export const LOG_ROTATION_OVERRIDE_FILENAME = ".impila-log-rotation.yaml";
/** Prefix of in-flight atomic-write temp files (basename matches this prefix). */
export const LOG_ROTATION_TEMP_PREFIX = LOG_ROTATION_OVERRIDE_FILENAME + ".impila-tmp-";

export const OPS_LOG_ROTATION_DEFAULT_MAX_SIZE = "10m";
export const OPS_LOG_ROTATION_DEFAULT_MAX_FILES = 3;
export const OPS_LOG_ROTATION_MIN_MAX_SIZE_BYTES = 1024 * 1024;
export const OPS_LOG_ROTATION_MAX_MAX_SIZE_BYTES = 100 * 1024 * 1024 * 1024;
export const OPS_LOG_ROTATION_MIN_MAX_FILES = 1;
export const OPS_LOG_ROTATION_MAX_MAX_FILES = 50;

const DOCKER_SIZE_RE = /^(\d+(?:\.\d+)?)([kmg])$/i;

const SIZE_UNITS: Record<string, number> = {
    k: 1024,
    m: 1024 * 1024,
    g: 1024 * 1024 * 1024,
};

export interface LogRotationSettings {
    maxSize: string;
    maxFiles: number;
}

/** Parse a Docker max-size value (for example "10m") into bytes, or null when invalid. */
export function parseLogRotationMaxSizeBytes(value: unknown): number | null {
    if (typeof value !== "string") {
        return null;
    }
    const match = DOCKER_SIZE_RE.exec(value.trim());
    if (!match) {
        return null;
    }
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const bytes = amount * SIZE_UNITS[unit];
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return null;
    }
    return bytes;
}

/** Validate and normalize a configured max-size within the supported bounds. */
export function normalizeLogRotationMaxSize(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    const bytes = parseLogRotationMaxSizeBytes(trimmed);
    if (bytes === null || bytes < OPS_LOG_ROTATION_MIN_MAX_SIZE_BYTES || bytes > OPS_LOG_ROTATION_MAX_MAX_SIZE_BYTES) {
        return null;
    }
    return trimmed.toLowerCase();
}

/** max-file accepts whole numbers in the supported 1..50 range. */
export function isValidLogRotationMaxFiles(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= OPS_LOG_ROTATION_MIN_MAX_FILES &&
        value <= OPS_LOG_ROTATION_MAX_MAX_FILES
    );
}

export function isLogRotationOverrideFile(name: string): boolean {
    return name.toLowerCase() === LOG_ROTATION_OVERRIDE_FILENAME;
}

/** Temporary file left by an interrupted atomic write of the generated override. */
export function isLogRotationTempFile(name: string): boolean {
    return name.toLowerCase().startsWith(LOG_ROTATION_TEMP_PREFIX);
}

/** Generated override or its atomic-write temp file (case-insensitive for Windows/macOS). */
export function isGeneratedLogRotationFile(name: string): boolean {
    return isLogRotationOverrideFile(name) || isLogRotationTempFile(name);
}
