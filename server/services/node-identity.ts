import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { NodeIdentityRepository, NodeIdentityRow } from "../db/repositories";
import { fingerprintOf, generateNodeKeys, type LocalPeerIdentity } from "../peer/crypto";
import type { LocalNodeInfo } from "./peers";

export const MAX_NODE_NAME_LENGTH = 64;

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
}
