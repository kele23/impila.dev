import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { NodeIdentityRepository } from "../db/repositories";
import { fingerprintOf } from "../peer/crypto";
import { NodeIdentityService, normalizeBaseUrl } from "./node-identity";

const tempDirs: string[] = [];
const databases: Database[] = [];

function openTemp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-identity-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    return db;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function expectBase64UrlKey(value: string) {
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(value, "base64url").length).toBe(32);
}

describe("NodeIdentityService", () => {
    it("lazily creates a stable local identity and exposes public/private views", () => {
        const db = openTemp();
        const repo = new NodeIdentityRepository(db);
        const service = new NodeIdentityService(repo);

        expect(repo.get()).toBeUndefined();
        const row = service.getIdentity();
        expect(row.id).toBe(1);
        expect(row.node_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(row.name.length).toBeGreaterThan(0);
        expect(row.name.length).toBeLessThanOrEqual(64);
        expect(row.name).not.toMatch(/[\u0000-\u001f\u007f]/);
        expect(row.url).toBeNull();
        expectBase64UrlKey(row.ed_private_key);
        expectBase64UrlKey(row.ed_public_key);
        expectBase64UrlKey(row.x_private_key);
        expectBase64UrlKey(row.x_public_key);
        expect(Number.isFinite(Date.parse(row.created_at))).toBe(true);
        expect(row.created_at).toBe(row.updated_at);

        // Repeated calls and a fresh service instance reuse the stored row.
        expect(service.getIdentity()).toEqual(row);
        const secondService = new NodeIdentityService(repo);
        expect(secondService.getIdentity()).toEqual(row);
        expect(repo.get()).toEqual(row);

        const local = service.getLocalInfo();
        expect(local).toEqual({
            nodeId: row.node_id,
            name: row.name,
            url: null,
            fingerprint: fingerprintOf(row.node_id, row.ed_public_key, row.x_public_key),
        });
        expect(local.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){7}$/);

        const peerIdentity = service.getLocalPeerIdentity();
        expect(peerIdentity).toEqual({
            nodeId: row.node_id,
            edPrivateKey: row.ed_private_key,
            edPublicKey: row.ed_public_key,
            xPrivateKey: row.x_private_key,
            xPublicKey: row.x_public_key,
        });
    });

    it("validates and persists name and url updates", () => {
        const db = openTemp();
        const service = new NodeIdentityService(new NodeIdentityRepository(db));
        const original = service.getIdentity();

        service.updateName("  Renamed Node  ");
        expect(service.getLocalInfo().name).toBe("Renamed Node");
        expect(service.getIdentity().created_at).toBe(original.created_at);
        expect(service.getIdentity().updated_at >= original.updated_at).toBe(true);

        expect(() => service.updateName("")).toThrow();
        expect(() => service.updateName("   ")).toThrow();
        expect(() => service.updateName("x".repeat(65))).toThrow();
        expect(() => service.updateName(42 as unknown as string)).toThrow();
        expect(service.getLocalInfo().name).toBe("Renamed Node");

        service.updateName("x".repeat(64));
        expect(service.getLocalInfo().name).toBe("x".repeat(64));

        service.setUrl("https://node.example:5001/");
        expect(service.getLocalInfo().url).toBe("https://node.example:5001");
        service.setUrl("http://node.example/prefix/");
        expect(service.getLocalInfo().url).toBe("http://node.example/prefix");
        expect(service.getLocalInfo().fingerprint).toBe(fingerprintOf(original.node_id, original.ed_public_key, original.x_public_key));

        for (const invalid of [
            "",
            "not a url",
            "ftp://node.example",
            "javascript:alert(1)",
            "https://user:pass@node.example",
            "https://node.example/?q=1",
            "https://node.example/#frag",
        ]) {
            expect(() => service.setUrl(invalid)).toThrow();
        }
        expect(service.getLocalInfo().url).toBe("http://node.example/prefix");
    });
});

describe("normalizeBaseUrl", () => {
    it("normalizes http(s) base URLs and rejects invalid input", () => {
        expect(normalizeBaseUrl("http://Host.Example:5001/")).toBe("http://host.example:5001");
        expect(normalizeBaseUrl(" https://example.com/base// ")).toBe("https://example.com/base");
        expect(normalizeBaseUrl("http://example.com")).toBe("http://example.com");
        expect(normalizeBaseUrl("http://127.0.0.1:5001/")).toBe("http://127.0.0.1:5001");
        expect(() => normalizeBaseUrl("")).toThrow();
        expect(() => normalizeBaseUrl("example.com")).toThrow();
        expect(() => normalizeBaseUrl("ftp://example.com")).toThrow();
        expect(() => normalizeBaseUrl("file:///tmp/x")).toThrow();
        expect(() => normalizeBaseUrl("https://user:pass@example.com")).toThrow();
        expect(() => normalizeBaseUrl("https://example.com/?a=1")).toThrow();
        expect(() => normalizeBaseUrl("https://example.com/#a")).toThrow();
        expect(() => normalizeBaseUrl(123 as unknown as string)).toThrow();
    });
});
