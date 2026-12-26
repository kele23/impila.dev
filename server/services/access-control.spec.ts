import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { StackTagRepository, TagRepository, UserInstanceRepository, UserRepository, UserTagGrantRepository } from "../db/repositories";
import { generatePasswordHash } from "../password-hash";
import { AccessControlService, normalizeTagName, normalizeTagNames } from "./access-control";
import { ADMIN_REQUIRED_MESSAGE } from "./authz";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-access-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const tags = new TagRepository(db);
    const grants = new UserTagGrantRepository(db);
    const instances = new UserInstanceRepository(db);
    const stackTags = new StackTagRepository(db);
    const service = new AccessControlService(users, tags, grants, instances, stackTags);
    const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
    const bob = users.create("bob", generatePasswordHash("testpass1"), "user");
    return { db, users, tags, grants, instances, stackTags, service, admin, bob };
}

describe("tag helpers", () => {
    it("normalizes and validates tag names", () => {
        expect(normalizeTagName("  Media-1  ")).toBe("media-1");
        expect(normalizeTagNames([" Media ", "media", "PROD"])).toEqual(["media", "prod"]);
        expect(normalizeTagNames(undefined)).toEqual([]);
        expect(() => normalizeTagName("bad tag")).toThrow("Tag names must be 1-64 characters");
        expect(() => normalizeTagName("-bad")).toThrow("Tag names must be 1-64 characters");
        expect(() => normalizeTagName(5)).toThrow("Tag name must be a string");
        expect(() => normalizeTagNames("media" as unknown)).toThrow("Tags must be an array of strings");
    });
});

describe("AccessControlService", () => {
    it("manages the admin-only tag catalog and cascades tag deletion", () => {
        const { db, tags, grants, stackTags, instances, service, admin, bob } = setup();
        const media = service.createTag(admin.id, "  Media  ");
        expect(media.name).toBe("media");
        expect(() => service.createTag(admin.id, "MEDIA")).toThrow("Tag already exists");
        expect(() => service.createTag(bob.id, "prod")).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(() => service.createTag(admin.id, "bad tag")).toThrow("Tag names must be 1-64 characters");
        const prod = service.createTag(admin.id, "prod");
        expect(service.listTags().map((tag) => tag.name)).toEqual(["media", "prod"]);

        instances.replaceForUser(bob.id, [""]);
        grants.replaceForUser(bob.id, [{ tagId: media.id, canView: true, canManage: true, canCreate: true }]);
        stackTags.replaceForStack("", "demo", [media.id, prod.id], admin.id, "2026-01-01T00:00:00.000Z");

        expect(() => service.deleteTag(bob.id, media.id)).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(service.deleteTag(admin.id, media.id)).toBe(media.id);
        expect(tags.findByName("media")).toBeUndefined();
        expect(grants.find(bob.id, media.id)).toBeUndefined();
        expect(stackTags.tagNamesForStack("", "demo")).toEqual(["prod"]);
        db.close();
    });

    it("sets stack tags, enforces admin actors and validates tag names", () => {
        const { db, service, admin, bob } = setup();
        service.createTag(admin.id, "media");
        const prod = service.createTag(admin.id, "prod");
        expect(service.setStackTags(admin.id, "", "demo", ["MEDIA", "prod"])).toEqual(["media", "prod"]);
        expect(service.setStackTagsInternal(null, "agent:5001", "remote", ["media"])).toEqual(["media"]);
        expect(() => service.setStackTags(admin.id, "", "demo", ["missing"])).toThrow("Unknown tag: missing");
        expect(() => service.setStackTags(bob.id, "", "demo", ["media"])).toThrow(ADMIN_REQUIRED_MESSAGE);
        expect(() => service.setStackTagsInternal(null, 5, "demo", ["media"])).toThrow("Endpoint must be a string");
        void prod;
        service.clearStackTags("", "demo");
        expect(service.setStackTags(admin.id, "", "other", [])).toEqual([]);
        expect(service.listTags().length).toBe(2);
        db.close();
    });

    it("stores per-user instances and tag grants and exposes them via getMyAccess", () => {
        const { db, service, admin, bob } = setup();
        const media = service.createTag(admin.id, "media");
        const prod = service.createTag(admin.id, "prod");
        const instancesList = [
            { endpoint: "", name: "Local", isLocal: true },
            { endpoint: "agent:5001", name: "Remote", isLocal: false },
        ];

        expect(() => service.setUserAccess(bob.id, bob.id, { instances: [""], grants: [] })).toThrow(ADMIN_REQUIRED_MESSAGE);
        const saved = service.setUserAccess(admin.id, bob.id, {
            instances: ["", " missing-dedup ", ""],
            grants: [
                { tagId: media.id, canView: true, canManage: false, canCreate: false },
                { tagId: media.id, canView: false, canManage: true, canCreate: false },
                { tagId: prod.id, canView: false, canManage: false, canCreate: false },
            ],
        });
        expect(saved.instances).toEqual(["", "missing-dedup"]);
        expect(saved.grants).toEqual([{ tagId: media.id, canView: true, canManage: true, canCreate: false }]);
        expect(service.getUserAccess(admin.id, bob.id)).toMatchObject({
            userId: bob.id,
            grants: [{ tagId: media.id, canView: true, canManage: true, canCreate: false }],
        });
        expect(() => service.setUserAccess(admin.id, bob.id, { grants: [{ tagId: 999, canView: true }] })).toThrow("Tag not found");
        expect(() => service.setUserAccess(admin.id, 999, { instances: [] })).toThrow("User not found");
        expect(() => service.setUserAccess(admin.id, bob.id, { instances: "local", grants: [] })).toThrow(
            "Instances must be an array of strings",
        );

        const bobAccess = service.getMyAccess(bob.id, instancesList);
        expect(bobAccess.role).toBe("user");
        expect(bobAccess.instances.map((item) => item.endpoint)).toEqual([""]);
        expect(bobAccess.tags).toEqual([{ id: media.id, name: "media", canView: true, canManage: true, canCreate: false }]);

        const adminAccess = service.getMyAccess(admin.id, instancesList);
        expect(adminAccess.role).toBe("admin");
        expect(adminAccess.instances).toHaveLength(2);
        expect(adminAccess.tags.every((tag) => tag.canView && tag.canManage && tag.canCreate)).toBe(true);
        db.close();
    });

    it("cleans up instance assignments and stack tags when an endpoint disappears", () => {
        const { db, grants, instances, stackTags, service, admin, bob } = setup();
        const media = service.createTag(admin.id, "media");
        instances.replaceForUser(bob.id, ["old:5001", ""]);
        stackTags.replaceForStack("old:5001", "demo", [media.id], admin.id, "2026-01-01T00:00:00.000Z");
        grants.replaceForUser(bob.id, [{ tagId: media.id, canView: true, canManage: false, canCreate: false }]);
        service.cleanupEndpoint("old:5001");
        expect(instances.listByUser(bob.id).map((row) => row.endpoint)).toEqual([""]);
        expect(stackTags.tagNamesForStack("old:5001", "demo")).toEqual([]);
        expect(grants.listByUser(bob.id)).toHaveLength(1);
        db.close();
    });
});
