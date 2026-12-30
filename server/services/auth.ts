import jwt from "jsonwebtoken";
import { randomBytes } from "node:crypto";
import { passwordStrength } from "check-password-strength";
import { generatePasswordHash, needRehashPassword, verifyPassword } from "../password-hash";
import type { AuthSessionRepository, AuthSessionRow, UserRepository, UserRole, UserRow } from "../db/repositories";

export interface JWTDecoded {
    uid: number;
    av: number;
    username?: string;
    sid?: string;
}

export const WEAK_PASSWORD_MESSAGE =
    "Password is too weak. It should contain alphabetic and numeric characters. It must be at least 6 characters in length.";

export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_SESSIONS_PER_USER = 200;
export const REVOKED_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface IssuedSessionToken {
    token: string;
    sessionId: string;
    expiresAt: string;
}

export interface AuthSessionInfo {
    id: string;
    userId: number;
    username: string;
    role: UserRole;
    createdAt: string;
    lastSeenAt: string;
    expiresAt: string;
    revokedAt: string | null;
    revokedReason: string | null;
    active: boolean;
}

export function assertStrongPassword(password: unknown): string {
    if (typeof password !== "string" || password.length === 0) {
        throw new Error("Invalid new password");
    }
    if (passwordStrength(password).value === "Too weak") {
        throw new Error(WEAK_PASSWORD_MESSAGE);
    }
    return password;
}

export interface TokenResult {
    user?: UserRow;
    reason?: "invalid" | "inactive";
    message?: string;
    username?: string;
    sessionId?: string;
}

export class AuthService {
    constructor(
        private users: UserRepository,
        private sessions: AuthSessionRepository,
        private readonly sessionTtlSeconds: number = DEFAULT_SESSION_TTL_SECONDS,
        private now: () => Date = () => new Date(),
    ) {}

    findFirstUser(): UserRow | undefined {
        return this.users.findFirst();
    }

    countUsers(): number {
        return this.users.count();
    }

    login(username: unknown, password: unknown): UserRow | null {
        if (typeof username !== "string" || typeof password !== "string") {
            return null;
        }

        const user = this.users.findByUsernameActive(username);

        if (!user || !user.password || !user.password_login_enabled) {
            return null;
        }

        if (verifyPassword(password, user.password)) {
            // Upgrade the hash to bcrypt (currently a no-op in legacy code).
            if (needRehashPassword(user.password)) {
                this.users.updatePassword(user.id, generatePasswordHash(password));
            }
            return user;
        }

        return null;
    }

    /**
     * Create a persistent server-side session row and a JWT carrying its id.
     * Every issued browser token is therefore individually revocable.
     */
    createSessionToken(user: UserRow, jwtSecret: string): IssuedSessionToken {
        const now = this.now();
        const nowIso = now.toISOString();
        this.pruneSessions(now);
        const sessionId = randomBytes(32).toString("base64url");
        const expiresAt = new Date(now.getTime() + this.sessionTtlSeconds * 1000).toISOString();
        this.sessions.insert({
            id: sessionId,
            userId: user.id,
            authVersion: user.auth_version,
            createdAt: nowIso,
            lastSeenAt: nowIso,
            expiresAt,
        });
        this.sessions.trimUser(user.id, MAX_SESSIONS_PER_USER);
        const token = jwt.sign(
            {
                uid: user.id,
                av: user.auth_version,
                username: user.username,
                sid: sessionId,
            },
            jwtSecret,
            { expiresIn: this.sessionTtlSeconds },
        );
        return { token, sessionId, expiresAt };
    }

    /** Compatibility wrapper for callers that only need the signed token. */
    createJWT(user: UserRow, jwtSecret: string): string {
        return this.createSessionToken(user, jwtSecret).token;
    }

    verifyToken(token: unknown, jwtSecret: string): TokenResult {
        try {
            const decoded = jwt.verify(String(token), jwtSecret, { algorithms: ["HS256"] }) as JWTDecoded;
            if (typeof decoded.uid !== "number" || typeof decoded.av !== "number") {
                return {
                    reason: "invalid",
                    message: "The token is invalid",
                    username: decoded.username,
                };
            }

            const user = this.users.findByIdActive(decoded.uid);

            if (!user) {
                const existing = this.users.findById(decoded.uid);
                return { reason: "inactive", username: existing?.username ?? decoded.username };
            }

            if (decoded.av !== user.auth_version) {
                return {
                    reason: "invalid",
                    message: "The token is invalid due to password change or old token",
                    username: decoded.username,
                };
            }

            if (typeof decoded.sid !== "string" || decoded.sid.length < 20) {
                // Tokens issued before per-session revocation were not tracked
                // server-side. Reject them so every active browser session
                // re-authenticates once after the upgrade.
                return {
                    reason: "invalid",
                    message: "The token is invalid. Please log in again.",
                    username: decoded.username,
                };
            }

            const session = this.sessions.findById(decoded.sid);
            if (!session || session.user_id !== user.id || session.auth_version !== user.auth_version || session.revoked_at !== null) {
                return {
                    reason: "invalid",
                    message: "The token is invalid or the session has been revoked",
                    username: decoded.username,
                };
            }
            const now = this.now();
            if (Date.parse(session.expires_at) <= now.getTime()) {
                return {
                    reason: "invalid",
                    message: "The token has expired",
                    username: decoded.username,
                };
            }
            this.sessions.touch(session.id, now.toISOString());

            return { user, username: user.username, sessionId: session.id };
        } catch (error) {
            const expired = error instanceof Error && error.name === "TokenExpiredError";
            return {
                reason: "invalid",
                message: expired ? "The token has expired" : error instanceof Error ? error.message : String(error),
            };
        }
    }

