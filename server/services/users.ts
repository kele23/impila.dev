import { createHash, randomBytes } from "node:crypto";
import type {
    RecoveryCodeRepository,
    UserInviteRepository,
    UserRepository,
    UserRow,
    UserRole,
    WebAuthnCredentialRepository,
} from "../db/repositories";
import { isUserRole } from "../db/repositories";
import { generatePasswordHash } from "../password-hash";
import { ADMIN_REQUIRED_MESSAGE } from "./authz";
import { assertStrongPassword } from "./auth";
import type { StepUpService } from "./step-up";

export const DEFAULT_INVITE_TTL_HOURS = 24;
export const MAX_INVITE_TTL_HOURS = 168;

const HOUR_MS = 60 * 60 * 1000;
const INVITE_TOKEN_BYTES = 32;
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const INVALID_INVITE_MESSAGE = "This invite link is invalid or has expired.";

export interface UserSummary {
    id: number;
    username: string;
    role: UserRole;
    active: boolean;
    hasPassword: boolean;
    pendingInvite: boolean;
    inviteExpiresAt: string | null;
}

export interface IssuedInvite {
    token: string;
    expiresAt: string;
}

export interface CreatedUser {
    user: UserSummary;
    invite: IssuedInvite;
}

export interface InviteInfo {
    username: string;
    expiresAt: string;
}

export interface CreateUserInput {
    username: unknown;
    role?: unknown;
    expiresInHours?: unknown;
}

export function hashInviteToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
}

function validateUserId(value: unknown, label = "User id"): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(label + " is invalid");
    }
    return value;
}

function validateUsername(value: unknown): string {
    if (typeof value !== "string") {
        throw new Error("Username must be a string");
    }
    const trimmed = value.trim();
    if (!USERNAME_PATTERN.test(trimmed)) {
        throw new Error("Username must be 1-64 characters: letters, digits, dot, underscore or dash.");
    }
    return trimmed;
}

function validateRole(value: unknown, fallback?: UserRole): UserRole {
    if (value === undefined && fallback) {
        return fallback;
    }
    if (!isUserRole(value)) {
        throw new Error("Role must be admin or user");
    }
    return value;
}

function normalizeInviteHours(value: unknown): number {
    if (value === undefined || value === null) {
        return DEFAULT_INVITE_TTL_HOURS;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_INVITE_TTL_HOURS) {
        throw new Error("Invite expiry must be between 1 and " + MAX_INVITE_TTL_HOURS + " hours");
    }
    return value;
}

function normalizeInviteToken(value: unknown): string {
    if (typeof value !== "string" || value.length < 20 || value.length > 200) {
        throw new Error(INVALID_INVITE_MESSAGE);
    }
    return value;
}

export class UserService {
    constructor(
        private users: UserRepository,
        private invites: UserInviteRepository,
        private now: () => Date = () => new Date(),
        private credentials?: WebAuthnCredentialRepository,
        private recoveryCodes?: RecoveryCodeRepository,
        private stepUp?: StepUpService,
    ) {}

    private nowIso(): string {
        return this.now().toISOString();
    }

    private requireAdminActor(actorId: unknown): UserRow {
        let id: number;
        try {
            id = validateUserId(actorId, "Actor id");
        } catch {
            throw new Error(ADMIN_REQUIRED_MESSAGE);
        }
        const actor = this.users.findByIdActive(id);
        if (!actor || actor.role !== "admin") {
            throw new Error(ADMIN_REQUIRED_MESSAGE);
        }
        return actor;
    }

    private findTarget(targetId: unknown): UserRow {
        const id = validateUserId(targetId);
        const target = this.users.findById(id);
        if (!target) {
            throw new Error("User not found");
        }
        return target;
    }

    private findActiveTarget(targetId: unknown): UserRow {
        const target = this.findTarget(targetId);
        if (target.active !== 1) {
            throw new Error("User is disabled");
        }
        return target;
    }

    summary(user: UserRow): UserSummary {
        const pending = this.invites.findActiveByUser(user.id, this.nowIso());
        return {
            id: user.id,
            username: user.username,
            role: user.role,
            active: user.active === 1,
            hasPassword: user.password !== null,
            pendingInvite: pending !== undefined,
            inviteExpiresAt: pending?.expires_at ?? null,
        };
    }

    listUsers(): UserSummary[] {
        return this.users.list().map((user) => this.summary(user));
    }

    getSessionUser(userId: unknown): UserSummary {
        const id = validateUserId(userId);
        const user = this.users.findByIdActive(id);
        if (!user) {
            throw new Error("You are not logged in.");
        }
        return this.summary(user);
    }

