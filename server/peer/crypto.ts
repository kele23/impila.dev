import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { gatewayCredentialSigningString, type GatewayCredential, type GatewayPeerDescriptor } from "../../common/gateway";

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

/** Clock leeway accepted on both ends when checking gateway credential validity. */
export const GATEWAY_CREDENTIAL_LEEWAY_MS = 5 * 60 * 1000;
const GATEWAY_ED_KEY_BYTES = 32;
const GATEWAY_X_KEY_BYTES = 32;
const GATEWAY_SIGNATURE_BYTES = 64;

function decodeStrictBase64Url(value: unknown, expectedBytes: number): Buffer | null {
    if (typeof value !== "string" || value.length === 0) {
        return null;
    }
    let bytes: Buffer;
    try {
        bytes = decodeBase64Url(value);
    } catch {
        return null;
    }
    if (bytes.length !== expectedBytes || encodeBase64Url(bytes) !== value) {
        return null;
    }
    return bytes;
}

function toIsoTime(value: string | number | Date): string {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
        throw new Error("Invalid gateway credential time");
    }
    return date.toISOString();
}

export interface IssueGatewayCredentialInput {
    nodeId: string;
    gatewayEdPublicKey: string;
    gatewayXPublicKey: string;
    identityEdPrivateKey: string;
    notBefore: string | number | Date;
    expiresAt: string | number | Date;
}

/** Sign a gateway credential with the node identity Ed25519 key. */
export function issueGatewayCredential(input: IssueGatewayCredentialInput): GatewayCredential {
    if (typeof input.nodeId !== "string" || input.nodeId.length === 0) {
        throw new Error("Gateway credential node id is required");
    }
    if (!decodeStrictBase64Url(input.gatewayEdPublicKey, GATEWAY_ED_KEY_BYTES)) {
        throw new Error("Invalid gateway Ed25519 public key");
    }
    if (!decodeStrictBase64Url(input.gatewayXPublicKey, GATEWAY_X_KEY_BYTES)) {
        throw new Error("Invalid gateway X25519 public key");
    }
    const notBefore = toIsoTime(input.notBefore);
    const expiresAt = toIsoTime(input.expiresAt);
    if (Date.parse(expiresAt) <= Date.parse(notBefore)) {
        throw new Error("Gateway credential expiry must be after its start");
    }
    const payload = {
        version: 1 as const,
        nodeId: input.nodeId,
        gatewayEdPublicKey: input.gatewayEdPublicKey,
        gatewayXPublicKey: input.gatewayXPublicKey,
        notBefore,
        expiresAt,
    };
    const signature = signPeerMessage(input.identityEdPrivateKey, gatewayCredentialSigningString(payload));
    return { ...payload, signature };
}

export interface VerifyGatewayCredentialResult {
    ok: boolean;
    reason?: string;
}

