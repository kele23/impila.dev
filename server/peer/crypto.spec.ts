import { describe, expect, it } from "vitest";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import {
    computePairingSas,
    decryptPairingPayload,
    derivePairingKey,
    encryptPairingPayload,
    fingerprintOf,
    formatPairCode,
    generateNodeKeys,
    generatePairCode,
    generatePairSecret,
    hashCredential,
    normalizePairCode,
    timingSafeStringEqual,
} from "./crypto";

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE32 = /^[A-Z2-7]+$/;
const encoder = new TextEncoder();

function decodeBase64Url(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, "base64url"));
}

function flipFirstByte(value: string): string {
    const bytes = decodeBase64Url(value);
    bytes[0] ^= 0x01;
    return Buffer.from(bytes).toString("base64url");
}

describe("generateNodeKeys", () => {
    it("returns base64url 32-byte keys and usable key pairs", () => {
        const keys = generateNodeKeys();
        for (const value of [keys.edPrivateKey, keys.edPublicKey, keys.xPrivateKey, keys.xPublicKey]) {
            expect(value).toMatch(BASE64URL);
            expect(value).not.toContain("=");
            expect(decodeBase64Url(value)).toHaveLength(32);
        }
        const message = encoder.encode("peer-hello");
        const signature = ed25519.sign(message, decodeBase64Url(keys.edPrivateKey));
        expect(ed25519.verify(signature, message, decodeBase64Url(keys.edPublicKey))).toBe(true);
        const peer = generateNodeKeys();
        const sharedA = x25519.getSharedSecret(decodeBase64Url(keys.xPrivateKey), decodeBase64Url(peer.xPublicKey));
        const sharedB = x25519.getSharedSecret(decodeBase64Url(peer.xPrivateKey), decodeBase64Url(keys.xPublicKey));
        expect(Buffer.from(sharedA).equals(Buffer.from(sharedB))).toBe(true);
        expect(keys).not.toEqual(generateNodeKeys());
    });
});

describe("fingerprintOf", () => {
    it("matches the documented sha256 construction and format", () => {
        expect(fingerprintOf("node-1", "ed-pub", "x-pub")).toBe("ECB7-AA51-D524-8695-54C8-C601-C135-7243");
        expect(fingerprintOf("node-1", "ed-pub", "x-pub")).toMatch(/^([0-9A-F]{4}-){7}[0-9A-F]{4}$/);
    });

    it("depends on every input", () => {
        const base = fingerprintOf("node-1", "ed-pub", "x-pub");
        expect(fingerprintOf("node-2", "ed-pub", "x-pub")).not.toBe(base);
        expect(fingerprintOf("node-1", "ed-pub-2", "x-pub")).not.toBe(base);
        expect(fingerprintOf("node-1", "ed-pub", "x-pub-2")).not.toBe(base);
    });
});

describe("pair secret and code", () => {
    it("generates a 32-byte base64url pair secret", () => {
        const secret = generatePairSecret();
        expect(secret).toMatch(BASE64URL);
        expect(secret).toHaveLength(43);
        expect(decodeBase64Url(secret)).toHaveLength(32);
        expect(generatePairSecret()).not.toBe(secret);
    });

    it("generates a formatted 16-character base32 pair code", () => {
        const code = generatePairCode();
        expect(code).toMatch(/^([A-Z2-7]{4}-){3}[A-Z2-7]{4}$/);
        expect(normalizePairCode(code)).toMatch(/^[A-Z2-7]{16}$/);
        expect(generatePairCode()).not.toBe(code);
    });

    it("normalizes and formats codes", () => {
        expect(normalizePairCode(" abcd-efgh 2345 ")).toBe("ABCDEFGH2345");
        expect(normalizePairCode("a1_b2.c3")).toBe("A1B2C3");
        expect(formatPairCode("abcdefghijklmnop")).toBe("ABCD-EFGH-IJKL-MNOP");
        expect(formatPairCode("ABCD-EFGH-IJKL-MNOP")).toBe("ABCD-EFGH-IJKL-MNOP");
        expect(formatPairCode(" abcd efgh ")).toBe("ABCD-EFGH");
        expect(formatPairCode("")).toBe("");
    });
});

