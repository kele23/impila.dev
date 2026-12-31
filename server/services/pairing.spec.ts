import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { NodeIdentityRepository, PeerInviteRepository, PeerRepository } from "../db/repositories";
import {
    decryptPairingPayload,
    derivePairingKey,
    encryptPairingPayload,
    fingerprintOf,
    generateNodeKeys,
    hashCredential,
    normalizePairCode,
} from "../peer/crypto";
import type { ApiScope } from "./api-tokens";
import { NodeIdentityService } from "./node-identity";
import { PeerService, parseStoredPeerScopes } from "./peers";
import { PairingError, PairingService, parsePairRequestBody } from "./pairing";

const tempDirs: string[] = [];
const databases: Database[] = [];

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

interface TestNode {
    db: Database;
    identity: NodeIdentityService;
    peers: PeerService;
    invites: PeerInviteRepository;
    service: PairingService;
}

function createNode(name: string, fetchImpl?: typeof fetch): TestNode {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-pairing-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const identity = new NodeIdentityService(new NodeIdentityRepository(db));
    identity.updateName(name);
    const peers = new PeerService(new PeerRepository(db));
    const invites = new PeerInviteRepository(db);
    const service = new PairingService(identity, peers, invites, fetchImpl);
    return { db, identity, peers, invites, service };
}

const peerKeys = generateNodeKeys();

function tamperBase64Url(value: string): string {
    const bytes = Buffer.from(value, "base64url");
    bytes[bytes.length - 1] ^= 0x01;
    return bytes.toString("base64url");
}

/** Fake fetch that forwards the request to another PairingService like the real route. */
function directFetch(inviter: TestNode, ip = "203.0.113.9"): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.endsWith("/api/peer/pair")) {
            return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        }
        const body = JSON.parse(String(init?.body ?? "")) as unknown;
        try {
            const { response } = await inviter.service.acceptPairRequest(body, ip);
            return new Response(JSON.stringify(response), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        } catch (error) {
            if (error instanceof PairingError) {
                if (error.code === "invalid_invite") {
                    return new Response(JSON.stringify({ error: "invalid_invite" }), { status: 400 });
                }
                if (error.code === "rate_limited") {
                    return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 });
                }
            }
            return new Response(JSON.stringify({ error: "internal_error" }), { status: 500 });
        }
    }) as typeof fetch;
}

function buildPairRequest(joiner: TestNode, kind: "secret" | "code", credential: string, payloadOverrides: Record<string, unknown> = {}) {
    const row = joiner.identity.getIdentity();
    const canonical = kind === "secret" ? credential.trim() : normalizePairCode(credential);
    const payload = {
        v: 1,
        nodeId: row.node_id,
        name: row.name,
        url: null,
        edPublicKey: row.ed_public_key,
        xPublicKey: row.x_public_key,
        nonce: "joiner-nonce-1234",
        grantScopes: ["read"],
        ...payloadOverrides,
    };
    const key = derivePairingKey(canonical);
    const envelope = encryptPairingPayload(key, payload, "impila-pair-request-v1");
    return {
        body: { v: 1, kind, credential, nonce: envelope.nonce, data: envelope.data },
        payload,
        key,
    };
}

