import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { log } from "../log";
import { normalizeBaseUrl, type NodeIdentityService } from "../services/node-identity";
import { parseStoredAddresses, type PeerService } from "../services/peers";
import { fingerprintOf, signPeerMessage, verifyPeerMessage, type LocalPeerIdentity } from "./crypto";
import type { PeerManager } from "./manager";

export const PEER_DISCOVERY_PORT = 5355;
export const PEER_DISCOVERY_MULTICAST_ADDRESS = "239.255.77.77";
export const PEER_DISCOVERY_INTERVAL_MS = 5000;
export const PEER_DISCOVERY_TTL_MS = 30000;

const PROTOCOL_VERSION = 1;
const MAX_DATAGRAM_BYTES = 2048;
const MAX_NODE_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 64;
const MAX_VERSION_LENGTH = 64;
const MAX_URL_LENGTH = 512;
const MAX_FINGERPRINT_LENGTH = 64;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const CLOCK_SKEW_MS = 10 * 60 * 1000;
const PUSH_DEBOUNCE_MS = 100;

export interface DiscoveredNodeInfo {
    nodeId: string;
    name: string;
    version: string | null;
    url: string;
    addresses: string[];
    fingerprint: string;
    lastSeenAt: string;
}

export interface DiscoveryAnnouncement {
    v: 1;
    type: "announce";
    nodeId: string;
    name: string;
    version: string | null;
    url: string | null;
    port: number;
    fingerprint: string;
    edPublicKey: string;
    xPublicKey: string;
    ts: number;
    sig: string;
}

export interface DiscoveryProbe {
    v: 1;
    type: "probe";
    nodeId: string;
    ts: number;
}

export type DiscoveryDatagram = DiscoveryAnnouncement | DiscoveryProbe;

export interface DiscoveryOptions {
    identity: Pick<NodeIdentityService, "getLocalPeerIdentity" | "getLocalInfo">;
    peers: Pick<PeerService, "get" | "setAddresses">;
    peerManager: Pick<PeerManager, "notifyPeerAddressesChanged">;
    /** Local HTTP/HTTPS server port used for source-address fallback URLs. */
    httpPort: number;
    advertisedUrl?: string | null;
    version?: string | null;
    enabled?: boolean;
    port?: number;
    intervalMs?: number;
    ttlMs?: number;
    multicastAddress?: string;
    /** Override announce destinations (tests); defaults to multicast + broadcasts. */
    targets?: string[];
    onChange?: () => void;
}

interface CachedDiscoveredNode extends DiscoveredNodeInfo {
    edPublicKey: string;
    xPublicKey: string;
    port: number;
    lastSeenMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
    return typeof value === "string" && value.length >= min && value.length <= max;
}

function isNullableBoundedString(value: unknown, max: number): value is string | null {
    return value === null || isBoundedString(value, 0, max);
}

function announceSigningString(announcement: Omit<DiscoveryAnnouncement, "sig">): string {
    return JSON.stringify([
        announcement.v,
        announcement.type,
        announcement.nodeId,
        announcement.name,
        announcement.version,
        announcement.url,
        announcement.port,
        announcement.fingerprint,
        announcement.edPublicKey,
        announcement.xPublicKey,
        announcement.ts,
    ]);
}

function normalizeAdvertisedUrl(raw: string | null | undefined): string | null {
    if (raw === null || raw === undefined || raw.trim() === "") {
        return null;
    }
    try {
        return normalizeBaseUrl(raw);
    } catch {
        return null;
    }
}

/** Build a signed discovery announcement for the local node. */
export function createDiscoveryAnnouncement(input: {
    identity: LocalPeerIdentity;
    name: string;
    version: string | null;
    url: string | null;
    port: number;
    ts?: number;
}): DiscoveryAnnouncement {
    const ts = input.ts ?? Date.now();
    const url = normalizeAdvertisedUrl(input.url);
    const fingerprint = fingerprintOf(input.identity.nodeId, input.identity.edPublicKey, input.identity.xPublicKey);
    const unsigned: Omit<DiscoveryAnnouncement, "sig"> = {
        v: PROTOCOL_VERSION,
        type: "announce",
        nodeId: input.identity.nodeId,
        name: input.name,
        version: input.version,
        url,
        port: input.port,
        fingerprint,
        edPublicKey: input.identity.edPublicKey,
        xPublicKey: input.identity.xPublicKey,
        ts,
    };
    return {
        ...unsigned,
        sig: signPeerMessage(input.identity.edPrivateKey, announceSigningString(unsigned)),
    };
}

