import type {
    StackTagRepository,
    TagRepository,
    UserInstanceRepository,
    UserRepository,
    UserRow,
    UserTagGrantRepository,
} from "../db/repositories";
import { normalizeTagNames } from "./access-control";

export const ADMIN_REQUIRED_MESSAGE = "Administrator access required";

/**
 * Central authorization service. Roles and grants are read from the database
 * on every check so disabling, demoting or revoking access takes effect
 * immediately. Admins bypass all resource checks; other users are denied by
 * default unless an assigned instance and a matching stack tag grant allow it.
 */
export class AuthzService {
    constructor(
        private users: UserRepository,
        private tags: TagRepository,
        private grants: UserTagGrantRepository,
        private instances: UserInstanceRepository,
        private stackTags: StackTagRepository,
    ) {}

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

    canAccessInstance(user: UserRow, endpoint: string): boolean {
        if (user.role === "admin") {
            return true;
        }
        return this.instances.hasAccess(user.id, endpoint);
    }

    requireInstanceAccess(userId: number | undefined, endpoint: string): UserRow {
        const user = this.requireUser(userId);
        if (!this.canAccessInstance(user, endpoint)) {
            throw new Error("You do not have access to this instance.");
        }
        return user;
    }

    canViewStack(user: UserRow, endpoint: string, stackName: string): boolean {
        if (user.role === "admin") {
            return true;
        }
        if (!this.canAccessInstance(user, endpoint)) {
            return false;
        }
        return this.stackTags.canAccessStack(user.id, endpoint, stackName, "can_view");
    }

    canManageStack(user: UserRow, endpoint: string, stackName: string): boolean {
        if (user.role === "admin") {
            return true;
        }
        if (!this.canAccessInstance(user, endpoint)) {
            return false;
        }
        return this.stackTags.canAccessStack(user.id, endpoint, stackName, "can_manage");
    }

    requireStackAccess(userId: number | undefined, endpoint: string, stackName: string, mode: "view" | "manage" = "manage"): UserRow {
        const user = this.requireUser(userId);
        if (user.role === "admin") {
            return user;
        }
        if (!this.canAccessInstance(user, endpoint)) {
            throw new Error("You do not have access to this instance.");
        }
        const allowed =
            mode === "view"
                ? this.stackTags.canAccessStack(user.id, endpoint, stackName, "can_view")
                : this.stackTags.canAccessStack(user.id, endpoint, stackName, "can_manage");
        if (!allowed) {
            throw new Error(mode === "view" ? "You do not have access to this stack." : "You do not have permission to manage this stack.");
        }
        return user;
    }

    /** Validate the tags for creating a stack; admins may omit tags, users may not. */
    requireStackCreate(userId: number | undefined, endpoint: string, rawTags: unknown): UserRow {
        const user = this.requireUser(userId);
        const names = normalizeTagNames(rawTags);
        if (user.role === "admin") {
            for (const name of names) {
                if (!this.tags.findByName(name)) {
                    throw new Error("Unknown tag: " + name);
                }
            }
            return user;
        }
        if (!this.canAccessInstance(user, endpoint)) {
            throw new Error("You do not have access to this instance.");
        }
        if (names.length === 0) {
            throw new Error("Choose at least one tag you are allowed to use.");
        }
        const grantByTag = new Map(this.grants.listByUser(user.id).map((grant) => [grant.tag_id, grant]));
        for (const name of names) {
            const tag = this.tags.findByName(name);
            if (!tag) {
                throw new Error("Unknown tag: " + name);
            }
            const grant = grantByTag.get(tag.id);
            if (!grant || grant.can_create !== 1) {
                throw new Error("You do not have permission to create a stack with tag: " + name);
            }
        }
        return user;
    }

    getStackTags(endpoint: string, stackName: string): string[] {
        return this.stackTags.tagNamesForStack(endpoint, stackName);
    }

    getTagName(tagId: number): string | undefined {
        return this.tags.findById(tagId)?.name;
    }
}