    private createInvite(user: UserRow, actorId: number, expiresInHours: unknown): IssuedInvite {
        const hours = normalizeInviteHours(expiresInHours);
        const now = this.now();
        const token = randomBytes(INVITE_TOKEN_BYTES).toString("base64url");
        const expiresAt = new Date(now.getTime() + hours * HOUR_MS).toISOString();
        this.invites.deleteUnusedByUser(user.id);
        this.invites.insert({
            userId: user.id,
            tokenHash: hashInviteToken(token),
            createdBy: actorId,
            createdAt: now.toISOString(),
            expiresAt,
        });
        return { token, expiresAt };
    }

    createUser(actorId: unknown, input: CreateUserInput): CreatedUser {
        const actor = this.requireAdminActor(actorId);
        const username = validateUsername(input.username);
        const role = validateRole(input.role, "user");
        if (this.users.findByUsername(username)) {
            throw new Error("Username already exists");
        }
        const user = this.users.create(username, null, role);
        const invite = this.createInvite(user, actor.id, input.expiresInHours);
        return { user: this.summary(user), invite };
    }

    issueInvite(actorId: unknown, targetId: unknown, expiresInHours?: unknown): IssuedInvite {
        const actor = this.requireAdminActor(actorId);
        const target = this.findActiveTarget(targetId);
        return this.createInvite(target, actor.id, expiresInHours);
    }

    getInviteInfo(token: unknown): InviteInfo {
        const raw = normalizeInviteToken(token);
        const invite = this.invites.findActiveByHash(hashInviteToken(raw), this.nowIso());
        if (!invite) {
            throw new Error(INVALID_INVITE_MESSAGE);
        }
        const user = this.users.findByIdActive(invite.user_id);
        if (!user) {
            throw new Error(INVALID_INVITE_MESSAGE);
        }
        return { username: user.username, expiresAt: invite.expires_at };
    }

    redeemInvite(token: unknown, password: unknown): UserRow {
        const raw = normalizeInviteToken(token);
        const invite = this.invites.findActiveByHash(hashInviteToken(raw), this.nowIso());
        if (!invite) {
            throw new Error(INVALID_INVITE_MESSAGE);
        }
        const user = this.users.findByIdActive(invite.user_id);
        if (!user) {
            throw new Error(INVALID_INVITE_MESSAGE);
        }
        const strongPassword = assertStrongPassword(password);
        if (!this.invites.markUsed(invite.id, this.nowIso())) {
            throw new Error(INVALID_INVITE_MESSAGE);
        }
        this.users.updatePassword(user.id, generatePasswordHash(strongPassword));
        this.users.setPasswordLoginEnabled(user.id, true);
        this.users.bumpAuthVersion(user.id);
        this.stepUp?.revokeUser(user.id);
        this.invites.deleteUnusedByUser(user.id);
        return this.users.findById(user.id) as UserRow;
    }

    setRole(actorId: unknown, targetId: unknown, role: unknown): UserSummary {
        const actor = this.requireAdminActor(actorId);
        const nextRole = validateRole(role);
        const target = this.findTarget(targetId);
        if (target.id === actor.id) {
            throw new Error("You cannot change your own role.");
        }
        if (target.role === "admin" && nextRole !== "admin" && this.users.countActiveAdmins() <= 1) {
            throw new Error("At least one active administrator is required.");
        }
        this.users.updateRole(target.id, nextRole);
        // A grant issued before a role change must not survive a promotion to admin.
        this.stepUp?.revokeUser(target.id);
        return this.summary(this.users.findById(target.id) as UserRow);
    }

    setActive(actorId: unknown, targetId: unknown, active: unknown): UserSummary {
        const actor = this.requireAdminActor(actorId);
        if (typeof active !== "boolean") {
            throw new Error("Active must be a boolean");
        }
        const target = this.findTarget(targetId);
        if (target.id === actor.id) {
            throw new Error("You cannot change your own active state.");
        }
        if (!active && target.role === "admin" && target.active === 1 && this.users.countActiveAdmins() <= 1) {
            throw new Error("At least one active administrator is required.");
        }
        this.users.setActive(target.id, active);
        this.stepUp?.revokeUser(target.id);
        if (!active) {
            this.invites.deleteUnusedByUser(target.id);
            this.users.bumpAuthVersion(target.id);
        }
        return this.summary(this.users.findById(target.id) as UserRow);
    }

    resetCredentials(actorId: unknown, targetId: unknown, expiresInHours?: unknown): CreatedUser {
        const actor = this.requireAdminActor(actorId);
        const target = this.findActiveTarget(targetId);
        if (target.id === actor.id) {
            throw new Error("Use change password for your own account.");
        }
        this.credentials?.deleteByUser(target.id);
        this.recoveryCodes?.deleteByUser(target.id);
        this.users.updatePassword(target.id, null);
        this.users.setPasswordLoginEnabled(target.id, true);
        this.users.bumpAuthVersion(target.id);
        this.stepUp?.revokeUser(target.id);
        const invite = this.createInvite(target, actor.id, expiresInHours);
        return { user: this.summary(this.users.findById(target.id) as UserRow), invite };
    }
}