/** Validate and verify a discovery datagram; returns null for anything malformed or forged. */
export function parseDiscoveryDatagram(raw: string): DiscoveryDatagram | null {
    if (Buffer.byteLength(raw, "utf8") > MAX_DATAGRAM_BYTES) {
        return null;
    }
    let value: unknown;
    try {
        value = JSON.parse(raw) as unknown;
    } catch {
        return null;
    }
    if (!isRecord(value) || value.v !== PROTOCOL_VERSION) {
        return null;
    }
    if (value.type === "probe") {
        if (!isBoundedString(value.nodeId, 1, MAX_NODE_ID_LENGTH)) {
            return null;
        }
        if (typeof value.ts !== "number" || !Number.isFinite(value.ts)) {
            return null;
        }
        return { v: PROTOCOL_VERSION, type: "probe", nodeId: value.nodeId, ts: value.ts };
    }
    if (value.type !== "announce") {
        return null;
    }
    if (!isBoundedString(value.nodeId, 1, MAX_NODE_ID_LENGTH)) {
        return null;
    }
    if (!isBoundedString(value.name, 1, MAX_NAME_LENGTH)) {
        return null;
    }
    if (!isNullableBoundedString(value.version, MAX_VERSION_LENGTH)) {
        return null;
    }
    if (!isNullableBoundedString(value.url, MAX_URL_LENGTH)) {
        return null;
    }
    if (typeof value.url === "string") {
        try {
            normalizeBaseUrl(value.url);
        } catch {
            return null;
        }
    }
    if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
        return null;
    }
    if (!isBoundedString(value.fingerprint, 1, MAX_FINGERPRINT_LENGTH)) {
        return null;
    }
    if (typeof value.edPublicKey !== "string" || !KEY_PATTERN.test(value.edPublicKey)) {
        return null;
    }
    if (typeof value.xPublicKey !== "string" || !KEY_PATTERN.test(value.xPublicKey)) {
        return null;
    }
    if (typeof value.ts !== "number" || !Number.isFinite(value.ts) || Math.abs(Date.now() - value.ts) > CLOCK_SKEW_MS) {
        return null;
    }
    if (typeof value.sig !== "string" || !SIGNATURE_PATTERN.test(value.sig)) {
        return null;
    }
    const unsigned: Omit<DiscoveryAnnouncement, "sig"> = {
        v: PROTOCOL_VERSION,
        type: "announce",
        nodeId: value.nodeId,
        name: value.name,
        version: value.version,
        url: value.url,
        port: value.port,
        fingerprint: value.fingerprint,
        edPublicKey: value.edPublicKey,
        xPublicKey: value.xPublicKey,
        ts: value.ts,
    };
    if (fingerprintOf(unsigned.nodeId, unsigned.edPublicKey, unsigned.xPublicKey) !== unsigned.fingerprint) {
        return null;
    }
    if (!verifyPeerMessage(unsigned.edPublicKey, announceSigningString(unsigned), value.sig)) {
        return null;
    }
    return { ...unsigned, sig: value.sig };
}

/** Candidate base URLs for a discovered node, advertised URL first, then the datagram source. */
export function discoveryAddresses(announcement: DiscoveryAnnouncement, sourceAddress: string): string[] {
    const candidates: string[] = [];
    const push = (raw: string) => {
        try {
            const normalized = normalizeBaseUrl(raw);
            if (!candidates.includes(normalized)) {
                candidates.push(normalized);
            }
        } catch {
            // ignore invalid candidates
        }
    };
    if (announcement.url) {
        push(announcement.url);
    }
    if (announcement.port >= 1 && announcement.port <= 65535 && sourceAddress) {
        const host = sourceAddress.includes(":") ? "[" + sourceAddress + "]" : sourceAddress;
        push("http://" + host + ":" + announcement.port);
    }
    return candidates;
}

