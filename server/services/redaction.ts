/** Placeholder returned in place of sensitive values. */
export const REDACTED_VALUE = "[redacted]";

const SENSITIVE_TOKENS = new Set([
    "secret",
    "secrets",
    "token",
    "tokens",
    "password",
    "passwords",
    "passwd",
    "passphrase",
    "passkey",
    "passkeys",
    "credential",
    "credentials",
    "key",
    "keys",
    "apikey",
    "apikeys",
    "privatekey",
    "publickey",
    "secretkey",
    "accesskey",
    "clientsecret",
    "private",
    "pem",
    "cert",
    "certificate",
    "certificates",
    "signature",
    "signatures",
    "hash",
    "hashes",
    "salt",
    "cookie",
    "cookies",
    "jwt",
    "authorization",
    "bearer",
    "otp",
    "totp",
]);

const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----/;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_TOKEN_RE = /\bimp_[A-Za-z0-9_-]{8,}\b/g;
const BCRYPT_RE = /^\$2[aby]\$\d{2}\$/;
const HEX_HASH_RE = /^[0-9a-fA-F]{32,}$/;
const LONG_SECRET_RE = /^[A-Za-z0-9+/=_-]{40,}$/;
const URL_CREDENTIALS_RE = /\/\/[^/\s:@]+:[^/\s@]+@/;

function keyTokens(key: string): string[] {
    return key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/** True when a field name looks like it holds secret material. */
export function isSensitiveKey(key: string): boolean {
    return keyTokens(key).some((token) => SENSITIVE_TOKENS.has(token));
}

function sanitizeString(value: string): string {
    if (PEM_RE.test(value)) {
        return REDACTED_VALUE;
    }
    if (URL_CREDENTIALS_RE.test(value)) {
        return REDACTED_VALUE;
    }
    if (BCRYPT_RE.test(value) || HEX_HASH_RE.test(value) || LONG_SECRET_RE.test(value)) {
        return REDACTED_VALUE;
    }
    const withoutJwt = value.replace(JWT_RE, REDACTED_VALUE);
    const withoutTokens = withoutJwt.replace(API_TOKEN_RE, REDACTED_VALUE);
    return withoutTokens;
}

/** Deep-clone a value while replacing secret-looking fields and values. */
export function redactSecrets<T>(value: T): T {
    if (typeof value === "string") {
        return sanitizeString(value) as T;
    }
    if (Array.isArray(value)) {
        return value.map((item) => redactSecrets(item)) as T;
    }
    if (value !== null && typeof value === "object") {
        if (value instanceof Date) {
            return value;
        }
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            out[key] = isSensitiveKey(key) ? REDACTED_VALUE : redactSecrets(item);
        }
        return out as T;
    }
    return value;
}
