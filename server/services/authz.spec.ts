import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { UserRepository } from "../db/repositories";
import { generatePasswordHash } from "../password-hash";
import { ADMIN_REQUIRED_MESSAGE, AuthzService } from "./authz";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-authz-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const authz = new AuthzService(users);
    const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
    const bob = users.create("bob", generatePasswordHash("testpass1"), "user");
    return { db, users, authz, admin, bob };
}

describe("AuthzService", () => {
    it("resolves active users and enforces roles from the database", () => {
        const { db, users, authz, admin, bob } = setup();

        expect(authz.requireUser(admin.id).username).toBe("admin");
        expect(authz.requireAdmin(admin.id).id).toBe(admin.id);
        expect(authz.isAdmin(admin.id)).toBe(true);
        expect(authz.isAdmin(bob.id)).toBe(false);
        expect(() => authz.requireAdmin(bob.id)).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(() => authz.requireAdmin(undefined)).toThrow("You are not logged in.");
        expect(() => authz.requireUser(9999)).toThrow("You are not logged in.");

        users.setActive(bob.id, false);
        expect(() => authz.requireUser(bob.id)).toThrow("User is inactive.");
        expect(authz.isAdmin(bob.id)).toBe(false);

        // Role changes are visible immediately without re-login.
        users.setActive(bob.id, true);
        users.updateRole(bob.id, "admin");
        expect(authz.requireAdmin(bob.id).id).toBe(bob.id);
        db.close();
    });

    it("keeps stack access admin-only until tag grants land", () => {
        const { db, authz, admin, bob } = setup();
        const adminRow = authz.requireUser(admin.id);
        const bobRow = authz.requireUser(bob.id);

        expect(authz.canViewStack(adminRow, "", "demo")).toBe(true);
        expect(authz.canManageStack(adminRow, "agent:5001", "demo")).toBe(true);
        expect(authz.canViewStack(bobRow, "", "demo")).toBe(false);
        expect(authz.canManageStack(bobRow, "", "demo")).toBe(false);
        expect(authz.requireStackAccess(admin.id, "", "demo").id).toBe(admin.id);
        expect(() => authz.requireStackAccess(bob.id, "", "demo")).toThrow("You do not have access to this stack.");
        db.close();
    });
});