/** Fake fetch that answers with an encrypted response payload (valid unless overridden). */
function respondingFetch(
    options: {
        payload?: Record<string, unknown> | ((requestPayload: Record<string, unknown>) => Record<string, unknown>);
        envelope?: (valid: { nonce: string; data: string }) => { nonce: string; data: string };
        rawBody?: string;
        status?: number;
        errorBody?: string;
    } = {},
): typeof fetch {
    return (async (_input: string | URL | Request, init?: RequestInit) => {
        if (options.rawBody !== undefined) {
            return new Response(options.rawBody, { status: options.status ?? 200, headers: { "content-type": "application/json" } });
        }
        const requestBody = JSON.parse(String(init?.body ?? "")) as {
            kind: string;
            credential: string;
            nonce: string;
            data: string;
        };
        const canonical = requestBody.kind === "secret" ? requestBody.credential.trim() : normalizePairCode(requestBody.credential);
        const key = derivePairingKey(canonical);
        const requestEnvelope = requestBody as unknown as { nonce: string; data: string };
        const requestPayload = decryptPairingPayload(key, requestEnvelope, "impila-pair-request-v1") as Record<string, unknown>;
        const overrides = typeof options.payload === "function" ? options.payload(requestPayload) : (options.payload ?? {});
        const payload = {
            v: 1,
            nodeId: "peer-node",
            name: "Peer Node",
            url: "http://node-a.local:5001",
            edPublicKey: peerKeys.edPublicKey,
            xPublicKey: peerKeys.xPublicKey,
            nonce: "inviter-nonce-1234",
            grantScopes: ["read"],
            ...overrides,
        };
        let envelope = encryptPairingPayload(key, payload, "impila-pair-response-v1");
        if (options.envelope) {
            envelope = options.envelope(envelope);
        }
        if ((options.status ?? 200) >= 400) {
            return new Response(options.errorBody ?? JSON.stringify({ error: "pairing_failed" }), {
                status: options.status,
                headers: { "content-type": "application/json" },
            });
        }
        return new Response(JSON.stringify({ v: 1, nonce: envelope.nonce, data: envelope.data }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;
}

describe("PairingService.createInvite", () => {
    it("creates an invite with hashed credentials, canonical scopes and local url", () => {
        const inviter = createNode("Inviter");
        const before = Date.now();
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001/" });
        const after = Date.now();

        expect(invite.id).toBeGreaterThan(0);
        expect(invite.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(invite.code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
        expect(invite.url).toBe("http://node-a.local:5001/pair#" + invite.secret);
        const expires = Date.parse(invite.expiresAt);
        expect(expires).toBeGreaterThanOrEqual(before + 10 * 60 * 1000 - 50);
        expect(expires).toBeLessThanOrEqual(after + 10 * 60 * 1000 + 50);
        expect(inviter.identity.getLocalInfo().url).toBe("http://node-a.local:5001");

        const row = inviter.invites.findBySecretHash(hashCredential(invite.secret));
        expect(row).toBeDefined();
        expect(row!.id).toBe(invite.id);
        expect(row!.secret_hash).toBe(hashCredential(invite.secret));
        expect(row!.secret_hash).not.toBe(invite.secret);
        expect(row!.code_hash).toBe(hashCredential(normalizePairCode(invite.code)));
        expect(row!.code_hash).not.toBe(normalizePairCode(invite.code));
        expect(inviter.invites.findByCodeHash(hashCredential(normalizePairCode(invite.code)))?.id).toBe(invite.id);
        expect(row!.scopes).toBe(JSON.stringify(["read", "write", "admin"]));
        expect(row!.expires_at).toBe(invite.expiresAt);
        expect(row!.created_at).toBeTruthy();
        expect(row!.used_at).toBeNull();
        expect(row!.used_by_node_id).toBeNull();

        const scoped = inviter.service.createInvite({ baseUrl: "https://node-b.example/prefix/", scopes: ["admin"] });
        expect(scoped.url).toBe("https://node-b.example/prefix/pair#" + scoped.secret);
        expect(inviter.identity.getLocalInfo().url).toBe("https://node-b.example/prefix");
        expect(inviter.invites.findBySecretHash(hashCredential(scoped.secret))!.scopes).toBe(JSON.stringify(["read", "write", "admin"]));

        const writeOnly = inviter.service.createInvite({ baseUrl: "http://node-c.local:5001", scopes: ["write"] });
        expect(inviter.invites.findBySecretHash(hashCredential(writeOnly.secret))!.scopes).toBe(JSON.stringify(["read", "write"]));
        const noScopes = inviter.service.createInvite({ baseUrl: "http://node-d.local:5001", scopes: [] });
        expect(inviter.invites.findBySecretHash(hashCredential(noScopes.secret))!.scopes).toBe("[]");
    });

    it("rejects invalid base urls and scopes without side effects", () => {
        const inviter = createNode("Inviter");
        const valid = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001" });
        const urlBefore = inviter.identity.getLocalInfo().url;
        const countBefore = inviter.db.getCell<number>("SELECT COUNT(*) FROM peer_invite");

        expect(() => inviter.service.createInvite({ baseUrl: "ftp://node-x.local" })).toThrow();
        expect(() => inviter.service.createInvite({ baseUrl: "not a url" })).toThrow();
        expect(() => inviter.service.createInvite({ baseUrl: "http://node-x.local", scopes: ["root" as ApiScope] })).toThrow();
        expect(() => inviter.service.createInvite({ baseUrl: "http://node-x.local", scopes: "read" as unknown as ApiScope[] })).toThrow();
        expect(inviter.identity.getLocalInfo().url).toBe(urlBefore);
        expect(inviter.db.getCell<number>("SELECT COUNT(*) FROM peer_invite")).toBe(countBefore);
        expect(valid.id).toBeGreaterThan(0);
    });
});

describe("pairing handshake", () => {
    it("pairs both nodes with the secret link, matching SAS and local grant scopes", async () => {
        const inviter = createNode("Inviter Node");
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001", scopes: ["read", "write"] });
        const joiner = createNode("Joiner Node", directFetch(inviter));

        const result = await joiner.service.consumeInvite({
            url: "http://node-a.local:5001/",
            kind: "secret",
            credential: invite.secret,
            myUrl: "http://node-b.local:5001/",
            grantScopes: ["admin"],
        });

        const inviterRow = inviter.identity.getIdentity();
        const joinerRow = joiner.identity.getIdentity();
        expect(result.sas).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
        expect(result.peer.node_id).toBe(inviterRow.node_id);
        expect(result.peer.name).toBe("Inviter Node");
        expect(result.peer.url).toBe("http://node-a.local:5001");
        expect(result.peer.pairing_sas).toBe(result.sas);
        expect(parseStoredPeerScopes(result.peer.scopes)).toEqual(["read", "write", "admin"]);
        expect(result.peer.ed_public_key).toBe(inviterRow.ed_public_key);
        expect(result.inviter).toEqual({
            nodeId: inviterRow.node_id,
            name: "Inviter Node",
            url: "http://node-a.local:5001",
            fingerprint: fingerprintOf(inviterRow.node_id, inviterRow.ed_public_key, inviterRow.x_public_key),
        });

        const storedOnInviter = inviter.peers.get(joinerRow.node_id)!;
        expect(storedOnInviter).toBeDefined();
        expect(storedOnInviter.name).toBe("Joiner Node");
        expect(storedOnInviter.url).toBe("http://node-b.local:5001");
        expect(storedOnInviter.ed_public_key).toBe(joinerRow.ed_public_key);
        expect(storedOnInviter.x_public_key).toBe(joinerRow.x_public_key);
        expect(storedOnInviter.pairing_sas).toBe(result.sas);
        // Inviter stores the invite scopes it grants, never the joiner-requested admin grant.
        expect(parseStoredPeerScopes(storedOnInviter.scopes)).toEqual(["read", "write"]);
        expect(joiner.peers.get(inviterRow.node_id)!.pairing_sas).toBe(result.sas);
        expect(inviter.peers.list()).toHaveLength(1);
        expect(joiner.peers.list()).toHaveLength(1);
        expect(inviter.identity.getLocalInfo().url).toBe("http://node-a.local:5001");
        expect(joiner.identity.getLocalInfo().url).toBe("http://node-b.local:5001");

        const usedInvite = inviter.invites.findBySecretHash(hashCredential(invite.secret))!;
        expect(usedInvite.used_at).toBeTruthy();
        expect(usedInvite.used_by_node_id).toBe(joinerRow.node_id);
        expect(Number.isFinite(Date.parse(usedInvite.used_at!))).toBe(true);
    });

    it("pairs with a formatted code, defaults to all scopes and sends no url without myUrl", async () => {
        const inviter = createNode("Inviter");
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001" });
        const joiner = createNode("Joiner", directFetch(inviter));

        const result = await joiner.service.consumeInvite({
            url: "http://node-a.local:5001",
            kind: "code",
            credential: "  " + invite.code.toLowerCase() + "  ",
        });

        const inviterRow = inviter.identity.getIdentity();
        const joinerRow = joiner.identity.getIdentity();
        expect(result.peer.node_id).toBe(inviterRow.node_id);
        expect(result.peer.url).toBe("http://node-a.local:5001");
        expect(parseStoredPeerScopes(result.peer.scopes)).toEqual(["read", "write", "admin"]);
        const inviterPeer = inviter.peers.get(joinerRow.node_id)!;
        expect(inviterPeer.url).toBeNull();
        expect(parseStoredPeerScopes(inviterPeer.scopes)).toEqual(["read", "write", "admin"]);
        expect(inviterPeer.pairing_sas).toBe(result.sas);
        expect(joiner.identity.getLocalInfo().url).toBeNull();
        const used = inviter.invites.findByCodeHash(hashCredential(normalizePairCode(invite.code)))!;
        expect(used.used_by_node_id).toBe(joinerRow.node_id);
    });

    it("makes invites single-use and never overwrites the stored peer on replay", async () => {
        const inviter = createNode("Inviter");
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001", scopes: ["read"] });
        const joiner = createNode("Joiner", directFetch(inviter));
        const input = {
            url: "http://node-a.local:5001",
            kind: "secret" as const,
            credential: invite.secret,
            myUrl: "http://node-b.local:5001",
        };
        const first = await joiner.service.consumeInvite(input);
        expect(inviter.peers.list()).toHaveLength(1);
        expect(joiner.peers.list()).toHaveLength(1);
        const inviterPeerBefore = inviter.peers.get(joiner.identity.getIdentity().node_id)!;
        const joinerPeerBefore = joiner.peers.get(inviter.identity.getIdentity().node_id)!;

        await expect(joiner.service.consumeInvite(input)).rejects.toMatchObject({ code: "invalid_invite" });
        expect(inviter.peers.list()).toHaveLength(1);
        expect(joiner.peers.list()).toHaveLength(1);
        expect(inviter.peers.get(joiner.identity.getIdentity().node_id)).toEqual(inviterPeerBefore);
        expect(joiner.peers.get(inviter.identity.getIdentity().node_id)).toEqual(joinerPeerBefore);

        const otherJoiner = createNode("Other Joiner", directFetch(inviter, "203.0.113.9"));
        await expect(otherJoiner.service.consumeInvite({ ...input, myUrl: "http://node-c.local:5001" })).rejects.toMatchObject({
            code: "invalid_invite",
        });
        expect(inviter.peers.list()).toHaveLength(1);
        expect(otherJoiner.peers.list()).toEqual([]);
        expect(first.sas).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    });
});

describe("PairingService.acceptPairRequest", () => {
    it("rejects malformed bodies, unknown credentials, expired invites and tampered envelopes", async () => {
        const inviter = createNode("Inviter");
        const joiner = createNode("Joiner");

        const malformed: unknown[] = [
            null,
            undefined,
            [],
            {},
            { v: 2, kind: "secret", credential: "x", nonce: "n", data: "d" },
            { v: 1, kind: "magic", credential: "x", nonce: "n", data: "d" },
            { v: 1, kind: "secret", credential: "", nonce: "n", data: "d" },
            { v: 1, kind: "secret", credential: "x", nonce: "", data: "d" },
            { v: 1, kind: "secret", credential: "x", nonce: "n", data: "" },
        ];
        for (const body of malformed) {
            await expect(inviter.service.acceptPairRequest(body, "198.51.100.1")).rejects.toMatchObject({
                code: "invalid_invite",
            });
        }
        expect(inviter.peers.list()).toEqual([]);

        // Valid shape but no matching invite hash.
        const unknown = buildPairRequest(joiner, "secret", "not-a-real-secret");
        await expect(inviter.service.acceptPairRequest(unknown.body, "198.51.100.2")).rejects.toMatchObject({
            code: "invalid_invite",
        });

        // Expired invite row.
        const expiredSecret = "expired-secret-value";
        const expiredCode = "AAAA-BBBB-CCCC-DDDD";
        inviter.invites.insert({
            secretHash: hashCredential(expiredSecret),
            codeHash: hashCredential(normalizePairCode(expiredCode)),
            scopes: JSON.stringify(["read"]),
            createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
            expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
        });
        const expiredRequest = buildPairRequest(joiner, "secret", expiredSecret);
        await expect(inviter.service.acceptPairRequest(expiredRequest.body, "198.51.100.3")).rejects.toMatchObject({
            code: "invalid_invite",
        });
        expect(inviter.peers.list()).toEqual([]);

        // Tampered envelope, wrong nonce and wrong key on a valid invite do not consume it.
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001", scopes: ["read"] });
        const valid = buildPairRequest(joiner, "secret", invite.secret);
        const tamperedData = { ...valid.body, data: tamperBase64Url(valid.body.data) };
        await expect(inviter.service.acceptPairRequest(tamperedData, "198.51.100.4")).rejects.toMatchObject({
            code: "invalid_invite",
        });
        const wrongNonce = { ...valid.body, nonce: Buffer.alloc(12, 1).toString("base64url") };
        await expect(inviter.service.acceptPairRequest(wrongNonce, "198.51.100.5")).rejects.toMatchObject({
            code: "invalid_invite",
        });
        const wrongKey = buildPairRequest(joiner, "secret", "wrong-secret");
        await expect(
            inviter.service.acceptPairRequest({ ...wrongKey.body, credential: invite.secret }, "198.51.100.6"),
        ).rejects.toMatchObject({ code: "invalid_invite" });
        expect(inviter.invites.findBySecretHash(hashCredential(invite.secret))!.used_at).toBeNull();
        expect(inviter.peers.list()).toEqual([]);

        // The same invite still works once a valid request arrives.
        const accepted = await inviter.service.acceptPairRequest(valid.body, "198.51.100.7");
        expect(accepted.peer.node_id).toBe(joiner.identity.getIdentity().node_id);
        expect(inviter.peers.list()).toHaveLength(1);
        expect(inviter.invites.findBySecretHash(hashCredential(invite.secret))!.used_at).toBeTruthy();
        // Expired invites are cleaned up by a successful pairing.
        expect(inviter.invites.findBySecretHash(hashCredential(expiredSecret))).toBeUndefined();
        // Replaying the consumed invite is rejected.
        await expect(inviter.service.acceptPairRequest(valid.body, "198.51.100.8")).rejects.toMatchObject({
            code: "invalid_invite",
        });
    });

    it("validates decrypted payload fields without consuming the invite", async () => {
        const inviter = createNode("Inviter");
        const joiner = createNode("Joiner");
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001", scopes: ["read"] });
        const inviterRow = inviter.identity.getIdentity();
        const shortKey = Buffer.alloc(31).toString("base64url");
        const cases: Array<[string, Record<string, unknown>]> = [
            ["empty nodeId", { nodeId: "   " }],
            ["self nodeId", { nodeId: inviterRow.node_id }],
            ["empty name", { name: "   " }],
            ["long name", { name: "x".repeat(65) }],
            ["bad ed25519 key", { edPublicKey: "short" }],
            ["bad x25519 key", { xPublicKey: shortKey }],
            ["bad url", { url: "ftp://node-b.local" }],
            ["missing url", { url: undefined }],
            ["empty nonce", { nonce: "" }],
            ["bad scopes", { grantScopes: ["root"] }],
            ["non-array scopes", { grantScopes: "read" }],
        ];
        let ip = 20;
        for (const [label, overrides] of cases) {
            const request = buildPairRequest(joiner, "secret", invite.secret, overrides);
            await expect(inviter.service.acceptPairRequest(request.body, "203.0.113." + ip), label).rejects.toMatchObject({
                code: "invalid_invite",
            });
            ip += 1;
        }
        expect(inviter.peers.list()).toEqual([]);
        expect(inviter.invites.findBySecretHash(hashCredential(invite.secret))!.used_at).toBeNull();

        const valid = buildPairRequest(joiner, "secret", invite.secret);
        const accepted = await inviter.service.acceptPairRequest(valid.body, "203.0.113.99");
        expect(accepted.peer.node_id).toBe(joiner.identity.getIdentity().node_id);
        expect(inviter.invites.findBySecretHash(hashCredential(invite.secret))!.used_at).toBeTruthy();
    });

    it("rate limits failed attempts per IP and leaves other IPs working", async () => {
        const inviter = createNode("Inviter");
        const joiner = createNode("Joiner");
        const invite = inviter.service.createInvite({ baseUrl: "http://node-a.local:5001", scopes: ["read"] });
        const wrong = buildPairRequest(joiner, "secret", "wrong-secret");
        for (let attempt = 0; attempt < 9; attempt++) {
            await expect(inviter.service.acceptPairRequest(wrong.body, "192.0.2.10")).rejects.toMatchObject({
                code: "invalid_invite",
            });
        }
        // The 10th failure is counted; the 11th request from that IP is rate limited.
        await expect(inviter.service.acceptPairRequest(wrong.body, "192.0.2.10")).rejects.toMatchObject({
            code: "invalid_invite",
        });
        const valid = buildPairRequest(joiner, "secret", invite.secret);
        await expect(inviter.service.acceptPairRequest(valid.body, "192.0.2.10")).rejects.toMatchObject({
            code: "rate_limited",
        });
        expect(inviter.peers.list()).toEqual([]);
        expect(inviter.invites.findBySecretHash(hashCredential(invite.secret))!.used_at).toBeNull();

        const accepted = await inviter.service.acceptPairRequest(valid.body, "192.0.2.11");
        expect(accepted.peer.node_id).toBe(joiner.identity.getIdentity().node_id);
        expect(inviter.peers.list()).toHaveLength(1);
    });
});

const baseInput = {
    url: "http://node-a.local:5001",
    kind: "secret" as const,
    credential: "some-secret",
    myUrl: "http://node-b.local:5001",
};

async function consumeFailure(fetchImpl: typeof fetch, input: Parameters<PairingService["consumeInvite"]>[0]) {
    const joiner = createNode("Joiner", fetchImpl);
    let caught: unknown;
    try {
        await joiner.service.consumeInvite(input);
    } catch (error) {
        caught = error;
    }
    expect(caught).toBeInstanceOf(PairingError);
    expect(joiner.peers.list()).toEqual([]);
    expect(joiner.identity.getLocalInfo().url).toBeNull();
    return (caught as PairingError).code;
}

describe("PairingService.consumeInvite errors", () => {
    it("maps network failures, error responses and bad responses to PairingError codes", async () => {
        const rejectingFetch = (async () => {
            throw new Error("ECONNREFUSED");
        }) as typeof fetch;
        expect(await consumeFailure(rejectingFetch, baseInput)).toBe("unreachable");

        expect(
            await consumeFailure(respondingFetch({ status: 400, errorBody: JSON.stringify({ error: "invalid_invite" }) }), baseInput),
        ).toBe("invalid_invite");
        expect(
            await consumeFailure(respondingFetch({ status: 429, errorBody: JSON.stringify({ error: "rate_limited" }) }), baseInput),
        ).toBe("rate_limited");
        expect(await consumeFailure(respondingFetch({ status: 429, errorBody: "slow down" }), baseInput)).toBe("rate_limited");
        expect(await consumeFailure(respondingFetch({ status: 500, errorBody: "boom" }), baseInput)).toBe("pairing_failed");
        expect(await consumeFailure(respondingFetch({ rawBody: "not json", status: 200 }), baseInput)).toBe("pairing_failed");
        expect(await consumeFailure(respondingFetch({ rawBody: JSON.stringify({}), status: 200 }), baseInput)).toBe("pairing_failed");
        expect(
            await consumeFailure(respondingFetch({ rawBody: JSON.stringify({ v: 1, nonce: "x", data: "y" }), status: 200 }), baseInput),
        ).toBe("pairing_failed");
    });

    // Each invalid payload builds a fresh node (SQLite migrations + fresh key generation);
    // Windows runs the 14 encrypted round trips well over the default 5 s test timeout.
    it("rejects tampered responses and invalid response payloads", async () => {
        const tamperedData = respondingFetch({
            envelope: (valid) => ({ ...valid, data: tamperBase64Url(valid.data) }),
        });
        expect(await consumeFailure(tamperedData, baseInput)).toBe("pairing_failed");

        const tamperedNonce = respondingFetch({
            envelope: (valid) => ({ ...valid, nonce: Buffer.alloc(12, 2).toString("base64url") }),
        });
        expect(await consumeFailure(tamperedNonce, baseInput)).toBe("pairing_failed");

        const invalidPayloads: Array<Record<string, unknown> | ((requestPayload: Record<string, unknown>) => Record<string, unknown>)> = [
            { v: 2 },
            { nodeId: "" },
            (requestPayload) => ({ nodeId: requestPayload.nodeId }),
            { name: "   " },
            { name: "x".repeat(65) },
            { edPublicKey: "short" },
            { xPublicKey: Buffer.alloc(31).toString("base64url") },
            { url: "ftp://node-a.local" },
            { url: undefined },
            { nonce: "" },
            { grantScopes: ["root"] },
            { grantScopes: "read" },
        ];
        for (const payload of invalidPayloads) {
            expect(await consumeFailure(respondingFetch({ payload }), baseInput)).toBe("pairing_failed");
        }
    }, 30_000);

    it("validates local input before calling fetch", async () => {
        const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
        const joiner = createNode("Joiner", fetchMock as unknown as typeof fetch);
        await expect(joiner.service.consumeInvite({ ...baseInput, url: "ftp://bad" })).rejects.toMatchObject({
            code: "pairing_failed",
        });
        await expect(joiner.service.consumeInvite({ ...baseInput, myUrl: "ftp://bad" })).rejects.toMatchObject({
            code: "pairing_failed",
        });
        await expect(joiner.service.consumeInvite({ ...baseInput, grantScopes: ["root" as ApiScope] })).rejects.toMatchObject({
            code: "pairing_failed",
        });
        await expect(joiner.service.consumeInvite({ ...baseInput, credential: "   " })).rejects.toMatchObject({
            code: "invalid_invite",
        });
        await expect(joiner.service.consumeInvite({ ...baseInput, kind: "magic" as unknown as "secret" })).rejects.toMatchObject({
            code: "pairing_failed",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(joiner.peers.list()).toEqual([]);
        expect(joiner.identity.getLocalInfo().url).toBeNull();
    });
});

describe("parsePairRequestBody", () => {
    it("accepts valid bodies and rejects bad shapes and sizes", () => {
        const valid = { v: 1, kind: "secret", credential: "credential", nonce: "nonce", data: "data" };
        expect(parsePairRequestBody(valid)).toEqual(valid);
        expect(() => parsePairRequestBody(null)).toThrow();
        expect(() => parsePairRequestBody([])).toThrow();
        expect(() => parsePairRequestBody({ ...valid, v: 2 })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, kind: "magic" })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, credential: "   " })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, credential: "x".repeat(513) })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, nonce: "" })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, data: "" })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, data: "x".repeat(16 * 1024 + 1) })).toThrow();
        expect(() => parsePairRequestBody({ ...valid, extra: "x".repeat(64 * 1024) })).toThrow();
    });
});
