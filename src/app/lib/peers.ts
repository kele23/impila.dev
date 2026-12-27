import { emitTopAck } from "./socket";
import type {
    ApiTokenScope,
    BaseRes,
    ConsumePeerInviteRes,
    CreatePeerInviteRes,
    DiscoveredNodesRes,
    PairCredentialKind,
    PeerListRes,
    PingPeerRes,
    UpdateLocalNodeRes,
    UpdatePeerRes,
} from "./types";

const PEER_REQUEST_TIMEOUT_MS = 15000;
const PEER_PAIR_TIMEOUT_MS = 20000;
const PEER_NAME_MAX_LENGTH = 64;

export interface CreatePeerInviteInput {
    baseUrl?: string;
    scopes?: ApiTokenScope[];
}

export interface ConsumePeerInviteInput {
    url: string;
    kind: PairCredentialKind;
    credential: string;
    myUrl?: string;
    grantScopes?: ApiTokenScope[];
}

export interface UpdatePeerInput {
    nodeId: string;
    name?: string;
    scopes?: ApiTokenScope[];
}

export interface ParsedPairingLink {
    url: string;
    kind: PairCredentialKind;
    credential: string;
}

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave the UI spinning forever. */
function withTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs = PEER_REQUEST_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("nodes.errors.timeout"));
        }, timeoutMs);

        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(res);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(timeoutResult<T>("nodes.errors.generic"));
            },
        );
    });
}

/** Fetch the current local node and peer list. */
export function listPeers(): Promise<PeerListRes> {
    return withTimeout(emitTopAck<PeerListRes>("peerList"));
}

/** Fetch LAN-discovered nodes that are not paired yet. Admin only. */
export function listDiscoveredNodes(): Promise<DiscoveredNodesRes> {
    return withTimeout(emitTopAck<DiscoveredNodesRes>("discoveredNodes"));
}

/** Create a single-use pairing invite; the secret is only returned in this reply. */
export function createPeerInvite(input: CreatePeerInviteInput): Promise<CreatePeerInviteRes> {
    const payload: Record<string, unknown> = {};
    if (input.baseUrl !== undefined) {
        payload.baseUrl = input.baseUrl;
    }
    if (input.scopes !== undefined) {
        payload.scopes = [...input.scopes];
    }
    return withTimeout(emitTopAck<CreatePeerInviteRes>("createPeerInvite", payload));
}

/** Consume an invite from another node and pair with it. */
export function consumePeerInvite(input: ConsumePeerInviteInput): Promise<ConsumePeerInviteRes> {
    const payload: Record<string, unknown> = {
        url: input.url,
        kind: input.kind,
        credential: input.credential,
    };
    if (input.myUrl !== undefined) {
        payload.myUrl = input.myUrl;
    }
    if (input.grantScopes !== undefined) {
        payload.grantScopes = [...input.grantScopes];
    }
    return withTimeout(emitTopAck<ConsumePeerInviteRes>("consumePeerInvite", payload), PEER_PAIR_TIMEOUT_MS);
}

/** Rename a peer and/or replace its permissions. */
export function updatePeer(input: UpdatePeerInput): Promise<UpdatePeerRes> {
    const payload: Record<string, unknown> = {
        nodeId: input.nodeId,
    };
    if (input.name !== undefined) {
        payload.name = input.name;
    }
    if (input.scopes !== undefined) {
        payload.scopes = [...input.scopes];
    }
    return withTimeout(emitTopAck<UpdatePeerRes>("updatePeer", payload));
}

/** Remove a peer and notify the other node. */
export function revokePeer(nodeId: string): Promise<BaseRes> {
    return withTimeout(emitTopAck<BaseRes>("revokePeer", { nodeId }));
}

/** Measure the tunnel latency to a peer. */
export function pingPeer(nodeId: string): Promise<PingPeerRes> {
    return withTimeout(emitTopAck<PingPeerRes>("pingPeer", { nodeId }));
}

/** Rename the local node. */
export function updateLocalNode(name: string): Promise<UpdateLocalNodeRes> {
    return withTimeout(emitTopAck<UpdateLocalNodeRes>("updateLocalNode", { name }));
}

/** Trim surrounding whitespace from a node name. */
export function normalizePeerName(name: string): string {
    return name.trim();
}

/** Validate a node name against the backend's 1..64 character limit. */
export function validatePeerName(name: string): "required" | "tooLong" | null {
    const normalized = normalizePeerName(name);
    if (!normalized) {
        return "required";
    }
    if (normalized.length > PEER_NAME_MAX_LENGTH) {
        return "tooLong";
    }
    return null;
}

function parseHttpUrl(raw: string): URL | null {
    try {
        const parsed = new URL(raw.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return null;
        }
        if (!parsed.hostname) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

function decodeCredential(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/** Strip trailing slashes from the path while preserving a reverse-proxy base prefix. */
function baseFromUrl(parsed: URL): string {
    const path = parsed.pathname.replace(/\/+$/, "");
    return parsed.origin + path;
}

/** Normalize a node base URL to http/https, keeping any path prefix (server rules: no credentials/query/fragment). */
export function normalizeNodeUrl(raw: string): string | null {
    const parsed = parseHttpUrl(raw);
    if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) {
        return null;
    }
    return baseFromUrl(parsed);
}

/** Parse a pasted pairing link (`base/pair#secret`, `?pair=secret`, or `?code=...`); `base` may carry a path prefix. */
export function parsePairingLink(raw: string): ParsedPairingLink | null {
    const parsed = parseHttpUrl(raw);
    if (!parsed || parsed.username || parsed.password) {
        return null;
    }
    const fragment = parsed.hash.replace(/^#/, "");
    const pair = parsed.searchParams.get("pair");
    const code = parsed.searchParams.get("code");
    if (!fragment && !pair?.trim() && !code?.trim()) {
        return null;
    }
    let path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith("/pair")) {
        path = path.slice(0, -"/pair".length).replace(/\/+$/, "");
    }
    const url = parsed.origin + path;
    if (fragment) {
        return {
            url,
            kind: "secret",
            credential: decodeCredential(fragment),
        };
    }
    if (pair && pair.trim()) {
        return {
            url,
            kind: "secret",
            credential: pair.trim(),
        };
    }
    return {
        url,
        kind: "code",
        credential: (code ?? "").trim(),
    };
}

/** True when a URL is a pairing deep link: a "/pair" path or a pair/code credential query parameter. */
export function isPairingDeepLink(raw: string): boolean {
    const parsed = parseHttpUrl(raw);
    if (!parsed) {
        return false;
    }
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith("/pair")) {
        return true;
    }
    return Boolean(parsed.searchParams.get("pair")?.trim() || parsed.searchParams.get("code")?.trim());
}

/** Distinguish a pairing code (short) from a raw pairing secret (long). */
export function credentialKind(credential: string): PairCredentialKind {
    const compact = credential.replace(/[^A-Za-z0-9]/g, "");
    return compact.length >= 32 ? "secret" : "code";
}

/** Compact countdown for an invite (`m:ss`). */
export function formatCountdown(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) {
        return "0:00";
    }
    const totalSeconds = Math.ceil(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return minutes + ":" + String(seconds).padStart(2, "0");
}
