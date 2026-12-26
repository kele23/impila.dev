import jwt from "jsonwebtoken";
import { passwordStrength } from "check-password-strength";
import { generatePasswordHash, needRehashPassword, SHAKE256_LENGTH, shake256, verifyPassword } from "../password-hash";
import type { UserRepository, UserRow } from "../db/repositories";

export interface JWTDecoded {
    username: string;
    h?: string;
}

export const WEAK_PASSWORD_MESSAGE =
    "Password is too weak. It should contain alphabetic and numeric characters. It must be at least 6 characters in length.";

export interface TokenResult {
    user?: UserRow;
    reason?: "invalid" | "inactive";
    message?: string;
    username?: string;
}

export class AuthService {
    constructor(private users: UserRepository) {}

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

        if (user && verifyPassword(password, user.password)) {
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
                username: user.username,
                h: shake256(user.password, SHAKE256_LENGTH),
            },
            jwtSecret,
        );
    }

    verifyToken(token: unknown, jwtSecret: string): TokenResult {
        try {
            const decoded = jwt.verify(String(token), jwtSecret) as JWTDecoded;
            const user = this.users.findByUsernameActive(decoded.username);

            if (!user) {
                return { reason: "inactive", username: decoded.username };
            }

            if (decoded.h !== shake256(user.password, SHAKE256_LENGTH)) {
                return {
                    reason: "invalid",
                    message: "The token is invalid due to password change or old token",
                    username: decoded.username,
                };
            }

            return { user, username: decoded.username };
        } catch (error) {
            return {
                reason: "invalid",
                message: error instanceof Error ? error.message : String(error),
            };
        }
    }

    async setupAdmin(username: unknown, password: unknown): Promise<UserRow> {
        if (passwordStrength(String(password)).value === "Too weak") {
            throw new Error(WEAK_PASSWORD_MESSAGE);
        }

        if (this.users.count() !== 0) {
            throw new Error("impila has been initialized. If you want to run setup again, please delete the database.");
        }

        return this.users.create(String(username), generatePasswordHash(String(password)));
    }

    /** Verify the current password of a logged-in user (legacy doubleCheckPassword). */
    verifyCurrentPassword(userId: number, currentPassword: unknown): UserRow {
        if (typeof currentPassword !== "string") {
            throw new Error("Wrong data type?");
        }

        const user = this.users.findByIdActive(userId);

        if (!user || !verifyPassword(currentPassword, user.password)) {
            throw new Error("Incorrect current password");
        }

        return user;
    }

    changePassword(userId: number, currentPassword: unknown, newPassword: unknown): UserRow {
        if (!newPassword) {
            throw new Error("Invalid new password");
        }

        if (passwordStrength(String(newPassword)).value === "Too weak") {
            throw new Error(WEAK_PASSWORD_MESSAGE);
        }

        const user = this.verifyCurrentPassword(userId, currentPassword);
        this.users.updatePassword(user.id, generatePasswordHash(String(newPassword)));
        return user;
    }
}