/** Verify a gateway credential against the pinned node identity Ed25519 public key. */
export function verifyGatewayCredential(
    credential: unknown,
    identityEdPublicKey: string,
    options: { expectedNodeId?: string; now?: number } = {},
): VerifyGatewayCredentialResult {
    if (typeof credential !== "object" || credential === null || Array.isArray(credential)) {
        return { ok: false, reason: "credential must be an object" };
    }
    const record = credential as Record<string, unknown>;
    if (record.version !== 1) {
        return { ok: false, reason: "unsupported credential version" };
    }
    for (const field of ["nodeId", "gatewayEdPublicKey", "gatewayXPublicKey", "notBefore", "expiresAt", "signature"] as const) {
        if (typeof record[field] !== "string" || (record[field] as string).length === 0) {
            return { ok: false, reason: "missing " + field };
        }
    }
    const nodeId = record.nodeId as string;
    if (options.expectedNodeId !== undefined && nodeId !== options.expectedNodeId) {
        return { ok: false, reason: "node id mismatch" };
    }
    if (!decodeStrictBase64Url(record.gatewayEdPublicKey, GATEWAY_ED_KEY_BYTES)) {
        return { ok: false, reason: "invalid gateway Ed25519 public key" };
    }
    if (!decodeStrictBase64Url(record.gatewayXPublicKey, GATEWAY_X_KEY_BYTES)) {
        return { ok: false, reason: "invalid gateway X25519 public key" };
    }
    if (!decodeStrictBase64Url(record.signature, GATEWAY_SIGNATURE_BYTES)) {
        return { ok: false, reason: "invalid credential signature encoding" };
    }
    if (!decodeStrictBase64Url(identityEdPublicKey, GATEWAY_ED_KEY_BYTES)) {
        return { ok: false, reason: "invalid node identity public key" };
    }
    const notBefore = record.notBefore as string;
    const expiresAt = record.expiresAt as string;
    if (canonicalIsoTime(notBefore) === null || canonicalIsoTime(expiresAt) === null) {
        return { ok: false, reason: "invalid credential time" };
    }
    const notBeforeMs = Date.parse(notBefore);
    const expiresAtMs = Date.parse(expiresAt);
    if (expiresAtMs <= notBeforeMs) {
        return { ok: false, reason: "invalid credential validity window" };
    }
    const now = options.now ?? Date.now();
    if (now < notBeforeMs - GATEWAY_CREDENTIAL_LEEWAY_MS) {
        return { ok: false, reason: "credential not yet valid" };
    }
    if (now > expiresAtMs + GATEWAY_CREDENTIAL_LEEWAY_MS) {
        return { ok: false, reason: "credential expired" };
    }
    const signingString = gatewayCredentialSigningString({
        nodeId,
        gatewayEdPublicKey: record.gatewayEdPublicKey as string,
        gatewayXPublicKey: record.gatewayXPublicKey as string,
        notBefore,
        expiresAt,
    });
    if (!verifyPeerMessage(identityEdPublicKey, signingString, record.signature as string)) {
        return { ok: false, reason: "invalid credential signature" };
    }
    return { ok: true };
}

/** Validate the structural shape of a gateway peer descriptor without checking its signature. */
export function parseGatewayPeerDescriptorShape(value: unknown): GatewayPeerDescriptor | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    if (!isGatewayDescriptorPort(record.udpPort) || !isGatewayDescriptorPort(record.wsPort)) {
        return null;
    }
    const rawCredential = record.credential;
    if (typeof rawCredential !== "object" || rawCredential === null || Array.isArray(rawCredential)) {
        return null;
    }
    const credential = rawCredential as Record<string, unknown>;
    if (credential.version !== 1) {
        return null;
    }
    for (const field of ["nodeId", "gatewayEdPublicKey", "gatewayXPublicKey", "notBefore", "expiresAt", "signature"] as const) {
        if (typeof credential[field] !== "string" || (credential[field] as string).length === 0) {
            return null;
        }
    }
    return {
        credential: {
            version: 1,
            nodeId: credential.nodeId as string,
            gatewayEdPublicKey: credential.gatewayEdPublicKey as string,
            gatewayXPublicKey: credential.gatewayXPublicKey as string,
            notBefore: credential.notBefore as string,
            expiresAt: credential.expiresAt as string,
            signature: credential.signature as string,
        },
        udpPort: record.udpPort as number,
        wsPort: record.wsPort as number,
    };
}

function isGatewayDescriptorPort(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function canonicalIsoTime(value: string): string | null {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
        return null;
    }
    return parsed.toISOString() === value ? value : null;
}

export interface VerifyGatewayPeerDescriptorResult {
    descriptor: GatewayPeerDescriptor | null;
    ok: boolean;
    reason?: string;
}

/** Validate a peer gateway descriptor and its credential against the peer identity public key. */
export function verifyGatewayPeerDescriptor(
    value: unknown,
    options: { expectedNodeId: string; identityEdPublicKey: string; now?: number },
): VerifyGatewayPeerDescriptorResult {
    const descriptor = parseGatewayPeerDescriptorShape(value);
    if (!descriptor) {
        return { descriptor: null, ok: false, reason: "invalid gateway descriptor shape" };
    }
    const verified = verifyGatewayCredential(descriptor.credential, options.identityEdPublicKey, {
        expectedNodeId: options.expectedNodeId,
        now: options.now,
    });
    if (!verified.ok) {
        return { descriptor: null, ok: false, reason: verified.reason };
    }
    return { descriptor, ok: true };
}
