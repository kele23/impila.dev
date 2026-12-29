import { describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { LocalNodeInfo } from "../services/peers";
import { fingerprintOf, generateNodeKeys, type LocalPeerIdentity } from "./crypto";
import {
    createDiscoveryAnnouncement,
    discoveryAddresses,
    DiscoveryService,
    interfaceBroadcastAddresses,
    parseDiscoveryDatagram,
    type DiscoveryOptions,
} from "./discovery";

interface FakeNode {
    nodeId: string;
    name: string;
    url: string | null;
    keys: ReturnType<typeof generateNodeKeys>;
}

function makeNode(nodeId: string, name = nodeId): FakeNode {
    return { nodeId, name, url: null, keys: generateNodeKeys() };
}

function fakeIdentity(node: FakeNode): { identity: DiscoveryOptions["identity"]; peerIdentity: LocalPeerIdentity } {
    const peerIdentity: LocalPeerIdentity = {
        nodeId: node.nodeId,
        edPrivateKey: node.keys.edPrivateKey,
        edPublicKey: node.keys.edPublicKey,
        xPrivateKey: node.keys.xPrivateKey,
        xPublicKey: node.keys.xPublicKey,
    };
    const localInfo: LocalNodeInfo = {
        nodeId: node.nodeId,
        name: node.name,
        url: node.url,
        fingerprint: fingerprintOf(node.nodeId, node.keys.edPublicKey, node.keys.xPublicKey),
    };
    return {
        peerIdentity,
        identity: {
            getLocalPeerIdentity: () => peerIdentity,
            getLocalInfo: () => localInfo,
        },
    };
}

function fakePeers(rows = new Map<string, PeerRow>()) {
    const setAddresses = vi.fn((nodeId: string, addresses: string[]) => {
        const row = rows.get(nodeId);
        if (row) {
            rows.set(nodeId, { ...row, addresses: JSON.stringify(addresses) });
        }
    });
    return {
        rows,
        peers: {
            get: (nodeId: string) => rows.get(nodeId),
            setAddresses,
        },
        setAddresses,
    };
}

function fakePeerManager() {
    return {
        notifyPeerAddressesChanged: vi.fn(),
    };
}

function serviceFor(
    node: FakeNode,
    options: Partial<DiscoveryOptions> & { rows?: Map<string, PeerRow> } = {},
): { service: DiscoveryService; setAddresses: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> } {
    const { identity } = fakeIdentity(node);
    const fake = fakePeers(options.rows);
    const peerManager = fakePeerManager();
    const service = new DiscoveryService({
        identity,
        peers: fake.peers,
        peerManager,
        httpPort: options.httpPort ?? 5001,
        advertisedUrl: options.advertisedUrl ?? null,
        version: "1.5.0",
        enabled: true,
        port: 0,
        intervalMs: options.intervalMs ?? 60_000,
        ttlMs: options.ttlMs ?? 5_000,
        targets: options.targets ?? [],
        onChange: options.onChange,
    });
    return { service, setAddresses: fake.setAddresses, notify: peerManager.notifyPeerAddressesChanged };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function peerRowFor(node: FakeNode): PeerRow {
    const now = new Date().toISOString();
    return {
        id: 1,
        node_id: node.nodeId,
        name: node.name,
        url: null,
        addresses: "[]",
        ed_public_key: node.keys.edPublicKey,
        x_public_key: node.keys.xPublicKey,
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: null,
        remote_name: null,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: "[]",
        gateway_data: null,
        created_at: now,
        updated_at: now,
    };
}

describe("discovery announcements", () => {
    it("signs and verifies announcements round-trip", () => {
        const node = makeNode("node-a", "Node A");
        const { peerIdentity } = fakeIdentity(node);
        const announcement = createDiscoveryAnnouncement({
            identity: peerIdentity,
            name: "Node A",
            version: "1.5.0",
            url: "https://node-a.example",
            port: 5001,
        });
        const parsed = parseDiscoveryDatagram(JSON.stringify(announcement));
        expect(parsed).toEqual(announcement);
        expect(discoveryAddresses(announcement, "192.168.1.20")).toEqual(["https://node-a.example", "http://192.168.1.20:5001"]);
    });

    it("rejects tampered payloads, stale timestamps and bad fingerprints", () => {
        const node = makeNode("node-a", "Node A");
        const { peerIdentity } = fakeIdentity(node);
        const announcement = createDiscoveryAnnouncement({
            identity: peerIdentity,
            name: "Node A",
            version: "1.5.0",
            url: null,
            port: 5001,
        });
        expect(parseDiscoveryDatagram(JSON.stringify({ ...announcement, name: "Evil" }))).toBeNull();
        expect(parseDiscoveryDatagram(JSON.stringify({ ...announcement, ts: announcement.ts - 60 * 60 * 1000 }))).toBeNull();
        expect(parseDiscoveryDatagram(JSON.stringify({ ...announcement, fingerprint: "BOGUS" }))).toBeNull();
        expect(parseDiscoveryDatagram(JSON.stringify({ ...announcement, port: 0 }))).toBeNull();
        expect(parseDiscoveryDatagram(JSON.stringify({ ...announcement, url: "ftp://node" }))).toBeNull();
        expect(parseDiscoveryDatagram("not json")).toBeNull();
        expect(parseDiscoveryDatagram("x".repeat(3000))).toBeNull();
        expect(parseDiscoveryDatagram(JSON.stringify({ v: 1, type: "other" }))).toBeNull();
    });

    it("never yields a candidate address for an invalid advertised URL", () => {
        const node = makeNode("node-a");
        const { peerIdentity } = fakeIdentity(node);
        const announcement = createDiscoveryAnnouncement({
            identity: peerIdentity,
            name: "Node A",
            version: null,
            url: "ftp://invalid",
            port: 5001,
        });
        expect(announcement.url).toBeNull();
        expect(discoveryAddresses(announcement, "10.0.0.5")).toEqual(["http://10.0.0.5:5001"]);
    });
});

describe("DiscoveryService", () => {
    it("discovers a peer over UDP loopback and reports its source address", async () => {
        const nodeA = makeNode("node-a", "Node A");
        const nodeB = makeNode("node-b", "Node B");
        const a = serviceFor(nodeA, { httpPort: 5001 } as Partial<DiscoveryOptions>).service;
        const b = serviceFor(nodeB, { httpPort: 5002 } as Partial<DiscoveryOptions>).service;
        await Promise.all([a.start(), b.start()]);
        try {
            a.announceTo("127.0.0.1", b.port);
            await waitFor(() => b.listDiscovered().length === 1);
            const found = b.listDiscovered()[0];
            expect(found.nodeId).toBe("node-a");
            expect(found.name).toBe("Node A");
            expect(found.version).toBe("1.5.0");
            expect(found.url).toBe("http://127.0.0.1:5001");
            expect(found.addresses).toEqual(["http://127.0.0.1:5001"]);
            expect(found.fingerprint).toBe(fingerprintOf(nodeA.nodeId, nodeA.keys.edPublicKey, nodeA.keys.xPublicKey));
            expect(Date.parse(found.lastSeenAt)).toBeGreaterThan(0);
            expect(a.listDiscovered()).toEqual([]);
        } finally {
            a.dispose();
            b.dispose();
        }
    });

    it("answers discovery probes with an announcement", async () => {
        const nodeA = makeNode("node-a");
        const nodeB = makeNode("node-b");
        const a = serviceFor(nodeA).service;
        const b = serviceFor(nodeB).service;
        await Promise.all([a.start(), b.start()]);
        try {
            a.probeTo("127.0.0.1", b.port);
            await waitFor(() => a.listDiscovered().length === 1);
            expect(a.listDiscovered()[0].nodeId).toBe("node-b");
        } finally {
            a.dispose();
            b.dispose();
        }
    });

    it("refreshes paired peer addresses only for pinned keys and notifies the manager", async () => {
        const nodeA = makeNode("node-a");
        const nodeB = makeNode("node-b");
        const rows = new Map<string, PeerRow>([[nodeA.nodeId, peerRowFor(nodeA)]]);
        const { service: b, setAddresses, notify } = serviceFor(nodeB, { rows });
        await b.start();
        try {
            const a = serviceFor(nodeA).service;
            await a.start();
            try {
                a.announceTo("127.0.0.1", b.port);
                await waitFor(() => setAddresses.mock.calls.length === 1);
                expect(setAddresses).toHaveBeenCalledWith("node-a", ["http://127.0.0.1:5001"]);
                expect(notify).toHaveBeenCalledWith("node-a");
                expect(b.listDiscovered()).toEqual([]);
            } finally {
                a.dispose();
            }

            const impostor = makeNode("node-a");
            const impostorService = serviceFor(impostor).service;
            await impostorService.start();
            try {
                impostorService.announceTo("127.0.0.1", b.port);
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(setAddresses.mock.calls.length).toBe(1);
                expect(notify.mock.calls.length).toBe(1);
            } finally {
                impostorService.dispose();
            }
        } finally {
            b.dispose();
        }
    });

    it("pushes changes and prunes stale discovered nodes", async () => {
        const nodeA = makeNode("node-a");
        const nodeB = makeNode("node-b");
        let changes = 0;
        const { service: a } = serviceFor(nodeA);
        const { service: b } = serviceFor(nodeB, {
            ttlMs: 300,
            onChange: () => {
                changes += 1;
            },
        });
        await Promise.all([a.start(), b.start()]);
        try {
            a.announceTo("127.0.0.1", b.port);
            await waitFor(() => b.listDiscovered().length === 1);
            await waitFor(() => changes >= 1);
            await waitFor(() => b.listDiscovered().length === 0);
            await waitFor(() => changes >= 2);
        } finally {
            a.dispose();
            b.dispose();
        }
    });

    it("exposes interface broadcast addresses without failing on minimal environments", () => {
        expect(Array.isArray(interfaceBroadcastAddresses())).toBe(true);
    });
});
