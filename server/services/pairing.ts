import { randomBytes } from "node:crypto";
import type { PeerInviteRepository, PeerInviteRow, PeerRow } from "../db/repositories";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import {
    computePairingSas,
    decryptPairingPayload,
    derivePairingKey,
    encryptPairingPayload,
    fingerprintOf,
    generatePairCode,
    generatePairSecret,
    hashCredential,
    normalizePairCode,
} from "../peer/crypto";
import { API_SCOPES, type ApiScope } from "./api-tokens";
import { normalizeBaseUrl, type NodeIdentityService } from "./node-identity";
import { normalizePeerScopes, type LocalNodeInfo, type PeerService } from "./peers";

export type PairingErrorCode = "invalid_invite" | "unreachable" | "pairing_failed" | "rate_limited";

export class PairingError extends Error {
    readonly code: PairingErrorCode;

    constructor(code: PairingErrorCode, message?: string) {
        super(message ?? code);
        this.name = "PairingError";
        this.code = code;
    }
}

export const MAX_PAIR_BODY_BYTES = 64 * 1024;

const INVITE_TTL_MS = 10 * 60 * 1000;
const MAX_CREDENTIAL_LENGTH = 512;
const MAX_ENVELOPE_LENGTH = 16 * 1024;
const MAX_NONCE_LENGTH = 256;
const FAILED_ATTEMPTS_PER_MINUTE = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const PAIR_REQUEST_AAD = "impila-pair-request-v1";
const PAIR_RESPONSE_AAD = "impila-pair-response-v1";
const HTTP_TIMEOUT_MS = 10_000;
const MAX_NODE_ID_LENGTH = 128;
const MAX_PAYLOAD_NAME_LENGTH = 64;
const KEY_LENGTH = 43;

export interface PairRequestBody {
    v: 1;
    kind: "secret" | "code";
    credential: string;
    nonce: string;
    data: string;
}

