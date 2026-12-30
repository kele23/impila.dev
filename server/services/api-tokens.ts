import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ApiTokenRepository, ApiTokenRow, UserRepository, UserRole } from "../db/repositories";

export const API_SCOPES = ["read", "write", "admin"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const API_TOKEN_PREFIX = "imp_";
export const API_TOKEN_PREFIX_LENGTH = 12;

const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 512;

export interface ApiTokenMeta {
    id: number;
    label: string;
    prefix: string;
    scopes: ApiScope[];
    expiresAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
    revokedAt: string | null;
}

export interface ApiTokenPrincipal {
    tokenId: number;
    userId: number;
    username: string;
    role: UserRole;
    scopes: ApiScope[];
}

export interface CreateApiTokenInput {
    label: unknown;
    scopes: unknown;
    expiresInDays?: unknown;
}

export interface CreatedApiToken {
    token: string;
    meta: ApiTokenMeta;
}

export function hashApiToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
}

/** True when a principal's effective scopes satisfy the required scope. */
export function hasScope(scopes: readonly ApiScope[], required: ApiScope): boolean {
    if (scopes.includes(required) || scopes.includes("admin")) {
        return true;
    }
    return required === "read" && scopes.includes("write");
}

function validateLabel(label: unknown): string {
    if (typeof label !== "string") {
        throw new Error("Label must be a string");
    }
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > 100) {
        throw new Error("Label must be between 1 and 100 characters");
    }
    return trimmed;
}

function normalizeScopes(scopes: unknown): ApiScope[] {
    if (!Array.isArray(scopes) || scopes.length === 0) {
        throw new Error("Scopes must be a non-empty array of read, write, admin");
    }

    const selected = new Set<ApiScope>();
    for (const scope of scopes) {
        if (typeof scope !== "string" || !API_SCOPES.includes(scope as ApiScope)) {
            throw new Error("Unknown scope: " + String(scope));
        }
        selected.add(scope as ApiScope);
    }

    // Store the implied lower scopes too so authorization checks stay simple.
    if (selected.has("admin")) {
        selected.add("write");
        selected.add("read");
    } else if (selected.has("write")) {
        selected.add("read");
    }

    return API_SCOPES.filter((scope) => selected.has(scope));
}

function resolveExpiry(expiresInDays: unknown, now: Date): string | null {
    if (expiresInDays === undefined) {
        return new Date(now.getTime() + DEFAULT_EXPIRY_DAYS * DAY_MS).toISOString();
    }
    if (expiresInDays === null || expiresInDays === 0) {
        return null;
    }
    if (typeof expiresInDays !== "number" || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRY_DAYS) {
        throw new Error("expiresInDays must be an integer between 1 and " + MAX_EXPIRY_DAYS + ", or null/0 for no expiry");
    }
    return new Date(now.getTime() + expiresInDays * DAY_MS).toISOString();
}

function parseStoredScopes(raw: string): ApiScope[] | null {
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) {
            return null;
        }
        const selected = new Set<ApiScope>();
        for (const scope of parsed) {
            if (typeof scope === "string" && API_SCOPES.includes(scope as ApiScope)) {
                selected.add(scope as ApiScope);
            }
        }
        if (selected.size === 0) {
            return null;
        }
        return API_SCOPES.filter((scope) => selected.has(scope));
    } catch {
        return null;
    }
}

function toMeta(row: ApiTokenRow): ApiTokenMeta {
    return {
        id: row.id,
        label: row.label,
        prefix: row.prefix,
        scopes: parseStoredScopes(row.scopes) ?? [],
        expiresAt: row.expires_at,
        lastUsedAt: row.last_used_at,
        createdAt: row.created_at,
        revokedAt: row.revoked_at,
    };
}

export class ApiTokenService {
    constructor(
        private tokens: ApiTokenRepository,
        private users: UserRepository,
        private now: () => Date = () => new Date(),
    ) {}

