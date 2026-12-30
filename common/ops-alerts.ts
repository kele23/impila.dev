/**
 * Shared, runtime-free helpers for Ops alert channels (Telegram and email).
 * Used by server validation and the browser form so both sides enforce the
 * same limits and address rules.
 */

export const OPS_EMAIL_MAX_RECIPIENTS = 20;
export const OPS_EMAIL_MIN_TIMEOUT_SECONDS = 1;
export const OPS_EMAIL_MAX_TIMEOUT_SECONDS = 60;
export const OPS_EMAIL_DEFAULT_TIMEOUT_SECONDS = 15;
export const OPS_EMAIL_MAX_HOST_LENGTH = 253;
export const OPS_EMAIL_MAX_ADDRESS_LENGTH = 320;
export const OPS_EMAIL_MAX_SUBJECT_LENGTH = 200;
export const OPS_EMAIL_MAX_BODY_BYTES = 16 * 1024;
export const OPS_TELEGRAM_MAX_TOKEN_LENGTH = 512;
export const OPS_TELEGRAM_MAX_CHAT_ID_LENGTH = 64;
export const OPS_TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
export const OPS_TELEGRAM_MAX_MESSAGE_PARTS = 5;
export const OPS_ALERT_MAX_ERROR_LENGTH = 500;

export type OpsEmailSecurity = "starttls" | "tls" | "none";

export const OPS_EMAIL_SECURITY_MODES: readonly OpsEmailSecurity[] = ["starttls", "tls", "none"];

export function isOpsEmailSecurity(value: unknown): value is OpsEmailSecurity {
    return typeof value === "string" && (OPS_EMAIL_SECURITY_MODES as readonly string[]).includes(value);
}

const EMAIL_LOCAL_PART_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** Conservative single-address validation: no display names, angles or whitespace. */
export function isValidOpsEmailAddress(raw: string): boolean {
    const value = raw.trim();
    if (!value || value.length > OPS_EMAIL_MAX_ADDRESS_LENGTH) {
        return false;
    }
    if (/[\s\r\n\0<>]/.test(value)) {
        return false;
    }
    const at = value.lastIndexOf("@");
    if (at <= 0 || at !== value.indexOf("@")) {
        return false;
    }
    const local = value.slice(0, at);
    const domain = value.slice(at + 1);
    if (local.length > 64 || !EMAIL_LOCAL_PART_RE.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
        return false;
    }
    if (!domain || domain.length > 253) {
        return false;
    }
    return domain.split(".").every((label) => EMAIL_DOMAIN_LABEL_RE.test(label));
}

/**
 * Split a comma/semicolon/newline separated list (or an array) into trimmed,
 * non-empty, case-insensitively deduplicated recipient addresses. Callers must
 * still validate each address and the count; invalid entries are kept so they
 * can be reported instead of silently dropped.
 */
export function parseOpsEmailRecipients(value: unknown): string[] {
    let entries: unknown[];
    if (Array.isArray(value)) {
        entries = value;
    } else if (typeof value === "string") {
        entries = value.split(/[,;\r\n]+/);
    } else {
        return [];
    }
    const result: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        if (typeof entry !== "string") {
            continue;
        }
        const trimmed = entry.trim();
        if (!trimmed) {
            continue;
        }
        const key = trimmed.toLowerCase();
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(trimmed);
    }
    return result;
}

export function isValidOpsTelegramBotToken(raw: string): boolean {
    const value = raw.trim();
    if (value.length < 8 || value.length > OPS_TELEGRAM_MAX_TOKEN_LENGTH) {
        return false;
    }
    return /^\d{1,20}:[A-Za-z0-9_-]{8,256}$/.test(value);
}

export function isValidOpsTelegramChatId(raw: string): boolean {
    const value = raw.trim();
    if (!value || value.length > OPS_TELEGRAM_MAX_CHAT_ID_LENGTH) {
        return false;
    }
    return /^-?\d{1,20}$/.test(value) || /^@[A-Za-z0-9_]{5,64}$/.test(value);
}

export function isValidOpsEmailHost(raw: string): boolean {
    const value = raw.trim();
    if (!value || value.length > OPS_EMAIL_MAX_HOST_LENGTH) {
        return false;
    }
    if (!/^[A-Za-z0-9._:\u005B\u005D-]+$/.test(value)) {
        return false;
    }
    return !value.includes("..") && !value.startsWith("-");
}

export function isValidOpsEmailPort(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Default SMTP port for each transport security mode. */
export function defaultOpsEmailPort(security: OpsEmailSecurity): number {
    if (security === "tls") {
        return 465;
    }
    if (security === "none") {
        return 25;
    }
    return 587;
}
