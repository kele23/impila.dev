import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { PeerRepository } from "../db/repositories";
import { fingerprintOf, generateNodeKeys } from "../peer/crypto";
import type { Runtime } from "../runtime";
import {
    PEER_CAPABILITIES,
    PEER_CAPABILITY_GATEWAY_DATA,
    PEER_CAPABILITY_GATEWAY_DATA_WS,
    PEER_CAPABILITY_PORT_INVENTORY,
    PEER_CAPABILITY_PORT_REMAP_TRANSFER,
    PeerService,
    normalizePeerCapabilities,
    normalizePeerScopes,
    parseStoredAddresses,
    parseStoredGatewayDescriptor,
    parseStoredPeerCapabilities,
    parseStoredPeerScopes,
    peerSupportsPortInventory,
    peerSupportsPortRemapTransfer,
} from "./peers";

const tempDirs: string[] = [];
const databases: Database[] = [];

function openTemp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-peers-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const service = new PeerService(new PeerRepository(db));
    return { db, service };
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const keysA = generateNodeKeys();
const keysB = generateNodeKeys();
const keysC = generateNodeKeys();

function pairInput(nodeId: string, name: string, keys = keysA) {
    return {
        nodeId,
        name,
        url: "http://" + nodeId + ".example:5001",
        edPublicKey: keys.edPublicKey,
        xPublicKey: keys.xPublicKey,
        scopes: ["read" as const],
        pairingSas: "ABCD-EFGH",
    };
}

