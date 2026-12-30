import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AuthSessionRepository, UserInviteRepository, UserRepository, WebAuthnCredentialRepository } from "../db/repositories";
import { AuthService, WEAK_PASSWORD_MESSAGE } from "./auth";
import { ADMIN_REQUIRED_MESSAGE } from "./authz";
import { generatePasswordHash } from "../password-hash";
import { DEFAULT_INVITE_TTL_HOURS, hashInviteToken, INVALID_INVITE_MESSAGE, UserService } from "./users";
import { StepUpRequiredError, StepUpService } from "./step-up";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
    for (const db of openDbs.splice(0)) {
        db.close();
    }
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-users-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    openDbs.push(db);
    db.open();
    const users = new UserRepository(db);
    const invites = new UserInviteRepository(db);
    const credentials = new WebAuthnCredentialRepository(db);
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const stepUp = new StepUpService(users, credentials, () => new Date(nowMs));
    const service = new UserService(users, invites, () => new Date(nowMs), credentials, undefined, stepUp);
    const auth = new AuthService(users, new AuthSessionRepository(db));
    return {
        db,
        users,
        invites,
        credentials,
        stepUp,
        service,
        auth,
        advance(ms: number) {
            nowMs += ms;
        },
    };
}

describe("UserService", () => {
    it("creates a pending user with a hashed one-time invite and redeems it", async () => {
        const { db, users, service, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");

        const created = service.createUser(admin.id, { username: "Alice", role: "user" });
        expect(created.user).toMatchObject({
            username: "Alice",
            role: "user",
            active: true,
            hasPassword: false,
            pendingInvite: true,
        });
        expect(created.user.inviteExpiresAt).not.toBeNull();
        expect(created.invite.token.length).toBeGreaterThan(20);

        const stored = db.get<{ token_hash: string }>("SELECT token_hash FROM user_invite WHERE user_id = ?", [created.user.id]);
        expect(stored?.token_hash).toBe(hashInviteToken(created.invite.token));
        expect(stored?.token_hash).not.toBe(created.invite.token);
        expect(service.getInviteInfo(created.invite.token)).toEqual({
            username: "Alice",
            expiresAt: created.invite.expiresAt,
        });
        expect(auth.login("Alice", "testpass1")).toBeNull();

        expect(() => service.redeemInvite(created.invite.token, "123")).toThrow(WEAK_PASSWORD_MESSAGE);
        // A rejected weak password leaves the invite usable.
        expect(service.getInviteInfo(created.invite.token).username).toBe("Alice");

        const redeemed = service.redeemInvite(created.invite.token, "testpass1");
        expect(redeemed.id).toBe(created.user.id);
        expect(auth.login("Alice", "testpass1")?.id).toBe(created.user.id);
        expect(() => service.getInviteInfo(created.invite.token)).toThrow(INVALID_INVITE_MESSAGE);
        expect(() => service.redeemInvite(created.invite.token, "testpass1")).toThrow(INVALID_INVITE_MESSAGE);
        expect(service.listUsers().find((user) => user.id === created.user.id)).toMatchObject({
            hasPassword: true,
            pendingInvite: false,
        });
        expect(users.findByUsernameActive("Alice")?.role).toBe("user");
        db.close();
    });

    it("validates usernames, roles, duplicate names and invite expiry", async () => {
        const { service, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");

        expect(() => service.createUser(admin.id, { username: "bad name", role: "user" })).toThrow("Username must be 1-64 characters");
        expect(() => service.createUser(admin.id, { username: "bob", role: "root" })).toThrow("Role must be admin or user");
        expect(() => service.createUser(admin.id, { username: "admin", role: "user" })).toThrow("Username already exists");
        const created = service.createUser(admin.id, { username: "bob", role: "user", expiresInHours: 1 });
        expect(() => service.createUser(admin.id, { username: "BOB", role: "user" })).toThrow("Username already exists");
        expect(() => service.issueInvite(admin.id, created.user.id, 0)).toThrow("Invite expiry must be between 1 and 168 hours");
        expect(DEFAULT_INVITE_TTL_HOURS).toBe(24);
        expect(() => service.getInviteInfo("short")).toThrow(INVALID_INVITE_MESSAGE);
        expect(() => service.getInviteInfo("x".repeat(32))).toThrow(INVALID_INVITE_MESSAGE);
    });

    it("expires invites and invalidates a previous invite when reissued", async () => {
        const { db, service, auth, advance } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");
        const expiring = service.createUser(admin.id, { username: "expiring", role: "user", expiresInHours: 1 });
        advance(2 * 60 * 60 * 1000);
        expect(() => service.getInviteInfo(expiring.invite.token)).toThrow(INVALID_INVITE_MESSAGE);
        expect(() => service.redeemInvite(expiring.invite.token, "testpass1")).toThrow(INVALID_INVITE_MESSAGE);

        const user = service.createUser(admin.id, { username: "gina", role: "user" });
        const second = service.issueInvite(admin.id, user.user.id, 24);
        expect(() => service.getInviteInfo(user.invite.token)).toThrow(INVALID_INVITE_MESSAGE);
        expect(service.getInviteInfo(second.token).username).toBe("gina");
        db.close();
    });

    it("resets credentials, clears the password and invalidates sessions", async () => {
        const { db, users, service, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");
        const created = service.createUser(admin.id, { username: "carol", role: "user" });
        service.redeemInvite(created.invite.token, "testpass1");
        const carol = users.findByUsernameActive("carol")!;
        const token = auth.createJWT(carol, "jwt-secret");
        expect(auth.verifyToken(token, "jwt-secret").user?.id).toBe(carol.id);

        const reset = service.resetCredentials(admin.id, carol.id);
        expect(users.findById(carol.id)?.password).toBeNull();
        expect(auth.verifyToken(token, "jwt-secret").reason).toBe("invalid");
        expect(auth.login("carol", "testpass1")).toBeNull();
        expect(reset.user).toMatchObject({ hasPassword: false, pendingInvite: true, active: true });
        service.redeemInvite(reset.invite.token, "newpass1");
        expect(auth.login("carol", "newpass1")?.id).toBe(carol.id);
        db.close();
    });

    it("blocks self changes and enforces admin actors and last-admin safety", async () => {
        const { db, service, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");
        const secondAdmin = service.createUser(admin.id, { username: "second", role: "admin" });
        const plainUser = service.createUser(admin.id, { username: "plain", role: "user" });

        expect(() => service.setRole(admin.id, admin.id, "user")).toThrow("You cannot change your own role.");
        expect(() => service.setActive(admin.id, admin.id, false)).toThrow("You cannot change your own active state.");
        expect(() => service.resetCredentials(admin.id, admin.id)).toThrow("Use change password for your own account.");
        expect(() => service.createUser(plainUser.user.id, { username: "x", role: "user" })).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(() => service.createUser(9999, { username: "x", role: "user" })).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(() => service.setRole(admin.id, plainUser.user.id, "root")).toThrow("Role must be admin or user");

        expect(service.setRole(admin.id, secondAdmin.user.id, "user").role).toBe("user");
        expect(service.setRole(admin.id, secondAdmin.user.id, "admin").role).toBe("admin");
        const disabled = service.setActive(admin.id, secondAdmin.user.id, false);
        expect(disabled.active).toBe(false);
        expect(service.setActive(admin.id, secondAdmin.user.id, true).active).toBe(true);
        db.close();
    });

    it("enforces the password login flag and rejects passwordless accounts", async () => {
        const { db, users, service, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");
        const created = service.createUser(admin.id, { username: "erin", role: "user" });
        expect(auth.login("erin", "testpass1")).toBeNull();
        service.redeemInvite(created.invite.token, "testpass1");
        const erin = users.findByUsernameActive("erin")!;
        users.setPasswordLoginEnabled(erin.id, false);
        expect(auth.login("erin", "testpass1")).toBeNull();
        users.setPasswordLoginEnabled(erin.id, true);
        expect(auth.login("erin", "testpass1")?.id).toBe(erin.id);
        users.updatePassword(erin.id, generatePasswordHash("anotherpass1"));
        expect(auth.login("erin", "testpass1")).toBeNull();
        expect(auth.login("erin", "anotherpass1")?.id).toBe(erin.id);
        db.close();
    });

    it("revokes step-up grants on role, active-state and credential changes", async () => {
        const { db, users, service, stepUp, auth } = setup();
        const admin = await auth.setupAdmin("admin", "testpass1");
        const created = service.createUser(admin.id, { username: "frank", role: "user" });
        service.redeemInvite(created.invite.token, "testpass1");
        const frank = users.findByUsernameActive("frank")!;
        const issue = () => stepUp.issueGrant({ userId: frank.id, sessionId: "session-1", method: "password" });
        const expectRevoked = (grant: ReturnType<typeof issue>) => {
            expect(() =>
                stepUp.requireGrant({
                    token: grant.stepUpToken,
                    userId: frank.id,
                    sessionId: "session-1",
                    event: "createApiToken",
                }),
            ).toThrow(StepUpRequiredError);
        };

        // A non-admin grant (e.g. issued for createApiToken) must not survive promotion.
        const beforePromotion = issue();
        service.setRole(admin.id, frank.id, "admin");
        expectRevoked(beforePromotion);

        const beforeActive = issue();
        service.setActive(admin.id, frank.id, true);
        expectRevoked(beforeActive);

        const beforeReset = issue();
        service.resetCredentials(admin.id, frank.id);
        expectRevoked(beforeReset);
        db.close();
    });
});
