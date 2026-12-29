import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { GatewayCredential, GatewayPeerDescriptor, GatewaySettings } from "../../common/gateway";
import type { NodeIdentityRepository, NodeIdentityRow } from "../db/repositories";
import { fingerprintOf, generateNodeKeys, issueGatewayCredential, verifyGatewayCredential, type LocalPeerIdentity } from "../peer/crypto";
import type { LocalNodeInfo } from "./peers";

export const MAX_NODE_NAME_LENGTH = 64;
export const GATEWAY_CREDENTIAL_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
export const GATEWAY_CREDENTIAL_ROTATE_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;
export const GATEWAY_CREDENTIAL_NOT_BEFORE_SKEW_MS = 5 * 60 * 1000;
/** Bytes of randomness in the gateway internal API bearer token (base64url encoded). */
export const GATEWAY_INTERNAL_TOKEN_BYTES = 32;

/** Server-internal view of the local gateway data plane identity (includes private keys). */
export interface GatewayIdentity {
    nodeId: string;
    edPrivateKey: string;
    edPublicKey: string;
    xPrivateKey: string;
    xPublicKey: string;
    credential: GatewayCredential;
    notBefore: string;
    expiresAt: string;
}

/** Build the peer-facing descriptor advertised when the gateway data plane is usable. */
export function localGatewayDescriptor(
    identity: GatewayIdentity,
    settings: Pick<GatewaySettings, "enabled" | "dataUdpPort" | "dataWsPort">,
): GatewayPeerDescriptor | null {
    if (!settings.enabled || settings.dataUdpPort === null || settings.dataWsPort === null) {
        return null;
    }
    return {
        credential: identity.credential,
        udpPort: settings.dataUdpPort,
        wsPort: settings.dataWsPort,
    };
}

/**
 * Normalize an http(s) base URL: no credentials, query or fragment, trailing
 * slashes stripped. A path prefix is preserved so reverse-proxied nodes work.
 */
