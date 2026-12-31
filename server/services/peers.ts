import type { PeerRepository, PeerRow } from "../db/repositories";
import { GATEWAY_CERTSTORE_CAPABILITY, type GatewayPeerDescriptor } from "../../common/gateway";
import { fingerprintOf, parseGatewayPeerDescriptorShape } from "../peer/crypto";
import { API_SCOPES, type ApiScope } from "./api-tokens";
import type { AuthzService } from "./authz";
import type { Runtime } from "../runtime";

export type PeerStatus = "online" | "connecting" | "offline";

/** Capability advertised by peers that can receive snapshot-based moves. */
export const PEER_CAPABILITY_MOVE_V2 = "move-v2";
/** Capability advertised by peers that expose a host port inventory. */
export const PEER_CAPABILITY_PORT_INVENTORY = "port-inventory-v1";
/** Capability advertised by peers that apply the optional import port-remap transfer argument. */
export const PEER_CAPABILITY_PORT_REMAP_TRANSFER = "port-remap-transfer-v1";
/** Capability advertised by peers that run the managed gateway RPC surface. */
export const PEER_CAPABILITY_GATEWAY = "gateway-v1";
/** Capability advertised by peers that expose the gateway data plane over QUIC. */
export const PEER_CAPABILITY_GATEWAY_DATA = "gateway-data-v1";
/** Capability advertised by peers that expose the gateway data plane WebSocket fallback. */
export const PEER_CAPABILITY_GATEWAY_DATA_WS = "gateway-data-ws-v1";
/** Capability advertised by peers that take part in the shared certificate store. */
export const PEER_CAPABILITY_GATEWAY_CERTSTORE = GATEWAY_CERTSTORE_CAPABILITY;
/** Capability advertised by peers that deploy and health-gate moved gateway routes. */
export const PEER_CAPABILITY_GATEWAY_MOVE = "gateway-move-v1";
/** Local capabilities advertised in the tunnel info frame. */
export const PEER_CAPABILITIES: string[] = [
    "snapshot-store",
    PEER_CAPABILITY_MOVE_V2,
    PEER_CAPABILITY_PORT_INVENTORY,
    PEER_CAPABILITY_PORT_REMAP_TRANSFER,
    PEER_CAPABILITY_GATEWAY,
    PEER_CAPABILITY_GATEWAY_DATA,
    PEER_CAPABILITY_GATEWAY_DATA_WS,
    PEER_CAPABILITY_GATEWAY_CERTSTORE,
    PEER_CAPABILITY_GATEWAY_MOVE,
];

export interface PeerInfo {
    nodeId: string;
    name: string;
    url: string | null;
    addresses: string[];
    status: PeerStatus;
    version: string | null;
    scopes: ApiScope[];
    capabilities: string[];
    fingerprint: string;
    pairingSas: string | null;
    lastSeenAt: string | null;
    createdAt: string;
}

export interface LocalNodeInfo {
    nodeId: string;
    name: string;
    url: string | null;
    fingerprint: string;
}

export interface PeerListPayload {
    local: LocalNodeInfo;
    peers: PeerInfo[];
}

/**
 * Restrict the paired-node catalog to the instances a user may use. The local
 * node metadata stays visible because the browser needs it for local views;
 * remote peer metadata (URLs, addresses, fingerprints, scopes) is only shown
 * for granted instances. Anonymous or inactive users receive no peers.
 */
export function filterPeerListForUser(payload: PeerListPayload, authz: AuthzService, userId: number | undefined): PeerListPayload {
    const user = authz.findActiveUser(userId);
    if (!user) {
        return { local: payload.local, peers: [] };
    }
    if (user.role === "admin") {
        return payload;
    }
    return {
        local: payload.local,
        peers: payload.peers.filter((peer) => authz.canAccessInstance(user, peer.nodeId)),
    };
}

const MAX_NAME_LENGTH = 64;
const MAX_CAPABILITY_LENGTH = 64;

/**
 * Validate and canonicalize peer scopes: deduplicate, expand implied scopes
 * (admin implies write and read) and return them in API_SCOPES order. An
 * empty array is allowed and grants nothing.
 */
export function normalizePeerScopes(value: unknown): ApiScope[] {
    if (!Array.isArray(value)) {
        throw new Error("Scopes must be an array of read, write, admin");
    }
    const selected = new Set<ApiScope>();
    for (const scope of value) {
        if (typeof scope !== "string" || !API_SCOPES.includes(scope as ApiScope)) {
            throw new Error("Unknown scope: " + String(scope));
        }
        selected.add(scope as ApiScope);
    }
    if (selected.has("admin")) {
        selected.add("write");
        selected.add("read");
    } else if (selected.has("write")) {
        selected.add("read");
    }
    return API_SCOPES.filter((scope) => selected.has(scope));
}