function sameStrings(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function ipv4ToInt(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) {
        return null;
    }
    let value = 0;
    for (const part of parts) {
        if (!/^\d+$/.test(part)) {
            return null;
        }
        const octet = Number(part);
        if (octet < 0 || octet > 255) {
            return null;
        }
        value = ((value << 8) | octet) >>> 0;
    }
    return value;
}

function broadcastOf(address: string, netmask: string): string | null {
    const a = ipv4ToInt(address);
    const m = ipv4ToInt(netmask);
    if (a === null || m === null) {
        return null;
    }
    const broadcast = (a | (~m >>> 0)) >>> 0;
    return [(broadcast >>> 24) & 255, (broadcast >>> 16) & 255, (broadcast >>> 8) & 255, broadcast & 255].join(".");
}

/** Resolve IPv4 broadcast addresses for all non-internal interfaces. */
export function interfaceBroadcastAddresses(): string[] {
    const addresses: string[] = [];
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
            if (entry.family !== "IPv4" || entry.internal) {
                continue;
            }
            const broadcast = broadcastOf(entry.address, entry.netmask);
            if (broadcast && !addresses.includes(broadcast)) {
                addresses.push(broadcast);
            }
        }
    }
    return addresses;
}

/** Best-effort signed UDP LAN discovery for unpaired nodes and paired address refresh. */
export class DiscoveryService {
    private readonly identity: DiscoveryOptions["identity"];
    private readonly peers: DiscoveryOptions["peers"];
    private readonly peerManager: DiscoveryOptions["peerManager"];
    private readonly httpPort: number;
    private readonly advertisedUrl: string | null;
    private readonly version: string | null;
    private readonly enabled: boolean;
    private readonly bindPort: number;
    private readonly intervalMs: number;
    private readonly ttlMs: number;
    private readonly multicastAddress: string;
    private readonly targets: string[] | null;
    private readonly onChange: (() => void) | undefined;
    private readonly discovered = new Map<string, CachedDiscoveredNode>();
    private socket: Socket | undefined;
    private interval: ReturnType<typeof setInterval> | undefined;
    private pruneTimer: ReturnType<typeof setInterval> | undefined;
    private pushTimer: ReturnType<typeof setTimeout> | undefined;
    private localNodeId = "";
    private started = false;
    private disposed = false;

    constructor(options: DiscoveryOptions) {
        this.identity = options.identity;
        this.peers = options.peers;
        this.peerManager = options.peerManager;
        this.httpPort = options.httpPort;
        this.advertisedUrl = options.advertisedUrl ?? null;
        this.version = options.version ?? null;
        this.enabled = options.enabled !== false;
        this.bindPort = options.port ?? PEER_DISCOVERY_PORT;
        this.intervalMs = options.intervalMs ?? PEER_DISCOVERY_INTERVAL_MS;
        this.ttlMs = options.ttlMs ?? PEER_DISCOVERY_TTL_MS;
        this.multicastAddress = options.multicastAddress ?? PEER_DISCOVERY_MULTICAST_ADDRESS;
        this.targets = options.targets ?? null;
        this.onChange = options.onChange;
    }

    get port(): number {
        try {
            return this.socket?.address().port ?? 0;
        } catch {
            return 0;
        }
    }