export function normalizeBaseUrl(raw: string): string {
    if (typeof raw !== "string") {
        throw new Error("URL must be a string");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new Error("URL must be an http or https base URL");
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error("URL must be a valid http or https base URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("URL must use http or https");
    }
    if (parsed.username || parsed.password) {
        throw new Error("URL must not include credentials");
    }
    if (parsed.search || parsed.hash) {
        throw new Error("URL must not include a query or fragment");
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.origin + pathname;
}

function sanitizeHostname(raw: string): string {
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    return cleaned.length > 0 ? cleaned.slice(0, MAX_NODE_NAME_LENGTH) : "impila-node";
}

export function validateNodeName(name: string): string {
    if (typeof name !== "string") {
        throw new Error("Name must be a string");
    }
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_NODE_NAME_LENGTH) {
        throw new Error("Name must be between 1 and 64 characters");
    }
    return trimmed;
}

/** Local node identity persisted in the single-row node_identity table. */
export class NodeIdentityService {
    constructor(private repo: NodeIdentityRepository) {}

    /** Lazily creates the local identity on first access. */
    getIdentity(): NodeIdentityRow {
        const existing = this.repo.get();
        if (existing) {
            return existing;
        }
        const keys = generateNodeKeys();
        const now = new Date().toISOString();
        return this.repo.insert({
            nodeId: randomUUID(),
            name: sanitizeHostname(hostname()),
            url: null,
            edPrivateKey: keys.edPrivateKey,
            edPublicKey: keys.edPublicKey,
            xPrivateKey: keys.xPrivateKey,
            xPublicKey: keys.xPublicKey,
            createdAt: now,
            updatedAt: now,
        });
    }

    /** Server-internal only: includes private keys. Never send to a browser. */
    getLocalPeerIdentity(): LocalPeerIdentity {
        const row = this.getIdentity();
        return {
            nodeId: row.node_id,
            edPrivateKey: row.ed_private_key,
            edPublicKey: row.ed_public_key,
            xPrivateKey: row.x_private_key,
            xPublicKey: row.x_public_key,
        };
    }

    getLocalInfo(): LocalNodeInfo {
        const row = this.getIdentity();
        return {
            nodeId: row.node_id,
            name: row.name,
            url: row.url,
            fingerprint: fingerprintOf(row.node_id, row.ed_public_key, row.x_public_key),
        };
    }

    updateName(name: string): void {
        const trimmed = validateNodeName(name);
        const row = this.getIdentity();
        this.repo.update(row.id, { name: trimmed, updatedAt: new Date().toISOString() });
    }

    setUrl(url: string): void {
        const normalized = normalizeBaseUrl(url);
        const row = this.getIdentity();
        this.repo.update(row.id, { url: normalized, updatedAt: new Date().toISOString() });
    }

    /**
     * Return the gateway data plane identity, creating its key pair and credential
     * on first use and re-signing the credential shortly before it expires.
     * Server-internal only: private keys never leave the server.
     */
    getOrCreateGatewayIdentity(now: number = Date.now()): GatewayIdentity {
        const row = this.getIdentity();
        let gatewayEdPrivateKey = row.gateway_ed_private_key;
        let gatewayEdPublicKey = row.gateway_ed_public_key;
        let gatewayXPrivateKey = row.gateway_x_private_key;
        let gatewayXPublicKey = row.gateway_x_public_key;
        let notBefore = row.gateway_credential_not_before;
        let expiresAt = row.gateway_credential_expires_at;
        let dirty = false;
        if (!gatewayEdPrivateKey || !gatewayEdPublicKey || !gatewayXPrivateKey || !gatewayXPublicKey) {
            const keys = generateNodeKeys();
            gatewayEdPrivateKey = keys.edPrivateKey;
            gatewayEdPublicKey = keys.edPublicKey;
            gatewayXPrivateKey = keys.xPrivateKey;
            gatewayXPublicKey = keys.xPublicKey;
            dirty = true;
        }
        const buildCredential = () =>
            issueGatewayCredential({
                nodeId: row.node_id,
                gatewayEdPublicKey: gatewayEdPublicKey as string,
                gatewayXPublicKey: gatewayXPublicKey as string,
                identityEdPrivateKey: row.ed_private_key,
                notBefore: notBefore as string,
                expiresAt: expiresAt as string,
            });
        const needsRotation = (): boolean => {
            if (dirty || !notBefore || !expiresAt) {
                return true;
            }
            const notBeforeMs = Date.parse(notBefore);
            const expiresAtMs = Date.parse(expiresAt);
            if (!Number.isFinite(notBeforeMs) || !Number.isFinite(expiresAtMs)) {
                return true;
            }
            if (notBeforeMs > now + GATEWAY_CREDENTIAL_NOT_BEFORE_SKEW_MS) {
                return true;
            }
            return expiresAtMs - now < GATEWAY_CREDENTIAL_ROTATE_BEFORE_MS;
        };
        let credential: GatewayCredential | null = null;
        if (!needsRotation()) {
            try {
                const candidate = buildCredential();
                if (
                    verifyGatewayCredential(candidate, row.ed_public_key, {
                        expectedNodeId: row.node_id,
                        now,
                    }).ok
                ) {
                    credential = candidate;
                }
            } catch {
                credential = null;
            }
        }
        if (!credential) {
            notBefore = new Date(now - GATEWAY_CREDENTIAL_NOT_BEFORE_SKEW_MS).toISOString();
            expiresAt = new Date(now + GATEWAY_CREDENTIAL_VALIDITY_MS).toISOString();
            dirty = true;
            credential = buildCredential();
        }
        if (dirty) {
            this.repo.updateGatewayIdentity(row.id, {
                gatewayEdPrivateKey: gatewayEdPrivateKey as string,
                gatewayEdPublicKey: gatewayEdPublicKey as string,
                gatewayXPrivateKey: gatewayXPrivateKey as string,
                gatewayXPublicKey: gatewayXPublicKey as string,
                gatewayCredentialNotBefore: notBefore as string,
                gatewayCredentialExpiresAt: expiresAt as string,
                updatedAt: new Date(now).toISOString(),
            });
        }
        return {
            nodeId: row.node_id,
            edPrivateKey: gatewayEdPrivateKey as string,
            edPublicKey: gatewayEdPublicKey as string,
            xPrivateKey: gatewayXPrivateKey as string,
            xPublicKey: gatewayXPublicKey as string,
            credential,
            notBefore: notBefore as string,
            expiresAt: expiresAt as string,
        };
    }

    /** Internal callers: current gateway data plane identity (creates/rotates as needed). */
    getGatewayIdentity(now: number = Date.now()): GatewayIdentity {
        return this.getOrCreateGatewayIdentity(now);
    }

    /**
     * Internal bearer token authorizing the local gateway container against the
     * certificate store API. Generated lazily and kept stable across restarts.
     * Server-internal only: never sent to browsers, logs or peer descriptors.
     */
    getOrCreateGatewayInternalToken(): string {
        const row = this.getIdentity();
        const existing = row.gateway_internal_token;
        if (typeof existing === "string" && existing.length >= 32) {
            return existing;
        }
        const token = randomBytes(GATEWAY_INTERNAL_TOKEN_BYTES).toString("base64url");
        this.repo.updateGatewayInternalToken(row.id, token, new Date().toISOString());
        return token;
    }
}
