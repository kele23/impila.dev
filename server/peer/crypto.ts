import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PAIR_SECRET_BYTES = 32;
const PAIR_CODE_BYTES = 10;
const PAIRING_NONCE_BYTES = 12;
const PAIRING_KEY_BYTES = 32;
const PAIRING_SAS_BYTES = 5;
const FINGERPRINT_BYTES = 16;

export interface NodeKeyPair {
    edPrivateKey: string;
    edPublicKey: string;
    xPrivateKey: string;
    xPublicKey: string;
}

export interface PeerPublicIdentity {
    nodeId: string;
    edPublicKey: string;
    xPublicKey: string;
}

export interface LocalPeerIdentity extends PeerPublicIdentity {
    edPrivateKey: string;
    xPrivateKey: string;
}

export interface PairSasInput {
    inviter: { nodeId: string; edPublicKey: string; xPublicKey: string; nonce: string };
    joiner: { nodeId: string; edPublicKey: string; xPublicKey: string; nonce: string };
}

function encodeBase64Url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

function decodeBase64Url(value: string): Buffer {
    if (value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(value)) {
        throw new Error("Invalid base64url value");
    }
    return Buffer.from(value, "base64url");
}

function encodeBase32(bytes: Uint8Array): string {
    let output = "";
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            output += BASE32_ALPHABET[(buffer >>> bits) & 31];
        }
    }
    if (bits > 0) {
        output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
    }
    return output;
}

function groupCode(code: string, size: number): string {
    const groups: string[] = [];
    for (let index = 0; index < code.length; index += size) {
        groups.push(code.slice(index, index + size));
    }
    return groups.join("-");
}

/** Generate a fresh Ed25519 + X25519 node key pair (all values base64url, no padding). */
export function generateNodeKeys(): NodeKeyPair {
    const ed = ed25519.keygen();
    const x = x25519.keygen();
    return {
        edPrivateKey: encodeBase64Url(ed.secretKey),
        edPublicKey: encodeBase64Url(ed.publicKey),
        xPrivateKey: encodeBase64Url(x.secretKey),
        xPublicKey: encodeBase64Url(x.publicKey),
    };
}

/**
 * Node fingerprint: uppercase hex of the first 16 bytes of
 * sha256('impila-node-fingerprint-v1|' + nodeId + '|' + ed + '|' + x), grouped in 4-char groups.
 */
export function fingerprintOf(nodeId: string, edPublicKey: string, xPublicKey: string): string {
    const digest = createHash("sha256")
        .update("impila-node-fingerprint-v1|" + nodeId + "|" + edPublicKey + "|" + xPublicKey, "utf8")
        .digest();
    const hex = digest.subarray(0, FINGERPRINT_BYTES).toString("hex").toUpperCase();
    return groupCode(hex, 4);
}

/** 32 random bytes as base64url (43 characters). */
export function generatePairSecret(): string {
    return encodeBase64Url(randomBytes(PAIR_SECRET_BYTES));
}

/** 10 random bytes as base32 (A-Z2-7), formatted as XXXX-XXXX-XXXX-XXXX. */
export function generatePairCode(): string {
    return formatPairCode(encodeBase32(randomBytes(PAIR_CODE_BYTES)));
}