/** Parse the JSON text stored in peer.scopes, tolerating corrupt rows. */
export function parseStoredPeerScopes(raw: string): ApiScope[] {
    try {
        return normalizePeerScopes(JSON.parse(raw) as unknown);
    } catch {
        return [];
    }
}

/** Parse the JSON text stored in peer.addresses, tolerating corrupt rows. */
export function parseStoredAddresses(raw: string): string[] {
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.filter((item): item is string => typeof item === "string");
    } catch {
        return [];
    }
}

/**
 * Validate an advertised capability list: an array of short, unique strings.
 * Anything malformed is treated as no capabilities so old or broken peers
 * degrade to the legacy move protocol.
 */
export function normalizePeerCapabilities(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set<string>();
    const capabilities: string[] = [];
    for (const item of value) {
        if (typeof item !== "string" || item.length === 0 || item.length > MAX_CAPABILITY_LENGTH) {
            return [];
        }
        if (seen.has(item)) {
            continue;
        }
        seen.add(item);
        capabilities.push(item);
    }
    return capabilities;
}

/** Parse the JSON text stored in peer.capabilities, tolerating corrupt rows. */
export function parseStoredPeerCapabilities(raw: string): string[] {
    if (typeof raw !== "string") {
        return [];
    }
    try {
        return normalizePeerCapabilities(JSON.parse(raw) as unknown);
    } catch {
        return [];
    }
}

/** Parse the JSON text stored in peer.gateway_data, tolerating missing or corrupt rows. */
export function parseStoredGatewayDescriptor(raw: string | null | undefined): GatewayPeerDescriptor | null {
    if (typeof raw !== "string" || raw.length === 0) {
        return null;
    }
    try {
        return parseGatewayPeerDescriptorShape(JSON.parse(raw) as unknown);
    } catch {
        return null;
    }
}

/** True when a paired node advertised the port-inventory capability. */
export function peerSupportsPortInventory(runtime: Runtime, nodeId: string): boolean {
    try {
        const row = runtime.peers.get(nodeId);
        if (!row) {
            return false;
        }
        return parseStoredPeerCapabilities(row.capabilities).includes(PEER_CAPABILITY_PORT_INVENTORY);
    } catch {
        return false;
    }
}

/** True when a paired node advertised support for the legacy import port-remap transfer. */
export function peerSupportsPortRemapTransfer(runtime: Runtime, nodeId: string): boolean {
    try {
        const row = runtime.peers.get(nodeId);
        if (!row) {
            return false;
        }
        return parseStoredPeerCapabilities(row.capabilities).includes(PEER_CAPABILITY_PORT_REMAP_TRANSFER);
    } catch {
        return false;
    }
}

export function validatePeerName(name: string): string {
    if (typeof name !== "string") {
        throw new Error("Name must be a string");
    }
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
        throw new Error("Name must be between 1 and 64 characters");
    }
    return trimmed;
}

/** Paired peers persisted in the peer table. JSON columns stay as stored text. */
export class PeerService {
    constructor(private repo: PeerRepository) {}

    list(): PeerRow[] {
        return this.repo.list();
    }

    get(nodeId: string): PeerRow | undefined {
        return this.repo.findByNodeId(nodeId);
    }

    listInfos(statusOf: (nodeId: string) => { status: PeerStatus; version?: string | null }): PeerInfo[] {
        return this.list().map((row) => {
            const current = statusOf(row.node_id);
            return this.toInfo(row, current.status, current.version ?? row.remote_version);
        });
    }

    toInfo(row: PeerRow, status: PeerStatus, version: string | null = row.remote_version): PeerInfo {
        return {
            nodeId: row.node_id,
            name: row.name,
            url: row.url,
            addresses: parseStoredAddresses(row.addresses),
            status,
            version,
            scopes: parseStoredPeerScopes(row.scopes),
            capabilities: parseStoredPeerCapabilities(row.capabilities),
            fingerprint: fingerprintOf(row.node_id, row.ed_public_key, row.x_public_key),
            pairingSas: row.pairing_sas,
            lastSeenAt: row.last_seen_at,
            createdAt: row.created_at,
        };
    }

