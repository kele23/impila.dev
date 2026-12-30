import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { ApiTokenRepository, McpAuditRepository, UserRepository } from "../db/repositories";
import { ApiTokenService, hasScope, hashApiToken, type ApiTokenPrincipal } from "./api-tokens";
import { McpAuditService } from "./mcp-audit";

const tempDirs: string[] = [];

function openTemp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-token-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    return { dir, db };
}

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const { db } = openTemp();
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const tokens = new ApiTokenRepository(db);
    const users = new UserRepository(db);
    const service = new ApiTokenService(tokens, users, () => new Date(nowMs));
    return {
        db,
        tokens,
        users,
        service,
        advance(ms: number) {
            nowMs += ms;
        },
        nowMs: () => nowMs,
    };
}

describe("ApiTokenService", () => {
    it("creates tokens, stores only a hash, and lists metadata without secrets", async () => {
        const { db, users, service, tokens, nowMs } = setup();
        const alice = users.create("alice", "hash1");
        const bob = users.create("bob", "hash2");

        const created = await service.create(alice.id, { label: "  CI token  ", scopes: ["write"] });
        expect(created.token.startsWith("imp_")).toBe(true);
        expect(created.token.length).toBeGreaterThan(40);
        expect(created.meta.label).toBe("CI token");
        expect(created.meta.prefix).toBe(created.token.slice(0, 12));
        expect(created.meta.scopes).toEqual(["read", "write"]);
        expect(created.meta.lastUsedAt).toBeNull();
        expect(created.meta.revokedAt).toBeNull();
        expect(Date.parse(created.meta.expiresAt as string) - nowMs()).toBe(90 * 24 * 60 * 60 * 1000);

        const rows = tokens.findByPrefix(created.meta.prefix);
        expect(rows).toHaveLength(1);
        expect(rows[0].token_hash).toBe(hashApiToken(created.token));
        expect(rows[0].token_hash).not.toBe(created.token);
        expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(JSON.parse(rows[0].scopes)).toEqual(["read", "write"]);

        const listed = await service.list(alice.id);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toEqual(created.meta);
        expect(listed[0]).not.toHaveProperty("token");
        expect(listed[0]).not.toHaveProperty("token_hash");
        expect(listed[0]).not.toHaveProperty("tokenHash");
        expect(await service.list(bob.id)).toEqual([]);

        const admin = await service.create(alice.id, { label: "Admin", scopes: ["admin"] });
        expect(admin.meta.scopes).toEqual(["read", "write", "admin"]);
        const read = await service.create(alice.id, { label: "Read", scopes: ["read"] });
        expect(read.meta.scopes).toEqual(["read"]);
        db.close();
    });

    it("validates label, scopes and expiry bounds", async () => {
        const { db, users, service } = setup();
        const alice = users.create("alice", "hash1");

        await expect(service.create(alice.id, { label: "   ", scopes: ["read"] })).rejects.toThrow("Label");
        await expect(service.create(alice.id, { label: 42, scopes: ["read"] })).rejects.toThrow("Label");
        await expect(service.create(alice.id, { label: "x".repeat(101), scopes: ["read"] })).rejects.toThrow("Label");
        await expect(service.create(alice.id, { label: "x", scopes: [] })).rejects.toThrow("Scopes");
        await expect(service.create(alice.id, { label: "x", scopes: "read" })).rejects.toThrow("Scopes");
        await expect(service.create(alice.id, { label: "x", scopes: ["read", "root"] })).rejects.toThrow("Unknown scope");
        await expect(service.create(alice.id, { label: "x", scopes: ["read"], expiresInDays: -1 })).rejects.toThrow("expiresInDays");
        await expect(service.create(alice.id, { label: "x", scopes: ["read"], expiresInDays: 1.5 })).rejects.toThrow("expiresInDays");
        await expect(service.create(alice.id, { label: "x", scopes: ["read"], expiresInDays: 3651 })).rejects.toThrow("expiresInDays");
        await expect(service.create(alice.id, { label: "x", scopes: ["read"], expiresInDays: "90" })).rejects.toThrow("expiresInDays");

        const noExpiry = await service.create(alice.id, { label: "none", scopes: ["read"], expiresInDays: 0 });
        expect(noExpiry.meta.expiresAt).toBeNull();
        const nullExpiry = await service.create(alice.id, { label: "null", scopes: ["read"], expiresInDays: null });
        expect(nullExpiry.meta.expiresAt).toBeNull();
        const oneDay = await service.create(alice.id, { label: "one", scopes: ["read"], expiresInDays: 1 });
        expect(oneDay.meta.expiresAt).toBe("2026-01-02T00:00:00.000Z");
        db.close();
    });

    it("revokes only the owner's tokens and hides revoked tokens from the list", async () => {
        const { db, users, service, tokens } = setup();
        const alice = users.create("alice", "hash1");
        const bob = users.create("bob", "hash2");
        const created = await service.create(alice.id, { label: "CI", scopes: ["read"] });

        await expect(service.revoke(bob.id, created.meta.id)).rejects.toThrow("API token not found");
        await expect(service.revoke(alice.id, 9999)).rejects.toThrow("API token not found");
        await expect(service.revoke(alice.id, "1")).rejects.toThrow("Invalid API token id");
        expect(await service.list(alice.id)).toHaveLength(1);
        expect(tokens.findById(created.meta.id)?.revoked_at).toBeNull();

        const revoked = await service.revoke(alice.id, created.meta.id);
        expect(revoked.revokedAt).toBe("2026-01-01T00:00:00.000Z");
        expect(await service.list(alice.id)).toEqual([]);
        const again = await service.revoke(alice.id, created.meta.id);
        expect(again.revokedAt).toBe("2026-01-01T00:00:00.000Z");
        db.close();
    });

    it("authenticates valid tokens and rejects tampered, revoked, expired or orphaned ones", async () => {
        const { db, users, service, tokens, advance, nowMs } = setup();
        const alice = users.create("alice", "hash1");
        const created = await service.create(alice.id, { label: "CI", scopes: ["write"], expiresInDays: 1 });

        const principal = await service.authenticate(created.token);
        expect(principal).toEqual<ApiTokenPrincipal>({
            tokenId: created.meta.id,
            userId: alice.id,
            username: "alice",
            role: "admin",
            scopes: ["read", "write"],
        });
        expect(tokens.findById(created.meta.id)?.last_used_at).toBe(new Date(nowMs()).toISOString());
        expect(await service.list(alice.id).then((list) => list[0].lastUsedAt)).toBe(new Date(nowMs()).toISOString());

        const tampered = created.token.slice(0, -1) + (created.token.endsWith("A") ? "B" : "A");
        expect(await service.authenticate(tampered)).toBeNull();
        expect(await service.authenticate("imp_not-a-token")).toBeNull();
        expect(await service.authenticate("not-a-token")).toBeNull();
        expect(await service.authenticate(123)).toBeNull();

        advance(2 * 24 * 60 * 60 * 1000);
        expect(await service.authenticate(created.token)).toBeNull();

        const noExpiry = await service.create(alice.id, { label: "forever", scopes: ["read"], expiresInDays: null });
        advance(100 * 365 * 24 * 60 * 60 * 1000);
        expect(await service.authenticate(noExpiry.token)).not.toBeNull();

        const revoked = await service.create(alice.id, { label: "revoked", scopes: ["read"] });
        await service.revoke(alice.id, revoked.meta.id);
        expect(await service.authenticate(revoked.token)).toBeNull();

        const orphan = await service.create(alice.id, { label: "orphan", scopes: ["read"] });
        db.run("UPDATE `user` SET active = 0 WHERE id = ?", [alice.id]);
        expect(await service.authenticate(orphan.token)).toBeNull();
        expect(tokens.findById(orphan.meta.id)?.last_used_at).toBeNull();
        db.close();
    });

    it("resolves the scope hierarchy", () => {
        expect(hasScope(["read"], "read")).toBe(true);
        expect(hasScope(["read"], "write")).toBe(false);
        expect(hasScope(["read", "write"], "read")).toBe(true);
        expect(hasScope(["write"], "read")).toBe(true);
        expect(hasScope(["read", "write", "admin"], "admin")).toBe(true);
        expect(hasScope(["admin"], "write")).toBe(true);
        expect(hasScope([], "read")).toBe(false);
    });
});

