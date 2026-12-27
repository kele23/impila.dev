import jwt from "jsonwebtoken";
import { passwordStrength } from "check-password-strength";
import { generatePasswordHash, needRehashPassword, verifyPassword } from "../password-hash";
import type { UserRepository, UserRow } from "../db/repositories";

export interface JWTDecoded {
    uid: number;
    av: number;
    username?: string;
}

export const WEAK_PASSWORD_MESSAGE =
    "Password is too weak. It should contain alphabetic and numeric characters. It must be at least 6 characters in length.";

export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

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
}

export class AuthService {
    constructor(
        private users: UserRepository,
        private readonly sessionTtlSeconds: number = DEFAULT_SESSION_TTL_SECONDS,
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

    createJWT(user: UserRow, jwtSecret: string): string {
        return jwt.sign(
            {
                uid: user.id,
                av: user.auth_version,
                username: user.username,
            },
            jwtSecret,
            { expiresIn: this.sessionTtlSeconds },
        );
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

            return { user, username: user.username };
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
}
