import type { UserRepository, UserRow } from "../db/repositories";

export const ADMIN_REQUIRED_MESSAGE = "Administrator access required";

/**
 * Central authorization service. The role is read from the database on every
 * check so disabling or demoting a user takes effect immediately.
 */
export class AuthzService {
    constructor(private users: UserRepository) {}

    findActiveUser(userId: number | undefined): UserRow | undefined {
        if (typeof userId !== "number" || !Number.isInteger(userId) || userId <= 0) {
            return undefined;
        }
        return this.users.findByIdActive(userId);
    }

    requireUser(userId: number | undefined): UserRow {
        if (typeof userId !== "number") {
            throw new Error("You are not logged in.");
        }
        const user = this.findActiveUser(userId);
        if (!user) {
            const existing = this.users.findById(userId);
            throw new Error(existing ? "User is inactive." : "You are not logged in.");
        }
        return user;
    }

    isAdmin(userId: number | undefined): boolean {
        return this.findActiveUser(userId)?.role === "admin";
    }

    requireAdmin(userId: number | undefined): UserRow {
        const user = this.requireUser(userId);
        if (user.role !== "admin") {
            throw new Error(ADMIN_REQUIRED_MESSAGE);
        }
        return user;
    }

    // Stack-level hooks. Phase 1 keeps stacks admin-only; Phase 3 replaces the
    // bodies with per-endpoint and per-tag grants without changing call sites.
    canViewStack(user: UserRow, _endpoint: string, _stackName: string): boolean {
        return user.role === "admin";
    }

    canManageStack(user: UserRow, endpoint: string, stackName: string): boolean {
        return this.canViewStack(user, endpoint, stackName);
    }

    requireStackAccess(userId: number | undefined, endpoint: string, stackName: string): UserRow {
        const user = this.requireUser(userId);
        if (!this.canManageStack(user, endpoint, stackName)) {
            throw new Error("You do not have access to this stack.");
        }
        return user;
    }
}