    async create(userId: number, input: CreateApiTokenInput): Promise<CreatedApiToken> {
        if (!Number.isInteger(userId) || userId <= 0) {
            throw new Error("Invalid user id");
        }
        const label = validateLabel(input.label);
        const scopes = normalizeScopes(input.scopes);
        const now = this.now();
        const expiresAt = resolveExpiry(input.expiresInDays, now);

        const token = API_TOKEN_PREFIX + randomBytes(32).toString("base64url");
        const prefix = token.slice(0, API_TOKEN_PREFIX_LENGTH);
        const row = this.tokens.insert({
            userId,
            label,
            prefix,
            tokenHash: hashApiToken(token),
            scopes: JSON.stringify(scopes),
            expiresAt,
            createdAt: now.toISOString(),
        });

        return { token, meta: toMeta(row) };
    }

    async list(userId: number): Promise<ApiTokenMeta[]> {
        return this.tokens
            .listByUser(userId)
            .filter((row) => row.revoked_at === null)
            .map(toMeta);
    }

    async revoke(userId: number, id: unknown): Promise<ApiTokenMeta> {
        if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
            throw new Error("Invalid API token id");
        }

        const existing = this.tokens.findById(id);
        if (!existing || existing.user_id !== userId || (existing.kind ?? "pat") !== "pat") {
            throw new Error("API token not found");
        }

        if (existing.revoked_at === null) {
            this.tokens.revoke(id, userId, this.now().toISOString());
        }
        const updated = this.tokens.findById(id) ?? existing;
        return toMeta(updated);
    }

    /**
     * Authenticate a PAT or OAuth access token. OAuth tokens are bound to the
     * canonical MCP resource and are only accepted when the caller asserts it.
     */
    async authenticate(rawToken: unknown, expectedResource?: string): Promise<ApiTokenPrincipal | null> {
        if (
            typeof rawToken !== "string" ||
            rawToken.length === 0 ||
            rawToken.length > MAX_TOKEN_LENGTH ||
            !rawToken.startsWith(API_TOKEN_PREFIX)
        ) {
            return null;
        }

        const prefix = rawToken.slice(0, API_TOKEN_PREFIX_LENGTH);
        const computedHash = Buffer.from(hashApiToken(rawToken), "hex");
        let matched: ApiTokenRow | undefined;
        for (const candidate of this.tokens.findByPrefix(prefix)) {
            const storedHash = Buffer.from(candidate.token_hash, "hex");
            if (storedHash.length !== computedHash.length) {
                continue;
            }
            if (timingSafeEqual(storedHash, computedHash)) {
                matched = candidate;
                break;
            }
        }
        if (!matched) {
            return null;
        }

        const now = this.now();
        if (matched.revoked_at !== null) {
            return null;
        }
        const kind = matched.kind ?? "pat";
        if (kind === "oauth") {
            if (!expectedResource || matched.resource !== expectedResource) {
                return null;
            }
        } else if (kind !== "pat") {
            return null;
        }
        if (matched.expires_at !== null) {
            const expiresMs = Date.parse(matched.expires_at);
            if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
                return null;
            }
        }

        const user = this.users.findByIdActive(matched.user_id);
        if (!user) {
            return null;
        }

        // OAuth access tokens are bound to the owner's auth_version at consent
        // time, so password/credential changes and resetAllSessions invalidate
        // them. Personal access tokens (PATs) deliberately keep auth_version NULL
        // and stay valid until expiry or explicit revocation.
        if (kind === "oauth" && (matched.auth_version === null || matched.auth_version !== user.auth_version)) {
            if (matched.oauth_family_id) {
                this.tokens.revokeOAuthFamily(matched.oauth_family_id, now.toISOString());
            } else {
                this.tokens.revoke(matched.id, matched.user_id, now.toISOString());
            }
            return null;
        }

        const scopes = parseStoredScopes(matched.scopes);
        if (!scopes) {
            return null;
        }

        this.tokens.updateLastUsed(matched.id, now.toISOString());
        return {
            tokenId: matched.id,
            userId: user.id,
            username: user.username,
            role: user.role,
            scopes,
        };
    }
}
