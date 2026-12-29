import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { NodeIdentityRepository } from "../db/repositories";
import { fingerprintOf, generateNodeKeys, verifyGatewayCredential } from "../peer/crypto";
import { localGatewayDescriptor, NodeIdentityService, normalizeBaseUrl } from "./node-identity";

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

    it("lazily creates, persists and verifies the gateway identity", () => {
        const db = openTemp();
        const repo = new NodeIdentityRepository(db);
        const service = new NodeIdentityService(repo);
        const row = service.getIdentity();
        const now = Date.parse("2026-12-29T20:00:00.000Z");

        const gateway = service.getOrCreateGatewayIdentity(now);
        expect(gateway.nodeId).toBe(row.node_id);
        for (const key of [gateway.edPrivateKey, gateway.edPublicKey, gateway.xPrivateKey, gateway.xPublicKey]) {
            expectBase64UrlKey(key);
        }
        expect(gateway.notBefore).toBe(new Date(now - 5 * 60 * 1000).toISOString());
        expect(gateway.expiresAt).toBe(new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString());
        expect(gateway.credential).toMatchObject({
            version: 1,
            nodeId: row.node_id,
            gatewayEdPublicKey: gateway.edPublicKey,
            gatewayXPublicKey: gateway.xPublicKey,
            notBefore: gateway.notBefore,
            expiresAt: gateway.expiresAt,
        });
        expect(verifyGatewayCredential(gateway.credential, row.ed_public_key, { expectedNodeId: row.node_id, now }).ok).toBe(true);

        const stored = repo.get()!;
        expect(stored.gateway_ed_private_key).toBe(gateway.edPrivateKey);
        expect(stored.gateway_x_public_key).toBe(gateway.xPublicKey);
        expect(stored.gateway_credential_expires_at).toBe(gateway.expiresAt);
        // Repeated calls reuse the stored keys and deterministic credential.
        expect(service.getGatewayIdentity(now)).toEqual(gateway);
        expect(service.getOrCreateGatewayIdentity(now).credential).toEqual(gateway.credential);
        // The browser-facing local info never exposes gateway private keys.
        expect(JSON.stringify(service.getLocalInfo())).not.toContain(gateway.edPrivateKey);
        expect(JSON.stringify(service.getLocalInfo())).not.toContain(gateway.xPrivateKey);

        // A descriptor is advertised only when the data plane is enabled and allocated.
        expect(localGatewayDescriptor(gateway, { enabled: true, dataUdpPort: null, dataWsPort: null })).toBeNull();
        expect(localGatewayDescriptor(gateway, { enabled: false, dataUdpPort: 8443, dataWsPort: 8444 })).toBeNull();
        expect(localGatewayDescriptor(gateway, { enabled: true, dataUdpPort: 8443, dataWsPort: 8444 })).toEqual({
            credential: gateway.credential,
            udpPort: 8443,
            wsPort: 8444,
        });
    });

    it("rotates the gateway credential shortly before expiry while keeping its keys", () => {
        const db = openTemp();
        const repo = new NodeIdentityRepository(db);
        const service = new NodeIdentityService(repo);
        const row = service.getIdentity();
        const start = Date.parse("2026-12-29T20:00:00.000Z");
        const initial = service.getOrCreateGatewayIdentity(start);
        const expiresAt = Date.parse(initial.expiresAt);

        // More than 7 days left: nothing rotates.
        const early = service.getOrCreateGatewayIdentity(expiresAt - 8 * 24 * 60 * 60 * 1000);
        expect(early.expiresAt).toBe(initial.expiresAt);
        expect(early.credential).toEqual(initial.credential);
        expect(early.edPrivateKey).toBe(initial.edPrivateKey);

        // Less than 7 days left: the credential is re-signed with a fresh window.
        const rotateAt = expiresAt - 6 * 24 * 60 * 60 * 1000;
        const rotated = service.getOrCreateGatewayIdentity(rotateAt);
        expect(rotated.edPrivateKey).toBe(initial.edPrivateKey);
        expect(rotated.xPrivateKey).toBe(initial.xPrivateKey);
        expect(rotated.expiresAt).toBe(new Date(rotateAt + 30 * 24 * 60 * 60 * 1000).toISOString());
        expect(rotated.credential.signature).not.toBe(initial.credential.signature);
        expect(verifyGatewayCredential(rotated.credential, row.ed_public_key, { expectedNodeId: row.node_id, now: rotateAt }).ok).toBe(
            true,
        );
        expect(
            verifyGatewayCredential(initial.credential, row.ed_public_key, {
                expectedNodeId: row.node_id,
                now: expiresAt + 5 * 60 * 1000 + 1,
            }).ok,
        ).toBe(false);
        expect(repo.get()!.gateway_credential_expires_at).toBe(rotated.expiresAt);
        // Another node identity key cannot validate the credential.
        const other = generateNodeKeys();
        expect(verifyGatewayCredential(rotated.credential, other.edPublicKey, { expectedNodeId: row.node_id, now: rotateAt }).ok).toBe(
            false,
        );
    });

    it("generates and persists a stable lazy gateway internal token", () => {
        const db = openTemp();
        const repo = new NodeIdentityRepository(db);
        const service = new NodeIdentityService(repo);
        const row = service.getIdentity();
        expect(row.gateway_internal_token).toBeNull();

        const token = service.getOrCreateGatewayInternalToken();
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(Buffer.from(token, "base64url").length).toBe(32);
        expect(repo.get()?.gateway_internal_token).toBe(token);

        const restarted = new NodeIdentityService(repo);
        expect(restarted.getOrCreateGatewayInternalToken()).toBe(token);
        const otherDb = openTemp();
        const other = new NodeIdentityService(new NodeIdentityRepository(otherDb));
        expect(other.getOrCreateGatewayInternalToken()).not.toBe(token);

        expect(JSON.stringify(service.getLocalInfo())).not.toContain(token);
        expect(JSON.stringify(service.getGatewayIdentity())).not.toContain(token);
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
