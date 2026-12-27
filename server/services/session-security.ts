import { randomBytes } from "node:crypto";
import type { SettingRepository, UserRepository } from "../db/repositories";

export const JWT_SECRET_SETTING_KEY = "jwtSecret";

/** Generate a fresh opaque JWT signing secret. */
export function generateJwtSecret(): string {
    return randomBytes(32).toString("base64url");
}

/** Return the stored JWT secret, creating it on first boot. */
export function ensureJwtSecret(repo: SettingRepository): string {
    const existing = repo.getValue(JWT_SECRET_SETTING_KEY);
    if (existing) {
        return existing;
    }
    const value = generateJwtSecret();
    if (repo.findByKey(JWT_SECRET_SETTING_KEY)) {
        repo.updateValueByKey(JWT_SECRET_SETTING_KEY, value);
    } else {
        repo.insert(JWT_SECRET_SETTING_KEY, value, null);
    }
    return value;
}

/** Rotate the signing secret; all existing JWTs become invalid on the next restart. */
export function rotateJwtSecret(repo: SettingRepository): string {
    const value = generateJwtSecret();
    if (repo.findByKey(JWT_SECRET_SETTING_KEY)) {
        repo.updateValueByKey(JWT_SECRET_SETTING_KEY, value);
    } else {
        repo.insert(JWT_SECRET_SETTING_KEY, value, null);
    }
    return value;
}

/** Bump every user's auth_version so already-issued JWTs are rejected even with the same secret. */
export function revokeAllSessions(users: UserRepository): number {
    return users.bumpAllAuthVersions();
}