interface PairPayload {
    v: 1;
    nodeId: string;
    name: string;
    url: string | null;
    edPublicKey: string;
    xPublicKey: string;
    nonce: string;
    grantScopes: ApiScope[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBase64UrlKey(value: unknown): value is string {
    if (typeof value !== "string" || value.length !== KEY_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
        return false;
    }
    try {
        return Buffer.from(value, "base64url").length === 32;
    } catch {
        return false;
    }
}

function invalidInviteError(): PairingError {
    return new PairingError("invalid_invite", "Invalid or expired pairing invite");
}

function pairingFailedError(): PairingError {
    return new PairingError("pairing_failed", "Pairing failed");
}

function rateLimitedError(): PairingError {
    return new PairingError("rate_limited", "Too many pairing attempts. Try again later.");
}

/** Validate the HTTP request body shape and size (no credentials are logged). */
export function parsePairRequestBody(value: unknown): PairRequestBody {
    if (!isRecord(value)) {
        throw new Error("Invalid pairing request body");
    }
    let size: number;
    try {
        size = Buffer.byteLength(JSON.stringify(value), "utf8");
    } catch {
        throw new Error("Invalid pairing request body");
    }
    if (size > MAX_PAIR_BODY_BYTES) {
        throw new Error("Pairing request body is too large");
    }
    if (value.v !== 1) {
        throw new Error("Unsupported pairing protocol version");
    }
    if (value.kind !== "secret" && value.kind !== "code") {
        throw new Error("Invalid pairing credential kind");
    }
    if (typeof value.credential !== "string" || value.credential.trim().length === 0 || value.credential.length > MAX_CREDENTIAL_LENGTH) {
        throw new Error("Invalid pairing credential");
    }
    if (typeof value.nonce !== "string" || value.nonce.length === 0 || value.nonce.length > MAX_NONCE_LENGTH) {
        throw new Error("Invalid pairing envelope nonce");
    }
    if (typeof value.data !== "string" || value.data.length === 0 || value.data.length > MAX_ENVELOPE_LENGTH) {
        throw new Error("Invalid pairing envelope data");
    }
    return {
        v: 1,
        kind: value.kind,
        credential: value.credential,
        nonce: value.nonce,
        data: value.data,
    };
}

function parsePairPayload(value: unknown): PairPayload {
    if (!isRecord(value)) {
        throw new Error("Invalid pairing payload");
    }
    if (value.v !== 1) {
        throw new Error("Unsupported pairing payload version");
    }
    if (typeof value.nodeId !== "string") {
        throw new Error("Invalid nodeId");
    }
    const nodeId = value.nodeId.trim();
    if (nodeId.length === 0 || nodeId.length > MAX_NODE_ID_LENGTH) {
        throw new Error("Invalid nodeId");
    }
    if (typeof value.name !== "string") {
        throw new Error("Invalid name");
    }
    const name = value.name.trim();
    if (name.length === 0 || name.length > MAX_PAYLOAD_NAME_LENGTH) {
        throw new Error("Invalid name");
    }
    let url: string | null = null;
    if (value.url !== null) {
        if (typeof value.url !== "string") {
            throw new Error("Invalid url");
        }
        url = normalizeBaseUrl(value.url);
    }
    if (!isBase64UrlKey(value.edPublicKey)) {
        throw new Error("Invalid ed25519 public key");
    }
    if (!isBase64UrlKey(value.xPublicKey)) {
        throw new Error("Invalid x25519 public key");
    }
    if (typeof value.nonce !== "string" || value.nonce.length === 0 || value.nonce.length > MAX_NONCE_LENGTH) {
        throw new Error("Invalid nonce");
    }
    const grantScopes = normalizePeerScopes(value.grantScopes);
    return {
        v: 1,
        nodeId,
        name,
        url,
        edPublicKey: value.edPublicKey,
        xPublicKey: value.xPublicKey,
        nonce: value.nonce,
        grantScopes,
    };
}

function parseInviteScopes(row: PeerInviteRow): ApiScope[] {
    try {
        return normalizePeerScopes(JSON.parse(row.scopes) as unknown);
    } catch {
        throw new PairingError("pairing_failed", "Stored invite has invalid scopes");
    }
}

/**
 * Invite/accept pairing over an encrypted pairing AEAD. Local business rules:
 * each peer row stores the scopes the local node grants that peer. The inviter
 * therefore stores the invite scopes, never the grantScopes requested by the
 * joiner; the joiner stores its own consume-time grantScopes.
 */
export class PairingService {
    private readonly failures = new FixedWindowLimiter(FAILED_ATTEMPTS_PER_MINUTE, RATE_LIMIT_WINDOW_MS);

    constructor(
        private readonly identity: NodeIdentityService,
        private readonly peers: PeerService,
        private readonly invites: PeerInviteRepository,
        private readonly fetchImpl: typeof fetch = globalThis.fetch,
    ) {}

    createInvite(input: { baseUrl: string; scopes?: ApiScope[] }): {
        id: number;
        url: string;
        secret: string;
        code: string;
        expiresAt: string;
    } {
        const baseUrl = normalizeBaseUrl(input.baseUrl);
        const scopes = normalizePeerScopes(input.scopes ?? API_SCOPES);
        const secret = generatePairSecret();
        const code = generatePairCode();
        const now = new Date();
        const createdAt = now.toISOString();
        const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
        const invite = this.invites.insert({
            secretHash: hashCredential(secret),
            codeHash: hashCredential(normalizePairCode(code)),
            scopes: JSON.stringify(scopes),
            createdAt,
            expiresAt,
        });
        this.identity.setUrl(baseUrl);
        return { id: invite.id, url: baseUrl + "/pair#" + secret, secret, code, expiresAt };
    }

    async acceptPairRequest(body: unknown, remoteIp: string): Promise<{ response: { v: 1; nonce: string; data: string }; peer: PeerRow }> {
        const ip = remoteIp || "local";
        if (!this.failures.blocked(ip).allowed) {
            throw new PairingError("rate_limited", "Too many failed pairing attempts");
        }

        let parsed: PairRequestBody;
        try {
            parsed = parsePairRequestBody(body);
        } catch {
            this.failures.hit(ip);
            throw invalidInviteError();
        }

        try {
            return this.processPairRequest(parsed);
        } catch (error) {
            if (error instanceof PairingError && error.code === "invalid_invite") {
                this.failures.hit(ip);
            }
            throw error;
        }
    }

    private processPairRequest(request: PairRequestBody): {
        response: { v: 1; nonce: string; data: string };
        peer: PeerRow;
    } {
        const now = new Date();
        const nowIso = now.toISOString();
        const rawCredential = request.credential.trim();
        const canonical = request.kind === "secret" ? rawCredential : normalizePairCode(rawCredential);
        if (canonical.length === 0) {
            throw invalidInviteError();
        }
        const hash = hashCredential(canonical);
        const invite = request.kind === "secret" ? this.invites.findBySecretHash(hash) : this.invites.findByCodeHash(hash);
        const expiresAt = invite ? Date.parse(invite.expires_at) : Number.NaN;
        if (!invite || invite.used_at !== null || !Number.isFinite(expiresAt) || expiresAt <= now.getTime()) {
            throw invalidInviteError();
        }
        const inviteScopes = parseInviteScopes(invite);
        const key = derivePairingKey(canonical);
        let payload: PairPayload;
        try {
            const plaintext = decryptPairingPayload(key, { nonce: request.nonce, data: request.data }, PAIR_REQUEST_AAD);
            payload = parsePairPayload(plaintext);
        } catch {
            throw invalidInviteError();
        }
        const local = this.identity.getIdentity();
        if (payload.nodeId === local.node_id) {
            throw invalidInviteError();
        }
        const inviterNonce = randomBytes(16).toString("base64url");
        const pairingSas = computePairingSas({
            inviter: {
                nodeId: local.node_id,
                edPublicKey: local.ed_public_key,
                xPublicKey: local.x_public_key,
                nonce: inviterNonce,
            },
            joiner: {
                nodeId: payload.nodeId,
                edPublicKey: payload.edPublicKey,
                xPublicKey: payload.xPublicKey,
                nonce: payload.nonce,
            },
        });
        const responsePlain = {
            v: 1,
            nodeId: local.node_id,
            name: local.name,
            url: local.url,
            edPublicKey: local.ed_public_key,
            xPublicKey: local.x_public_key,
            nonce: inviterNonce,
            grantScopes: inviteScopes,
        };
        const envelope = encryptPairingPayload(key, responsePlain, PAIR_RESPONSE_AAD);
        const marked = this.invites.markUsed(invite.id, nowIso, payload.nodeId);
        if (!marked) {
            throw invalidInviteError();
        }
        const peer = this.peers.upsertFromPairing({
            nodeId: payload.nodeId,
            name: payload.name,
            url: payload.url,
            edPublicKey: payload.edPublicKey,
            xPublicKey: payload.xPublicKey,
            scopes: inviteScopes,
            pairingSas,
        });
        this.invites.deleteExpired(nowIso);
        return { response: { v: 1, nonce: envelope.nonce, data: envelope.data }, peer };
    }

    async consumeInvite(input: {
        url: string;
        kind: "secret" | "code";
        credential: string;
        myUrl?: string;
        grantScopes?: ApiScope[];
    }): Promise<{ peer: PeerRow; sas: string; inviter: LocalNodeInfo }> {
        if (input.kind !== "secret" && input.kind !== "code") {
            throw pairingFailedError();
        }
        if (
            typeof input.credential !== "string" ||
            input.credential.trim().length === 0 ||
            input.credential.length > MAX_CREDENTIAL_LENGTH
        ) {
            throw invalidInviteError();
        }
        let baseUrl: string;
        try {
            baseUrl = normalizeBaseUrl(input.url);
        } catch {
            throw pairingFailedError();
        }
        let myUrl: string | null = null;
        if (input.myUrl !== undefined) {
            try {
                myUrl = normalizeBaseUrl(input.myUrl);
            } catch {
                throw pairingFailedError();
            }
        }
        let grantScopes: ApiScope[];
        try {
            grantScopes = normalizePeerScopes(input.grantScopes ?? API_SCOPES);
        } catch {
            throw pairingFailedError();
        }
        const rawCredential = input.credential.trim();
        const canonical = input.kind === "secret" ? rawCredential : normalizePairCode(rawCredential);
        if (canonical.length === 0) {
            throw invalidInviteError();
        }

        const local = this.identity.getIdentity();
        const requestNonce = randomBytes(16).toString("base64url");
        const requestPayload: PairPayload = {
            v: 1,
            nodeId: local.node_id,
            name: local.name,
            url: myUrl ?? local.url,
            edPublicKey: local.ed_public_key,
            xPublicKey: local.x_public_key,
            nonce: requestNonce,
            grantScopes,
        };
        const key = derivePairingKey(canonical);
        const envelope = encryptPairingPayload(key, requestPayload, PAIR_REQUEST_AAD);
        const requestBody = {
            v: 1,
            kind: input.kind,
            credential: rawCredential,
            nonce: envelope.nonce,
            data: envelope.data,
        };
        let response: Response;
        try {
            response = await this.fetchImpl(baseUrl + "/api/peer/pair", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(requestBody),
                signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
            });
        } catch {
            throw new PairingError("unreachable", "Unable to reach the peer node");
        }
        if (!response.ok) {
            let remoteError = "";
            try {
                const parsed = (await response.json()) as unknown;
                if (isRecord(parsed) && typeof parsed.error === "string") {
                    remoteError = parsed.error;
                }
            } catch {
                // Non-JSON error response: map by status below.
            }
            if (response.status === 429 || remoteError === "rate_limited") {
                throw rateLimitedError();
            }
            if (response.status === 400 && remoteError === "invalid_invite") {
                throw invalidInviteError();
            }
            throw pairingFailedError();
        }

        let responseBody: unknown;
        try {
            responseBody = await response.json();
        } catch {
            throw pairingFailedError();
        }
        if (
            !isRecord(responseBody) ||
            responseBody.v !== 1 ||
            typeof responseBody.nonce !== "string" ||
            responseBody.nonce.length === 0 ||
            responseBody.nonce.length > MAX_NONCE_LENGTH ||
            typeof responseBody.data !== "string" ||
            responseBody.data.length === 0 ||
            responseBody.data.length > MAX_ENVELOPE_LENGTH
        ) {
            throw pairingFailedError();
        }
        let responsePayload: PairPayload;
        try {
            const plaintext = decryptPairingPayload(key, { nonce: responseBody.nonce, data: responseBody.data }, PAIR_RESPONSE_AAD);
            responsePayload = parsePairPayload(plaintext);
        } catch {
            throw pairingFailedError();
        }
        if (responsePayload.nodeId === local.node_id) {
            throw pairingFailedError();
        }
        const sas = computePairingSas({
            inviter: {
                nodeId: responsePayload.nodeId,
                edPublicKey: responsePayload.edPublicKey,
                xPublicKey: responsePayload.xPublicKey,
                nonce: responsePayload.nonce,
            },
            joiner: {
                nodeId: requestPayload.nodeId,
                edPublicKey: requestPayload.edPublicKey,
                xPublicKey: requestPayload.xPublicKey,
                nonce: requestPayload.nonce,
            },
        });
        const peer = this.peers.upsertFromPairing({
            nodeId: responsePayload.nodeId,
            name: responsePayload.name,
            url: responsePayload.url ?? baseUrl,
            edPublicKey: responsePayload.edPublicKey,
            xPublicKey: responsePayload.xPublicKey,
            scopes: grantScopes,
            pairingSas: sas,
        });
        if (myUrl !== null) {
            this.identity.setUrl(myUrl);
        }
        const inviter: LocalNodeInfo = {
            nodeId: responsePayload.nodeId,
            name: responsePayload.name,
            url: responsePayload.url,
            fingerprint: fingerprintOf(responsePayload.nodeId, responsePayload.edPublicKey, responsePayload.xPublicKey),
        };
        return { peer, sas, inviter };
    }
}