describe("hashCredential", () => {
    it("returns the sha256 hex of the UTF-8 credential", () => {
        expect(hashCredential("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        expect(hashCredential("abc")).toBe(hashCredential("abc"));
        expect(hashCredential("abc")).not.toBe(hashCredential("abd"));
    });
});

describe("derivePairingKey", () => {
    it("matches the documented HKDF vector", () => {
        const key = derivePairingKey("secret-credential");
        expect(key).toBeInstanceOf(Uint8Array);
        expect(key).toHaveLength(32);
        expect(Buffer.from(key).toString("hex")).toBe("95f0302b9087fb3a24e22bce370681d806f44bb6e450ce833fdd35125331caf2");
    });

    it("derives a different key per credential", () => {
        expect(Buffer.from(derivePairingKey("a")).equals(Buffer.from(derivePairingKey("a")))).toBe(true);
        expect(Buffer.from(derivePairingKey("a")).equals(Buffer.from(derivePairingKey("b")))).toBe(false);
    });
});

describe("pairing payload AEAD", () => {
    const key = derivePairingKey("pairing-key-test");
    const payload = { v: 1, nodeId: "joiner", nested: { list: [1, 2, 3], ok: true } };

    it("round-trips JSON and emits base64url nonce/data", () => {
        const envelope = encryptPairingPayload(key, payload, "impila-pair-request-v1");
        expect(envelope.nonce).toMatch(BASE64URL);
        expect(envelope.data).toMatch(BASE64URL);
        expect(decodeBase64Url(envelope.nonce)).toHaveLength(12);
        expect(envelope.nonce.length).toBe(16);
        expect(envelope.data).not.toContain("joiner");
        expect(decryptPairingPayload(key, envelope, "impila-pair-request-v1")).toEqual(payload);
    });

    it("uses a fresh nonce on every encryption", () => {
        const first = encryptPairingPayload(key, payload, "aad");
        const second = encryptPairingPayload(key, payload, "aad");
        expect(first.nonce).not.toBe(second.nonce);
        expect(first.data).not.toBe(second.data);
    });

    it("rejects wrong AAD, wrong key and tampered ciphertext", () => {
        const envelope = encryptPairingPayload(key, payload, "impila-pair-request-v1");
        expect(() => decryptPairingPayload(key, envelope, "impila-pair-response-v1")).toThrow();
        expect(() => decryptPairingPayload(derivePairingKey("other"), envelope, "impila-pair-request-v1")).toThrow();
        expect(() =>
            decryptPairingPayload(key, { nonce: envelope.nonce, data: flipFirstByte(envelope.data) }, "impila-pair-request-v1"),
        ).toThrow();
        expect(() =>
            decryptPairingPayload(key, { nonce: flipFirstByte(envelope.nonce), data: envelope.data }, "impila-pair-request-v1"),
        ).toThrow();
        expect(() => decryptPairingPayload(key, { nonce: envelope.nonce, data: "" }, "impila-pair-request-v1")).toThrow();
        expect(() => decryptPairingPayload(key, { nonce: "AAAA", data: envelope.data }, "impila-pair-request-v1")).toThrow();
    });

    it("rejects malformed envelopes and invalid base64url", () => {
        const envelope = encryptPairingPayload(key, payload, "aad");
        expect(() => decryptPairingPayload(key, null as unknown as { nonce: string; data: string }, "aad")).toThrow();
        expect(() => decryptPairingPayload(key, { nonce: envelope.nonce, data: "not base64url!" }, "aad")).toThrow();
        expect(() => decryptPairingPayload(new Uint8Array(16), envelope, "aad")).toThrow();
    });
});

describe("computePairingSas", () => {
    const input = {
        inviter: { nodeId: "inviter-node", edPublicKey: "inv-ed", xPublicKey: "inv-x", nonce: "inv-nonce" },
        joiner: { nodeId: "joiner-node", edPublicKey: "join-ed", xPublicKey: "join-x", nonce: "join-nonce" },
    };

    it("matches the documented construction", () => {
        expect(computePairingSas(input)).toBe("XNR3-DN7N");
        expect(computePairingSas(input)).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
        expect(normalizePairCode(computePairingSas(input)).length).toBe(8);
        expect(computePairingSas(input).replace("-", "")).toMatch(BASE32);
    });

    it("binds every field and the role order", () => {
        const base = computePairingSas(input);
        expect(computePairingSas({ ...input, inviter: { ...input.inviter, nonce: "other" } })).not.toBe(base);
        expect(computePairingSas({ ...input, joiner: { ...input.joiner, xPublicKey: "other" } })).not.toBe(base);
        expect(computePairingSas({ inviter: input.joiner, joiner: input.inviter })).not.toBe(base);
    });
});

describe("timingSafeStringEqual", () => {
    it("compares strings by value", () => {
        expect(timingSafeStringEqual("same", "same")).toBe(true);
        expect(timingSafeStringEqual("", "")).toBe(true);
        expect(timingSafeStringEqual("same", "diff")).toBe(false);
        expect(timingSafeStringEqual("short", "longer")).toBe(false);
    });
});