/** Uppercase and strip every character outside A-Z0-9. */
export function normalizePairCode(code: string): string {
    return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Normalize and group a pairing code (or SAS) in groups of 4 joined by '-'. */
export function formatPairCode(code: string): string {
    return groupCode(normalizePairCode(code), 4);
}

/** Lowercase hex SHA-256 of the UTF-8 canonical credential. */
export function hashCredential(canonicalCredential: string): string {
    return createHash("sha256").update(canonicalCredential, "utf8").digest("hex");
}

/** HKDF-SHA256 pairing key: ikm=utf8(canonical), salt='impila-pair-v1', info='impila-pair-key', 32 bytes. */
export function derivePairingKey(canonicalCredential: string): Uint8Array {
    const derived = hkdfSync(
        "sha256",
        Buffer.from(canonicalCredential, "utf8"),
        Buffer.from("impila-pair-v1", "utf8"),
        Buffer.from("impila-pair-key", "utf8"),
        PAIRING_KEY_BYTES,
    );
    return new Uint8Array(derived);
}

/** Encrypt a JSON payload with ChaCha20-Poly1305 and a random 12-byte nonce. */
export function encryptPairingPayload(key: Uint8Array, payload: unknown, aad: string): { nonce: string; data: string } {
    if (key.length !== PAIRING_KEY_BYTES) {
        throw new Error("Pairing key must be 32 bytes");
    }
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) {
        throw new Error("Pairing payload is not JSON-serializable");
    }
    const nonce = randomBytes(PAIRING_NONCE_BYTES);
    const plaintext = Buffer.from(serialized, "utf8");
    const ciphertext = chacha20poly1305(key, nonce, Buffer.from(aad, "utf8")).encrypt(plaintext);
    return { nonce: encodeBase64Url(nonce), data: encodeBase64Url(ciphertext) };
}

/** Decrypt a pairing envelope; throws on malformed input, wrong key/AAD or invalid ciphertext. */
export function decryptPairingPayload(key: Uint8Array, envelope: { nonce: string; data: string }, aad: string): unknown {
    if (key.length !== PAIRING_KEY_BYTES) {
        throw new Error("Pairing key must be 32 bytes");
    }
    if (!envelope || typeof envelope.nonce !== "string" || typeof envelope.data !== "string") {
        throw new Error("Invalid pairing envelope");
    }
    const nonce = decodeBase64Url(envelope.nonce);
    if (nonce.length !== PAIRING_NONCE_BYTES) {
        throw new Error("Invalid pairing nonce");
    }
    const data = decodeBase64Url(envelope.data);
    const plaintext = chacha20poly1305(key, nonce, Buffer.from(aad, "utf8")).decrypt(data);
    return JSON.parse(Buffer.from(plaintext).toString("utf8")) as unknown;
}

/** Short authentication string: 5 digest bytes base32, formatted XXXX-XXXX. */
export function computePairingSas(input: PairSasInput): string {
    const canonical = [
        "impila-pair-sas-v1",
        input.inviter.nodeId,
        input.inviter.edPublicKey,
        input.inviter.xPublicKey,
        input.inviter.nonce,
        input.joiner.nodeId,
        input.joiner.edPublicKey,
        input.joiner.xPublicKey,
        input.joiner.nonce,
    ].join("|");
    const digest = createHash("sha256").update(canonical, "utf8").digest();
    const code = encodeBase32(digest.subarray(0, PAIRING_SAS_BYTES));
    return groupCode(code, 4);
}

/** Constant-time-ish equality comparison of two strings (via fixed-size digests). */
export function timingSafeStringEqual(a: string, b: string): boolean {
    const aDigest = createHash("sha256").update(a, "utf8").digest();
    const bDigest = createHash("sha256").update(b, "utf8").digest();
    return timingSafeEqual(aDigest, bDigest);
}

const peerMessageEncoder = new TextEncoder();

/** Sign a discovery message with the node's Ed25519 private key (base64url signature). */
export function signPeerMessage(edPrivateKey: string, message: string): string {
    const privateKey = decodeBase64Url(edPrivateKey);
    if (privateKey.length !== 32) {
        throw new Error("Invalid Ed25519 private key");
    }
    return encodeBase64Url(ed25519.sign(peerMessageEncoder.encode(message), privateKey));
}

/** Verify a discovery message signature against a pinned/base64url Ed25519 public key. */
export function verifyPeerMessage(edPublicKey: string, message: string, signature: string): boolean {
    try {
        const publicKey = decodeBase64Url(edPublicKey);
        const signatureBytes = decodeBase64Url(signature);
        if (publicKey.length !== 32 || signatureBytes.length !== 64) {
            return false;
        }
        return ed25519.verify(signatureBytes, peerMessageEncoder.encode(message), publicKey);
    } catch {
        return false;
    }
}