    async setupAdmin(username: unknown, password: unknown): Promise<UserRow> {
        const strongPassword = assertStrongPassword(password);

        if (this.users.count() !== 0) {
            throw new Error("impila has been initialized. If you want to run setup again, please delete the database.");
        }

        return this.users.create(String(username), generatePasswordHash(strongPassword), "admin");
    }

    /** Verify the current password of a logged-in user (legacy doubleCheckPassword). */
    verifyCurrentPassword(userId: number, currentPassword: unknown): UserRow {
        if (typeof currentPassword !== "string") {
            throw new Error("Wrong data type?");
        }

        const user = this.users.findByIdActive(userId);

        if (!user || !user.password || !verifyPassword(currentPassword, user.password)) {
            throw new Error("Incorrect current password");
        }

        return user;
    }

    changePassword(userId: number, currentPassword: unknown, newPassword: unknown): UserRow {
        const strongPassword = assertStrongPassword(newPassword);

        const user = this.verifyCurrentPassword(userId, currentPassword);
        this.users.updatePassword(user.id, generatePasswordHash(strongPassword));
        this.users.bumpAuthVersion(user.id);
        return this.users.findById(user.id) as UserRow;
    }

    getSession(sessionId: string): AuthSessionRow | undefined {
        return this.sessions.findById(sessionId);
    }

    /** True when the session row still exists, is unrevoked/unexpired and matches the live user auth_version. */
    isSessionActive(sessionId: string | undefined, userId?: number): boolean {
        if (typeof sessionId !== "string" || sessionId.length === 0) {
            return false;
        }
        const row = this.sessions.findById(sessionId);
        if (!row || row.revoked_at !== null) {
            return false;
        }
        if (userId !== undefined && row.user_id !== userId) {
            return false;
        }
        if (Date.parse(row.expires_at) <= this.now().getTime()) {
            return false;
        }
        const user = this.users.findByIdActive(row.user_id);
        if (!user || row.auth_version !== user.auth_version) {
            return false;
        }
        return true;
    }

    /** Safe session metadata for listing (never includes tokens or secrets). */
    listSessions(options: { userId?: number; includeRevoked?: boolean } = {}): AuthSessionInfo[] {
        const nowMs = this.now().getTime();
        const rows = this.sessions.list(options);
        const mapped: AuthSessionInfo[] = [];
        for (const row of rows) {
            const user = this.users.findById(row.user_id);
            if (!user) {
                if (!options.includeRevoked) {
                    continue;
                }
            }
            const active =
                row.revoked_at === null &&
                Date.parse(row.expires_at) > nowMs &&
                user !== undefined &&
                user.active === 1 &&
                row.auth_version === user.auth_version;
            if (!options.includeRevoked && !active) {
                continue;
            }
            mapped.push({
                id: row.id,
                userId: row.user_id,
                username: user?.username ?? "",
                role: user?.role ?? "user",
                createdAt: row.created_at,
                lastSeenAt: row.last_seen_at,
                expiresAt: row.expires_at,
                revokedAt: row.revoked_at,
                revokedReason: row.revoked_reason,
                active,
            });
        }
        return mapped;
    }

    revokeSession(sessionId: string, reason: string, now: Date = this.now()): boolean {
        return this.sessions.revoke(sessionId, now.toISOString(), reason);
    }

    revokeSessionsForUser(userId: number, reason: string, now: Date = this.now()): number {
        return this.sessions.revokeAllForUser(userId, now.toISOString(), reason);
    }

    revokeAllSessions(reason: string, now: Date = this.now()): number {
        return this.sessions.revokeAll(now.toISOString(), reason);
    }

    /** Delete expired session rows and old revoked records (bounded history). */
    pruneSessions(now: Date = this.now()): number {
        const nowIso = now.toISOString();
        const cutoff = new Date(now.getTime() - REVOKED_SESSION_RETENTION_MS).toISOString();
        return this.sessions.prune(nowIso, cutoff);
    }
}