    upsertFromPairing(input: {
        nodeId: string;
        name: string;
        url: string | null;
        edPublicKey: string;
        xPublicKey: string;
        scopes: ApiScope[];
        pairingSas: string | null;
    }): PeerRow {
        const name = validatePeerName(input.name);
        const scopes = normalizePeerScopes(input.scopes);
        const now = new Date().toISOString();
        const existing = this.repo.findByNodeId(input.nodeId);
        if (existing) {
            this.repo.update(input.nodeId, {
                name,
                remoteName: name,
                url: input.url,
                edPublicKey: input.edPublicKey,
                xPublicKey: input.xPublicKey,
                scopes: JSON.stringify(scopes),
                pairingSas: input.pairingSas,
                updatedAt: now,
            });
        } else {
            this.repo.insert({
                nodeId: input.nodeId,
                name,
                url: input.url,
                addresses: "[]",
                edPublicKey: input.edPublicKey,
                xPublicKey: input.xPublicKey,
                scopes: JSON.stringify(scopes),
                remoteVersion: null,
                remoteName: name,
                pairingSas: input.pairingSas,
                lastSeenAt: null,
                capabilities: "[]",
                createdAt: now,
                updatedAt: now,
            });
        }
        return this.repo.findByNodeId(input.nodeId) as PeerRow;
    }

    update(nodeId: string, patch: { name?: string; scopes?: ApiScope[] }): PeerRow {
        const existing = this.repo.findByNodeId(nodeId);
        if (!existing) {
            throw new Error("Unknown peer: " + nodeId);
        }
        const update: { name?: string; scopes?: string; updatedAt: string } = {
            updatedAt: new Date().toISOString(),
        };
        if (patch.name !== undefined) {
            update.name = validatePeerName(patch.name);
        }
        if (patch.scopes !== undefined) {
            update.scopes = JSON.stringify(normalizePeerScopes(patch.scopes));
        }
        this.repo.update(nodeId, update);
        return this.repo.findByNodeId(nodeId) as PeerRow;
    }

    remove(nodeId: string): PeerRow | undefined {
        const existing = this.repo.findByNodeId(nodeId);
        if (!existing) {
            return undefined;
        }
        this.repo.deleteByNodeId(nodeId);
        return existing;
    }

    /**
     * Apply the display name advertised by the remote node in its tunnel info
     * frame. Local custom labels are preserved: the local name is only updated
     * when it is empty or still matches the previously advertised remote name.
     */
    applyRemoteName(nodeId: string, remoteName: string): PeerRow | undefined {
        const existing = this.repo.findByNodeId(nodeId);
        if (!existing) {
            return undefined;
        }
        const nextRemoteName = validatePeerName(remoteName);
        const update: { remoteName: string; name?: string; updatedAt: string } = {
            remoteName: nextRemoteName,
            updatedAt: new Date().toISOString(),
        };
        const currentName = typeof existing.name === "string" ? existing.name : "";
        const previousRemoteName = existing.remote_name ?? null;
        if (currentName.trim().length === 0 || (previousRemoteName !== null && currentName === previousRemoteName)) {
            update.name = nextRemoteName;
        }
        this.repo.update(nodeId, update);
        return this.repo.findByNodeId(nodeId);
    }

    /**
     * Store the capability list advertised by the remote node in its tunnel
     * info frame. Invalid or missing lists clear the stored capabilities.
     */
    applyRemoteCapabilities(nodeId: string, capabilities: unknown): PeerRow | undefined {
        const existing = this.repo.findByNodeId(nodeId);
        if (!existing) {
            return undefined;
        }
        const normalized = normalizePeerCapabilities(capabilities);
        this.repo.update(nodeId, {
            capabilities: JSON.stringify(normalized),
            updatedAt: new Date().toISOString(),
        });
        return this.repo.findByNodeId(nodeId);
    }

    /**
     * Store the gateway data plane descriptor advertised by the remote node in its
     * tunnel info frame. A null descriptor clears any previously stored descriptor.
     */
    applyRemoteGatewayDescriptor(nodeId: string, descriptor: GatewayPeerDescriptor | null): PeerRow | undefined {
        const existing = this.repo.findByNodeId(nodeId);
        if (!existing) {
            return undefined;
        }
        this.repo.update(nodeId, {
            gatewayData: descriptor ? JSON.stringify(descriptor) : null,
            updatedAt: new Date().toISOString(),
        });
        return this.repo.findByNodeId(nodeId);
    }

    touch(nodeId: string, info: { version: string | null; lastSeenAt: string }): void {
        this.repo.update(nodeId, {
            remoteVersion: info.version,
            lastSeenAt: info.lastSeenAt,
            updatedAt: info.lastSeenAt,
        });
    }

    setAddresses(nodeId: string, addresses: string[]): void {
        const unique = Array.from(new Set(addresses.filter((address) => typeof address === "string" && address.length > 0)));
        this.repo.update(nodeId, {
            addresses: JSON.stringify(unique),
            updatedAt: new Date().toISOString(),
        });
    }
}