describe("PeerService", () => {
    it("inserts and updates paired peers, preserving JSON columns", () => {
        const { service } = openTemp();
        const first = service.upsertFromPairing(pairInput("node-a", "  Node A  "));
        expect(first.id).toBeGreaterThan(0);
        expect(first.node_id).toBe("node-a");
        expect(first.name).toBe("Node A");
        expect(first.url).toBe("http://node-a.example:5001");
        expect(first.addresses).toBe("[]");
        expect(first.ed_public_key).toBe(keysA.edPublicKey);
        expect(first.x_public_key).toBe(keysA.xPublicKey);
        expect(JSON.parse(first.scopes)).toEqual(["read"]);
        expect(first.remote_version).toBeNull();
        expect(first.remote_name).toBe("Node A");
        expect(first.pairing_sas).toBe("ABCD-EFGH");
        expect(first.last_seen_at).toBeNull();

        service.setAddresses("node-a", ["ws://10.0.0.2:5001/ws/peer"]);
        service.touch("node-a", { version: "1.0.0", lastSeenAt: "2026-01-01T00:05:00.000Z" });
        const beforeUpdate = service.get("node-a")!;

        const updated = service.upsertFromPairing({
            nodeId: "node-a",
            name: "Node A Renamed",
            url: null,
            edPublicKey: keysB.edPublicKey,
            xPublicKey: keysB.xPublicKey,
            scopes: ["admin", "write", "read"],
            pairingSas: "WXYZ-1234",
        });
        expect(updated.id).toBe(first.id);
        expect(updated.name).toBe("Node A Renamed");
        expect(updated.remote_name).toBe("Node A Renamed");
        expect(updated.url).toBeNull();
        expect(updated.ed_public_key).toBe(keysB.edPublicKey);
        expect(updated.x_public_key).toBe(keysB.xPublicKey);
        expect(JSON.parse(updated.scopes)).toEqual(["read", "write", "admin"]);
        expect(updated.pairing_sas).toBe("WXYZ-1234");
        expect(updated.addresses).toBe(beforeUpdate.addresses);
        expect(updated.remote_version).toBe("1.0.0");
        expect(updated.last_seen_at).toBe("2026-01-01T00:05:00.000Z");
        expect(updated.created_at).toBe(first.created_at);
        expect(service.list().map((row) => row.node_id)).toEqual(["node-a"]);

        service.upsertFromPairing(pairInput("node-b", "Node B", keysC));
        expect(service.list().map((row) => row.node_id)).toEqual(["node-a", "node-b"]);
    });

    it("maps peers to PeerInfo with parsed addresses, scopes and fingerprint", () => {
        const { service } = openTemp();
        service.upsertFromPairing(pairInput("node-a", "Node A"));
        service.upsertFromPairing(pairInput("node-b", "Node B", keysB));
        service.setAddresses("node-a", ["ws://10.0.0.2:5001/ws/peer"]);
        service.touch("node-a", { version: "2.0.0", lastSeenAt: "2026-01-01T00:05:00.000Z" });
        service.touch("node-b", { version: "1.1.1", lastSeenAt: "2026-01-01T00:06:00.000Z" });

        const infos = service.listInfos((nodeId) => (nodeId === "node-a" ? { status: "online", version: "2.0.0" } : { status: "offline" }));
        expect(infos).toHaveLength(2);
        expect(infos[0]).toEqual({
            nodeId: "node-a",
            name: "Node A",
            url: "http://node-a.example:5001",
            addresses: ["ws://10.0.0.2:5001/ws/peer"],
            status: "online",
            version: "2.0.0",
            scopes: ["read"],
            capabilities: [],
            fingerprint: fingerprintOf("node-a", keysA.edPublicKey, keysA.xPublicKey),
            pairingSas: "ABCD-EFGH",
            lastSeenAt: "2026-01-01T00:05:00.000Z",
            createdAt: service.get("node-a")!.created_at,
        });
        expect(infos[1].status).toBe("offline");
        expect(infos[1].version).toBe("1.1.1");
        expect(infos[1].addresses).toEqual([]);
        expect(infos[1].scopes).toEqual(["read"]);
        expect(infos[1].capabilities).toEqual([]);

        const row = service.get("node-b")!;
        const info = service.toInfo(row, "connecting", null);
        expect(info.status).toBe("connecting");
        expect(info.version).toBeNull();
        expect(info.nodeId).toBe("node-b");
        expect(info.capabilities).toEqual([]);
    });

    it("stores advertised capabilities and clears invalid lists", () => {
        const { service } = openTemp();
        service.upsertFromPairing(pairInput("node-a", "Node A"));
        expect(service.get("node-a")!.capabilities).toBe("[]");

        const updated = service.applyRemoteCapabilities("node-a", ["snapshot-store", "move-v2", "move-v2"]);
        expect(JSON.parse(updated!.capabilities)).toEqual(["snapshot-store", "move-v2"]);
        expect(service.toInfo(updated!, "online").capabilities).toEqual(["snapshot-store", "move-v2"]);

        service.applyRemoteCapabilities("node-a", ["x".repeat(65)]);
        expect(service.toInfo(service.get("node-a")!, "online").capabilities).toEqual([]);
        expect(service.applyRemoteCapabilities("missing", ["move-v2"])).toBeUndefined();
    });

    it("advertises gateway data capabilities and stores descriptors", () => {
        const { service } = openTemp();
        expect(PEER_CAPABILITIES).toEqual(expect.arrayContaining([PEER_CAPABILITY_GATEWAY_DATA, PEER_CAPABILITY_GATEWAY_DATA_WS]));
        service.upsertFromPairing(pairInput("node-a", "Node A"));
        const descriptor = {
            credential: {
                version: 1 as const,
                nodeId: "node-a",
                gatewayEdPublicKey: "gw-ed",
                gatewayXPublicKey: "gw-x",
                notBefore: "2026-12-29T19:55:00.000Z",
                expiresAt: "2027-01-28T20:00:00.000Z",
                signature: "sig",
            },
            udpPort: 8443,
            wsPort: 8444,
        };
        const updated = service.applyRemoteGatewayDescriptor("node-a", descriptor);
        expect(JSON.parse(updated!.gateway_data!)).toEqual(descriptor);
        expect(parseStoredGatewayDescriptor(updated!.gateway_data)).toEqual(descriptor);
        expect(service.applyRemoteGatewayDescriptor("node-a", null)!.gateway_data).toBeNull();
        expect(parseStoredGatewayDescriptor("not json")).toBeNull();
        expect(parseStoredGatewayDescriptor(JSON.stringify({ ...descriptor, wsPort: 0 }))).toBeNull();
        expect(service.applyRemoteGatewayDescriptor("missing", descriptor)).toBeUndefined();
    });

    it("updates names and scopes with validation and removes peers", () => {
        const { service } = openTemp();
        service.upsertFromPairing(pairInput("node-a", "Node A"));

        const updated = service.update("node-a", { name: "  New Name  ", scopes: ["write"] });
        expect(updated.name).toBe("New Name");
        expect(JSON.parse(updated.scopes)).toEqual(["read", "write"]);

        const nameOnly = service.update("node-a", { name: "Only Name" });
        expect(nameOnly.name).toBe("Only Name");
        expect(JSON.parse(nameOnly.scopes)).toEqual(["read", "write"]);

        const emptyScopes = service.update("node-a", { scopes: [] });
        expect(JSON.parse(emptyScopes.scopes)).toEqual([]);

        const adminScopes = service.update("node-a", { scopes: ["admin"] });
        expect(JSON.parse(adminScopes.scopes)).toEqual(["read", "write", "admin"]);

        expect(() => service.update("missing", { name: "X" })).toThrow("Unknown peer");
        expect(() => service.update("node-a", { name: "" })).toThrow();
        expect(() => service.update("node-a", { name: "x".repeat(65) })).toThrow();
        expect(() => service.update("node-a", { name: 7 as unknown as string })).toThrow();
        expect(() => service.update("node-a", { scopes: ["root"] as never })).toThrow();
        expect(() => service.update("node-a", { scopes: "read" as never })).toThrow();
        expect(service.get("node-a")!.name).toBe("Only Name");

        const removed = service.remove("node-a");
        expect(removed?.node_id).toBe("node-a");
        expect(service.get("node-a")).toBeUndefined();
        expect(service.remove("node-a")).toBeUndefined();
        expect(service.list()).toEqual([]);
    });

    it("touches version and last seen, and stores unique addresses", () => {
        const { service } = openTemp();
        service.upsertFromPairing(pairInput("node-a", "Node A"));
        service.touch("node-a", { version: null, lastSeenAt: "2026-01-01T00:10:00.000Z" });
        let row = service.get("node-a")!;
        expect(row.remote_version).toBeNull();
        expect(row.last_seen_at).toBe("2026-01-01T00:10:00.000Z");
        expect(row.updated_at).toBe("2026-01-01T00:10:00.000Z");

        service.touch("node-a", { version: "3.0.0", lastSeenAt: "2026-01-01T00:11:00.000Z" });
        row = service.get("node-a")!;
        expect(row.remote_version).toBe("3.0.0");
        expect(row.last_seen_at).toBe("2026-01-01T00:11:00.000Z");

        service.setAddresses("node-a", ["ws://a:5001", "ws://a:5001", "", "ws://b:5001"]);
        row = service.get("node-a")!;
        expect(JSON.parse(row.addresses)).toEqual(["ws://a:5001", "ws://b:5001"]);

        // Touching or addressing an unknown peer is a no-op, not a new row.
        service.touch("missing", { version: "1.0.0", lastSeenAt: "2026-01-01T00:12:00.000Z" });
        service.setAddresses("missing", ["ws://c:5001"]);
        expect(service.list()).toHaveLength(1);
    });

    it("propagates remote names and preserves local custom labels", () => {
        const { service } = openTemp();
        const paired = service.upsertFromPairing(pairInput("node-a", "  Remote Old  "));
        expect(paired.name).toBe("Remote Old");
        expect(paired.remote_name).toBe("Remote Old");

        const renamed = service.applyRemoteName("node-a", "  Remote New  ");
        expect(renamed?.name).toBe("Remote New");
        expect(renamed?.remote_name).toBe("Remote New");

        // A local custom label must survive later remote renames.
        service.update("node-a", { name: "My Custom Label" });
        const afterCustom = service.applyRemoteName("node-a", "Remote Newer");
        expect(afterCustom?.name).toBe("My Custom Label");
        expect(afterCustom?.remote_name).toBe("Remote Newer");
        const afterSecond = service.applyRemoteName("node-a", "Remote Newest");
        expect(afterSecond?.name).toBe("My Custom Label");
        expect(afterSecond?.remote_name).toBe("Remote Newest");

        expect(service.applyRemoteName("missing", "Ghost")).toBeUndefined();
        expect(() => service.applyRemoteName("node-a", "   ")).toThrow();
        expect(() => service.applyRemoteName("node-a", "x".repeat(65))).toThrow();
        expect(service.get("node-a")?.remote_name).toBe("Remote Newest");
    });

    it("rejects invalid pairing inputs without storing a peer", () => {
        const { service } = openTemp();
        expect(() => service.upsertFromPairing({ ...pairInput("node-a", "   ") })).toThrow();
        expect(() => service.upsertFromPairing({ ...pairInput("node-a", "x".repeat(65)) })).toThrow();
        expect(() => service.upsertFromPairing({ ...pairInput("node-a", "Node A"), scopes: ["root" as never] })).toThrow();
        expect(() => service.upsertFromPairing({ ...pairInput("node-a", "Node A"), scopes: "read" as never })).toThrow();
        expect(service.list()).toEqual([]);
    });
});

