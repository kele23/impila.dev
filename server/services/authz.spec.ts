import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { StackTagRepository, TagRepository, UserInstanceRepository, UserRepository, UserTagGrantRepository } from "../db/repositories";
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
    const tags = new TagRepository(db);
    const grants = new UserTagGrantRepository(db);
    const instances = new UserInstanceRepository(db);
    const stackTags = new StackTagRepository(db);
    const authz = new AuthzService(users, tags, grants, instances, stackTags);
    const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
    const bob = users.create("bob", generatePasswordHash("testpass1"), "user");
    return { db, users, tags, grants, instances, stackTags, authz, admin, bob };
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

    it("denies stack access without an assigned instance and lets admins bypass grants", () => {
        const { db, authz, admin, bob } = setup();
        const adminRow = authz.requireUser(admin.id);
        const bobRow = authz.requireUser(bob.id);

        expect(authz.canViewStack(adminRow, "", "demo")).toBe(true);
        expect(authz.canManageStack(adminRow, "agent:5001", "demo")).toBe(true);
        expect(authz.canViewStack(bobRow, "", "demo")).toBe(false);
        expect(authz.canManageStack(bobRow, "", "demo")).toBe(false);
        expect(authz.requireStackAccess(admin.id, "", "demo").id).toBe(admin.id);
        expect(() => authz.requireStackAccess(bob.id, "", "demo")).toThrow("You do not have access to this instance.");
        db.close();
    });

    it("enforces instance, view/manage/create grants and untagged stacks", () => {
        const { db, tags, grants, instances, stackTags, authz, admin, bob } = setup();
        const media = tags.insert("media", admin.id, "2026-01-01T00:00:00.000Z");
        const prod = tags.insert("prod", admin.id, "2026-01-01T00:00:00.000Z");
        instances.replaceForUser(bob.id, [""]);
        stackTags.replaceForStack("", "demo", [media.id], admin.id, "2026-01-01T00:00:00.000Z");
        const bobRow = authz.requireUser(bob.id);

        expect(authz.canViewStack(bobRow, "", "demo")).toBe(false);
        expect(authz.canViewStack(bobRow, "", "untagged")).toBe(false);
        expect(authz.canViewStack(bobRow, "other:5001", "demo")).toBe(false);

        grants.replaceForUser(bob.id, [{ tagId: media.id, canView: true, canManage: false, canCreate: false }]);
        expect(authz.canViewStack(bobRow, "", "demo")).toBe(true);
        expect(authz.canManageStack(bobRow, "", "demo")).toBe(false);
        expect(authz.requireStackAccess(bob.id, "", "demo", "view").id).toBe(bob.id);
        expect(() => authz.requireStackAccess(bob.id, "", "demo", "manage")).toThrow("You do not have permission to manage this stack.");
        expect(authz.canViewStack(bobRow, "", "untagged")).toBe(false);

        grants.replaceForUser(bob.id, [{ tagId: media.id, canView: true, canManage: true, canCreate: false }]);
        expect(authz.canManageStack(bobRow, "", "demo")).toBe(true);
        expect(authz.requireStackAccess(bob.id, "", "demo", "manage").id).toBe(bob.id);

        expect(() => authz.requireStackCreate(bob.id, "", [])).toThrow("Choose at least one tag");
        expect(() => authz.requireStackCreate(bob.id, "", ["prod"])).toThrow("permission to create a stack with tag: prod");
        expect(() => authz.requireStackCreate(bob.id, "", ["missing"])).toThrow("Unknown tag: missing");
        grants.replaceForUser(bob.id, [{ tagId: media.id, canView: true, canManage: true, canCreate: true }]);
        expect(authz.requireStackCreate(bob.id, "", ["media"]).id).toBe(bob.id);
        expect(authz.requireStackCreate(bob.id, "", ["MEDIA"]).id).toBe(bob.id);
        expect(() => authz.requireStackCreate(bob.id, "", ["media", "prod"])).toThrow("permission to create");
        expect(() => authz.requireStackCreate(bob.id, "other:5001", ["media"])).toThrow("instance");

        expect(authz.requireStackCreate(admin.id, "", []).id).toBe(admin.id);
        expect(() => authz.requireStackCreate(admin.id, "", ["missing"])).toThrow("Unknown tag: missing");
        void prod;
        expect(authz.getStackTags("", "demo")).toEqual(["media"]);
        db.close();
    });
});