    async start(): Promise<void> {
        if (!this.enabled || this.started || this.disposed) {
            return;
        }
        this.started = true;
        this.localNodeId = this.identity.getLocalPeerIdentity().nodeId;
        const socket = createSocket({ type: "udp4", reuseAddr: true });
        this.socket = socket;
        socket.on("message", (message, remote) => this.onMessage(message, remote));
        socket.on("error", (error) => {
            log.warn("peer", "Discovery socket error: " + error.message);
        });
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => {
                socket.removeListener("listening", onListening);
                reject(error);
            };
            const onListening = () => {
                socket.removeListener("error", onError);
                resolve();
            };
            socket.once("error", onError);
            socket.once("listening", onListening);
            try {
                socket.bind(this.bindPort, "0.0.0.0");
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        }).catch((error) => {
            this.started = false;
            this.socket = undefined;
            try {
                socket.close();
            } catch {
                // ignore
            }
            throw error;
        });
        if (this.disposed) {
            try {
                socket.close();
            } catch {
                // ignore
            }
            return;
        }
        try {
            socket.setBroadcast(true);
        } catch {
            // Some environments do not allow broadcast; multicast may still work.
        }
        this.joinMulticast(socket);
        this.sendProbe();
        this.sendAnnounce();
        this.interval = setInterval(() => this.sendAnnounce(), this.intervalMs);
        this.interval.unref?.();
        this.pruneTimer = setInterval(() => this.prune(), Math.max(100, Math.min(this.ttlMs / 2, 5000)));
        this.pruneTimer.unref?.();
        log.info("peer", "LAN discovery listening on UDP " + this.port);
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = undefined;
        }
        if (this.pruneTimer) {
            clearInterval(this.pruneTimer);
            this.pruneTimer = undefined;
        }
        if (this.pushTimer) {
            clearTimeout(this.pushTimer);
            this.pushTimer = undefined;
        }
        const socket = this.socket;
        this.socket = undefined;
        if (socket) {
            try {
                socket.close();
            } catch {
                // ignore
            }
        }
    }

    /** Unpaired nodes currently heard on the LAN, excluding stale entries. */
    listDiscovered(): DiscoveredNodeInfo[] {
        const now = Date.now();
        const list: DiscoveredNodeInfo[] = [];
        for (const entry of this.discovered.values()) {
            if (now - entry.lastSeenMs > this.ttlMs || this.peers.get(entry.nodeId)) {
                continue;
            }
            list.push({
                nodeId: entry.nodeId,
                name: entry.name,
                version: entry.version,
                url: entry.url,
                addresses: [...entry.addresses],
                fingerprint: entry.fingerprint,
                lastSeenAt: entry.lastSeenAt,
            });
        }
        return list.sort((a, b) => a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId));
    }

    /** Send the signed local announcement to one address (unicast; also used by tests). */
    announceTo(address: string, targetPort: number): void {
        this.sendDatagram(JSON.stringify(this.buildAnnouncement()), address, targetPort);
    }

    /** Send a discovery probe to one address (unicast; also used by tests). */
    probeTo(address: string, targetPort: number): void {
        this.sendDatagram(JSON.stringify(this.buildProbe()), address, targetPort);
    }

    private buildAnnouncement(): DiscoveryAnnouncement {
        const identity = this.identity.getLocalPeerIdentity();
        const local = this.identity.getLocalInfo();
        return createDiscoveryAnnouncement({
            identity,
            name: local.name,
            version: this.version,
            url: normalizeAdvertisedUrl(this.advertisedUrl) ?? local.url,
            port: this.httpPort,
        });
    }

    private buildProbe(): DiscoveryProbe {
        return {
            v: PROTOCOL_VERSION,
            type: "probe",
            nodeId: this.localNodeId || this.identity.getLocalInfo().nodeId,
            ts: Date.now(),
        };
    }

    private joinMulticast(socket: Socket): void {
        let joined = false;
        for (const entries of Object.values(networkInterfaces())) {
            for (const entry of entries ?? []) {
                if (entry.family !== "IPv4" || entry.internal) {
                    continue;
                }
                try {
                    socket.addMembership(this.multicastAddress, entry.address);
                    joined = true;
                } catch {
                    // Interface may not support multicast; other interfaces still try.
                }
            }
        }
        if (!joined) {
            try {
                socket.addMembership(this.multicastAddress);
            } catch {
                // Discovery stays best-effort when multicast is unavailable.
            }
        }
    }

    private targetList(): Array<{ address: string; port: number }> {
        if (this.targets) {
            return this.targets.map((address) => ({ address, port: this.port }));
        }
        const targets = new Map<string, number>();
        targets.set(this.multicastAddress, this.port);
        targets.set("255.255.255.255", this.port);
        for (const broadcast of interfaceBroadcastAddresses()) {
            targets.set(broadcast, this.port);
        }
        return Array.from(targets, ([address, port]) => ({ address, port }));
    }

    private sendProbe(): void {
        const datagram = JSON.stringify(this.buildProbe());
        for (const target of this.targetList()) {
            this.sendDatagram(datagram, target.address, target.port);
        }
    }

    private sendAnnounce(): void {
        const datagram = JSON.stringify(this.buildAnnouncement());
        for (const target of this.targetList()) {
            this.sendDatagram(datagram, target.address, target.port);
        }
    }

    private sendDatagram(datagram: string, address: string, targetPort: number): void {
        const socket = this.socket;
        if (!socket) {
            return;
        }
        try {
            socket.send(Buffer.from(datagram, "utf8"), targetPort, address, (error) => {
                if (error) {
                    log.debug("peer", "Discovery send to " + address + " failed: " + error.message);
                }
            });
        } catch (error) {
            log.debug("peer", "Discovery send to " + address + " failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private onMessage(message: Buffer, remote: RemoteInfo): void {
        if (this.disposed || message.byteLength > MAX_DATAGRAM_BYTES) {
            return;
        }
        const parsed = parseDiscoveryDatagram(message.toString("utf8"));
        if (!parsed) {
            return;
        }
        if (parsed.type === "probe") {
            if (parsed.nodeId !== this.localNodeId) {
                this.sendDatagram(JSON.stringify(this.buildAnnouncement()), remote.address, remote.port);
            }
            return;
        }
        this.processAnnouncement(parsed, remote.address);
    }

    private processAnnouncement(announcement: DiscoveryAnnouncement, sourceAddress: string): void {
        if (announcement.nodeId === this.localNodeId) {
            return;
        }
        const addresses = discoveryAddresses(announcement, sourceAddress);
        if (addresses.length === 0) {
            return;
        }
        const paired = this.peers.get(announcement.nodeId);
        if (paired) {
            // Only refresh addresses when the discovery keys match the pinned ones.
            if (paired.ed_public_key !== announcement.edPublicKey || paired.x_public_key !== announcement.xPublicKey) {
                return;
            }
            if (this.discovered.delete(announcement.nodeId)) {
                this.schedulePush();
            }
            let current: string[] = [];
            try {
                current = parseStoredAddresses(paired.addresses);
            } catch {
                current = [];
            }
            if (!sameStrings(current, addresses)) {
                try {
                    this.peers.setAddresses(announcement.nodeId, addresses);
                    this.peerManager.notifyPeerAddressesChanged(announcement.nodeId);
                } catch (error) {
                    log.debug(
                        "peer",
                        "Failed to update discovered peer addresses: " + (error instanceof Error ? error.message : String(error)),
                    );
                }
            }
            return;
        }
        const now = Date.now();
        const previous = this.discovered.get(announcement.nodeId);
        const next: CachedDiscoveredNode = {
            nodeId: announcement.nodeId,
            name: announcement.name,
            version: announcement.version,
            url: addresses[0],
            addresses,
            fingerprint: announcement.fingerprint,
            lastSeenAt: new Date(now).toISOString(),
            edPublicKey: announcement.edPublicKey,
            xPublicKey: announcement.xPublicKey,
            port: announcement.port,
            lastSeenMs: now,
        };
        const changed =
            !previous ||
            previous.name !== next.name ||
            previous.version !== next.version ||
            previous.url !== next.url ||
            previous.fingerprint !== next.fingerprint ||
            !sameStrings(previous.addresses, next.addresses);
        this.discovered.set(announcement.nodeId, next);
        if (changed) {
            this.schedulePush();
        }
    }

    private prune(): void {
        const now = Date.now();
        let changed = false;
        for (const [nodeId, entry] of this.discovered) {
            if (now - entry.lastSeenMs > this.ttlMs || this.peers.get(nodeId)) {
                this.discovered.delete(nodeId);
                changed = true;
            }
        }
        if (changed) {
            this.schedulePush();
        }
    }

    private schedulePush(): void {
        if (this.disposed || !this.onChange || this.pushTimer) {
            return;
        }
        this.pushTimer = setTimeout(() => {
            this.pushTimer = undefined;
            try {
                this.onChange?.();
            } catch (error) {
                log.debug("peer", "Failed to push discovered nodes: " + (error instanceof Error ? error.message : String(error)));
            }
        }, PUSH_DEBOUNCE_MS);
        this.pushTimer.unref?.();
    }
}
