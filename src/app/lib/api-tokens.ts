import { emitTopAck } from "./socket";
import type { ApiTokenCreateInput, ApiTokenCreateRes, ApiTokenListRes, ApiTokenScope, BaseRes } from "./types";

/** Client-side limits mirrored by the backend token contract. */
export const API_TOKEN_LABEL_MAX_LENGTH = 100;
export const API_TOKEN_DEFAULT_EXPIRY_DAYS = 90;
export const API_TOKEN_REQUEST_TIMEOUT_MS = 15000;

export type ApiTokenScopePreset = "read" | "write" | "admin";

/** Scope sets offered by the UI; the backend canonicalizes the hierarchy. */
export const API_TOKEN_SCOPE_PRESETS: Record<ApiTokenScopePreset, readonly ApiTokenScope[]> = {
    read: ["read"],
    write: ["read", "write"],
    admin: ["read", "write", "admin"],
};

export const API_TOKEN_EXPIRY_OPTIONS = ["30", "90", "365", "never"] as const;
export type ApiTokenExpiryOption = (typeof API_TOKEN_EXPIRY_OPTIONS)[number];

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave the UI spinning forever. */
function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("apiTokens.errors.timeout"));
        }, API_TOKEN_REQUEST_TIMEOUT_MS);

        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(res);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(timeoutResult<T>("apiTokens.errors.generic"));
            },
        );
    });
}

/** List the current user's non-revoked tokens. */
export function listApiTokens(): Promise<ApiTokenListRes> {
    return withTimeout(emitTopAck<ApiTokenListRes>("listApiTokens"));
}

/** Create a token; the response carries the plaintext secret exactly once. */
export function createApiToken(input: ApiTokenCreateInput): Promise<ApiTokenCreateRes> {
    return withTimeout(
        emitTopAck<ApiTokenCreateRes>("createApiToken", {
            label: normalizeTokenLabel(input.label),
            scopes: [...input.scopes],
            expiresInDays: input.expiresInDays,
        }),
    );
}

/** Revoke a token immediately. */
export function revokeApiToken(id: number): Promise<BaseRes> {
    return withTimeout(emitTopAck<BaseRes>("revokeApiToken", id));
}

/** Trim surrounding whitespace from a token label. */
export function normalizeTokenLabel(label: string): string {
    return label.trim();
}

/** Validate a label against the backend's required, non-empty 100-character limit. */
export function validateTokenLabel(label: string): "required" | "tooLong" | null {
    const normalized = normalizeTokenLabel(label);
    if (!normalized) {
        return "required";
    }
    if (normalized.length > API_TOKEN_LABEL_MAX_LENGTH) {
        return "tooLong";
    }
    return null;
}

/** Expand a UI preset to the canonical scope hierarchy sent to the backend. */
export function scopesForPreset(preset: string): ApiTokenScope[] {
    const scopes = API_TOKEN_SCOPE_PRESETS[preset as ApiTokenScopePreset];
    return scopes ? [...scopes] : [...API_TOKEN_SCOPE_PRESETS.read];
}

/** Map an expiry select value to the RPC payload (null = never). */
export function expiryDaysForOption(option: string): number | null {
    switch (option) {
        case "30":
            return 30;
        case "90":
            return 90;
        case "365":
            return 365;
        case "never":
            return null;
        default:
            return API_TOKEN_DEFAULT_EXPIRY_DAYS;
    }
}

/** Whether an ISO-ish expiry timestamp is in the past. Invalid dates are not expired. */
export function isTokenExpired(expiresAt: string | null, now: number = Date.now()): boolean {
    if (!expiresAt) {
        return false;
    }
    const time = Date.parse(expiresAt);
    return Number.isFinite(time) && time <= now;
}