describe("McpAuditService", () => {
    it("records and lists audit rows without exposing errors to callers", async () => {
        const { db } = openTemp();
        const repo = new McpAuditRepository(db);
        let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
        const service = new McpAuditService(repo, () => new Date(nowMs));

        service.record({
            tokenId: 7,
            userId: 1,
            tool: "stack_get",
            requiredScope: "read",
            ok: true,
            errorCode: null,
            durationMs: 12.4,
        });
        nowMs += 1000;
        service.record({
            tokenId: 7,
            userId: 1,
            tool: "file_write",
            requiredScope: "write",
            ok: false,
            errorCode: "conflict",
            durationMs: 3,
        });

        const page = await service.list(10, 0);
        expect(page.total).toBe(2);
        expect(page.list[0]).toMatchObject({
            token_id: 7,
            user_id: 1,
            tool: "file_write",
            required_scope: "write",
            ok: 0,
            error_code: "conflict",
            duration_ms: 3,
            created_at: "2026-01-01T00:00:01.000Z",
        });
        expect(page.list[1]).toMatchObject({
            tool: "stack_get",
            required_scope: "read",
            ok: 1,
            error_code: null,
            created_at: "2026-01-01T00:00:00.000Z",
        });

        const broken = new McpAuditService({
            insert() {
                throw new Error("audit down");
            },
            list() {
                return [];
            },
            count() {
                return 0;
            },
        } as unknown as McpAuditRepository);
        expect(() =>
            broken.record({
                tokenId: null,
                userId: null,
                tool: "x",
                requiredScope: "read",
                ok: true,
                durationMs: 0,
            }),
        ).not.toThrow();
        db.close();
    });

    it("redacts settings audit details before storing them", async () => {
        const { db } = openTemp();
        const repo = new McpAuditRepository(db);
        const service = new McpAuditService(repo, () => new Date("2026-01-01T00:00:00.000Z"));
        service.record({
            tokenId: 7,
            userId: 1,
            tool: "settings_update",
            requiredScope: "admin",
            ok: true,
            errorCode: null,
            durationMs: 4,
            details: {
                node: "local",
                changed: ["trustProxy"],
                apiToken: "topsecret-audit-token",
                nested: { password: "hunter2" },
            },
        });
        const page = await service.list(10, 0);
        const details = String(page.list[0].details);
        expect(details).toContain("trustProxy");
        expect(details).not.toContain("topsecret-audit-token");
        expect(details).not.toContain("hunter2");
        expect(JSON.parse(details)).toMatchObject({ node: "local", changed: ["trustProxy"], apiToken: "[redacted]" });
        db.close();
    });
});