describe("peer helper functions", () => {
    it("normalizes scopes in canonical order and expands implied scopes", () => {
        expect(normalizePeerScopes([])).toEqual([]);
        expect(normalizePeerScopes(["admin"])).toEqual(["read", "write", "admin"]);
        expect(normalizePeerScopes(["write"])).toEqual(["read", "write"]);
        expect(normalizePeerScopes(["admin", "read", "write", "admin"])).toEqual(["read", "write", "admin"]);
        expect(normalizePeerScopes(["write", "read"])).toEqual(["read", "write"]);
        expect(() => normalizePeerScopes("read")).toThrow();
        expect(() => normalizePeerScopes(["root"])).toThrow();
        expect(() => normalizePeerScopes([1])).toThrow();
    });

    it("parses stored JSON columns while tolerating corrupt values", () => {
        expect(parseStoredPeerScopes(JSON.stringify(["admin"]))).toEqual(["read", "write", "admin"]);
        expect(parseStoredPeerScopes("not json")).toEqual([]);
        expect(parseStoredPeerScopes(JSON.stringify({ read: true }))).toEqual([]);
        expect(parseStoredPeerScopes(JSON.stringify(["root"]))).toEqual([]);
        expect(parseStoredAddresses(JSON.stringify(["ws://a:5001", 5, null, "ws://b:5001"]))).toEqual(["ws://a:5001", "ws://b:5001"]);
        expect(parseStoredAddresses("not json")).toEqual([]);
        expect(parseStoredAddresses(JSON.stringify({ a: 1 }))).toEqual([]);
        expect(normalizePeerCapabilities(["snapshot-store", "move-v2", "move-v2"])).toEqual(["snapshot-store", "move-v2"]);
        expect(normalizePeerCapabilities(["x".repeat(65)])).toEqual([]);
        expect(normalizePeerCapabilities("move-v2")).toEqual([]);
        expect(normalizePeerCapabilities([1])).toEqual([]);
        expect(parseStoredPeerCapabilities(JSON.stringify(["move-v2"]))).toEqual(["move-v2"]);
        expect(parseStoredPeerCapabilities("not json")).toEqual([]);
        expect(parseStoredPeerCapabilities(JSON.stringify({ move: true }))).toEqual([]);
    });

    it("advertises the port inventory capability and gates peer rows on it", () => {
        expect(PEER_CAPABILITIES).toContain(PEER_CAPABILITY_PORT_INVENTORY);
        expect(PEER_CAPABILITIES).toContain(PEER_CAPABILITY_PORT_REMAP_TRANSFER);
        const rows = new Map<string, { capabilities: string }>();
        const runtime = { peers: { get: (nodeId: string) => rows.get(nodeId) } } as unknown as Runtime;
        rows.set("inventory", { capabilities: JSON.stringify([PEER_CAPABILITY_PORT_INVENTORY]) });
        rows.set("legacy", { capabilities: JSON.stringify(["move-v2"]) });
        rows.set("corrupt", { capabilities: "not json" });
        expect(peerSupportsPortInventory(runtime, "inventory")).toBe(true);
        expect(peerSupportsPortInventory(runtime, "legacy")).toBe(false);
        expect(peerSupportsPortInventory(runtime, "corrupt")).toBe(false);
        expect(peerSupportsPortInventory(runtime, "missing")).toBe(false);
        rows.set("remap", { capabilities: JSON.stringify([PEER_CAPABILITY_PORT_INVENTORY, PEER_CAPABILITY_PORT_REMAP_TRANSFER]) });
        expect(peerSupportsPortRemapTransfer(runtime, "remap")).toBe(true);
        expect(peerSupportsPortRemapTransfer(runtime, "inventory")).toBe(false);
        expect(peerSupportsPortRemapTransfer(runtime, "corrupt")).toBe(false);
        expect(peerSupportsPortRemapTransfer(runtime, "missing")).toBe(false);
    });
});
