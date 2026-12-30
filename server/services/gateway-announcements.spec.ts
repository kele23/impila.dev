import { describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import { generateNodeKeys, issueGatewayCredential } from "../peer/crypto";
import type { GatewayRoute } from "../../common/gateway";
import { buildLocalRouteAnnouncement, GatewayAnnouncements, type GatewayAnnouncementsOptions } from "./gateway-announcements";
import { PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_CERTSTORE, PEER_CAPABILITY_GATEWAY_DATA } from "./peers";

const NOW = Date.now();
const ISO_NOW = new Date(NOW).toISOString();

function route(overrides: Partial<GatewayRoute> = {}): GatewayRoute {
    return {
        id: "route-1",
        enabled: true,
        kind: "stack",
        role: "local",
        stack: "app",
        service: "web",
        targetPort: 3000,
        upstreams: [],
        healthChecks: true,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        healthPath: "/health",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "none",
        tlsCertRef: null,
        createdAt: ISO_NOW,
        updatedAt: ISO_NOW,
        ...overrides,
    };
}

function makePeer(
    nodeId: string,
    options: {
        name?: string;
        capabilities?: string[];
        descriptor?: "valid" | "none" | "forged" | "expired";
    } = {},
): PeerRow {
    const identity = generateNodeKeys();
    const gateway = generateNodeKeys();
    const capabilities = options.capabilities ?? [PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA];
    const descriptor = options.descriptor ?? "valid";
    let gatewayData: string | null = null;
    if (descriptor === "valid" || descriptor === "expired") {
        const expired = descriptor === "expired";
        const credential = issueGatewayCredential({
            nodeId,
            gatewayEdPublicKey: gateway.edPublicKey,
            gatewayXPublicKey: gateway.xPublicKey,
            identityEdPrivateKey: identity.edPrivateKey,
            notBefore: new Date(NOW - (expired ? 7_200_000 : 60_000)).toISOString(),
            expiresAt: new Date(NOW + (expired ? -3_600_000 : 3_600_000)).toISOString(),
        });
        gatewayData = JSON.stringify({ credential, udpPort: 8443, wsPort: 8444 });
    } else if (descriptor === "forged") {
        const forged = generateNodeKeys();
        const credential = issueGatewayCredential({
            nodeId,
            gatewayEdPublicKey: forged.edPublicKey,
            gatewayXPublicKey: forged.xPublicKey,
            identityEdPrivateKey: forged.edPrivateKey,
            notBefore: new Date(NOW - 60_000).toISOString(),
            expiresAt: new Date(NOW + 3_600_000).toISOString(),
        });
        gatewayData = JSON.stringify({ credential, udpPort: 8443, wsPort: 8444 });
    }
    return {
        id: 1,
        node_id: nodeId,
        name: options.name ?? "Peer " + nodeId,
        url: "http://192.168.68.121:5001",
        addresses: "[]",
        ed_public_key: identity.edPublicKey,
        x_public_key: identity.xPublicKey,
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: null,
        remote_name: options.name ?? "Peer " + nodeId,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(capabilities),
        gateway_data: gatewayData,
        created_at: ISO_NOW,
        updated_at: ISO_NOW,
    };
}

function snapshot(routeId = "route-1", overrides: Partial<GatewayRoute> = {}, healthyTargets = 1) {
    const announcement = buildLocalRouteAnnouncement(route({ id: routeId, ...overrides }), healthyTargets);
    if (!announcement) {
        throw new Error("announcement not built");
    }
    return announcement;
}

function harness(rows: PeerRow[], online?: string[]) {
    const peers = new Map(rows.map((row) => [row.node_id, row]));
    const onlineSet = new Set(online ?? rows.map((row) => row.node_id));
    const broadcasts: unknown[] = [];
    const sent: Array<{ nodeId: string; snapshot: unknown }> = [];
    const onChange = vi.fn();
    const options: GatewayAnnouncementsOptions = {
        nodeId: "local-node",
        peers: {
            list: () => Array.from(peers.values()),
            get: (nodeId: string) => peers.get(nodeId),
        } as GatewayAnnouncementsOptions["peers"],
        statusOf: (nodeId: string) => (onlineSet.has(nodeId) ? "online" : "offline"),
        now: () => NOW,
        broadcast: (snap) => {
            broadcasts.push(snap);
        },
        sendToPeer: (nodeId, snap) => {
            sent.push({ nodeId, snapshot: snap });
        },
        onChange,
    };
    const service = new GatewayAnnouncements(options);
    return { service, peers, onlineSet, broadcasts, sent, onChange };
}

describe("GatewayAnnouncements", () => {
    it("builds local announcements for enabled stack routes only", () => {
        const hostname = buildLocalRouteAnnouncement(route({ hostnames: ["App.Example.com"] }), 3);
        expect(hostname).toMatchObject({
            id: "route-1",
            kind: "stack",
            stack: "app",
            service: "web",
            targetPort: 3000,
            ingressMode: "hostname",
            hostnames: ["app.example.com"],
            listenPort: null,
            healthyTargets: 3,
            enabled: true,
        });
        expect(buildLocalRouteAnnouncement(route({ ingressMode: "port", hostnames: [], listenPort: 8000 }), 0)).toMatchObject({
            ingressMode: "port",
            hostnames: [],
            listenPort: 8000,
            healthyTargets: 0,
        });
        expect(buildLocalRouteAnnouncement(route({ enabled: false }), 1)).toBeNull();
        expect(
            buildLocalRouteAnnouncement(
                route({ kind: "endpoint", stack: "", service: "api", upstreams: ["10.0.0.5:3000"], targetPort: 0 }),
                1,
            ),
        ).toBeNull();
    });

    it("broadcasts local snapshots only when they change and supports targeted sends", () => {
        const h = harness([]);
        const first = snapshot();
        expect(h.service.setLocalSnapshot({ routes: [first] })).toBe(true);
        expect(h.broadcasts).toEqual([{ routes: [first], endpoint: "local-node" }]);
        expect(h.service.setLocalSnapshot({ routes: [first], endpoint: "ignored" })).toBe(false);
        expect(h.broadcasts).toHaveLength(1);
        expect(h.service.setLocalSnapshot({ routes: [] })).toBe(true);
        expect(h.broadcasts).toHaveLength(2);
        h.service.sendLocalToPeer("node-b");
        expect(h.sent).toEqual([{ nodeId: "node-b", snapshot: { routes: [], endpoint: "local-node" } }]);
    });

    it("validates and replaces peer snapshots atomically and clears them", () => {
        const peer = makePeer("node-b");
        const h = harness([peer]);
        const first = snapshot("route-1");
        expect(h.service.handlePeerSnapshot("node-b", { routes: [first], endpoint: "node-b" })).toEqual({
            accepted: 1,
            stored: true,
        });
        expect(h.service.getPeerSnapshot("node-b")?.routes).toHaveLength(1);
        expect(h.onChange).toHaveBeenCalledTimes(1);

        // An invalid snapshot is ignored and the previous one stays intact.
        expect(h.service.handlePeerSnapshot("node-b", { routes: [{ id: "route-2" }] })).toEqual({
            accepted: 0,
            stored: false,
            reason: "invalid-snapshot",
        });
        expect(h.service.getPeerSnapshot("node-b")?.routes.map((item) => item.id)).toEqual(["route-1"]);
        expect(h.service.handlePeerSnapshot("node-b", { routes: [first], endpoint: "node-c" })).toEqual({
            accepted: 0,
            stored: false,
            reason: "endpoint-mismatch",
        });
        expect(h.service.getPeerSnapshot("node-b")?.routes).toHaveLength(1);
        expect(h.onChange).toHaveBeenCalledTimes(1);

        const second = snapshot("route-2", { hostnames: ["other.example.com"] }, 2);
        expect(h.service.handlePeerSnapshot("node-b", { routes: [second] })).toEqual({ accepted: 1, stored: true });
        expect(h.service.getPeerSnapshot("node-b")?.routes.map((item) => item.id)).toEqual(["route-2"]);
        expect(h.service.handlePeerSnapshot("node-b", { routes: [] })).toEqual({ accepted: 0, stored: true });
        expect(h.service.getPeerSnapshot("node-b")).toBeUndefined();
        expect(h.service.clearPeer("node-b")).toBe(false);
        expect(h.onChange).toHaveBeenCalledTimes(3);
    });

    it("rejects snapshots from offline or gateway-incapable peers", () => {
        const oldPeer = makePeer("node-old", { capabilities: [PEER_CAPABILITY_GATEWAY_DATA] });
        const missing = makePeer("node-missing", { descriptor: "none" });
        const forged = makePeer("node-forged", { descriptor: "forged" });
        const expired = makePeer("node-expired", { descriptor: "expired" });
        const offline = makePeer("node-offline");
        const h = harness([oldPeer, missing, forged, expired, offline], ["node-old", "node-missing", "node-forged", "node-expired"]);
        const announcement = snapshot();
        for (const nodeId of ["node-old", "node-offline", "unknown"]) {
            expect(h.service.handlePeerSnapshot(nodeId, { routes: [announcement] }), nodeId).toEqual({
                accepted: 0,
                stored: false,
                reason: "peer-not-eligible",
            });
            expect(h.service.getPeerSnapshot(nodeId)).toBeUndefined();
        }
        for (const nodeId of ["node-missing", "node-forged", "node-expired"]) {
            expect(h.service.handlePeerSnapshot(nodeId, { routes: [announcement] }), nodeId).toEqual({
                accepted: 1,
                stored: true,
            });
            expect(h.service.getPeerSnapshot(nodeId)).toBeDefined();
            expect(h.service.isPeerEligible(nodeId)).toBe(false);
            h.service.clearPeer(nodeId);
        }
        expect(h.service.isPeerEligible("node-offline")).toBe(false);
        expect(h.service.getPeerGatewayStatus("node-old").missingCapabilities).toEqual([PEER_CAPABILITY_GATEWAY]);
        expect(h.service.getPeerGatewayStatus("node-missing").descriptorPresent).toBe(false);
        expect(h.service.getPeerGatewayStatus("node-expired").descriptorValid).toBe(false);
    });

    it("derives hostname entry weights and ignores incompatible or non-hostname routes", () => {
        const eligible = makePeer("node-b");
        const zero = makePeer("node-c");
        const offline = makePeer("node-d");
        const h = harness([eligible, zero, offline], ["node-b", "node-c"]);
        const local = route();
        const announcement = snapshot("route-1", {}, 2);
        h.service.handlePeerSnapshot("node-b", { routes: [announcement], endpoint: "node-b" });
        h.service.handlePeerSnapshot("node-c", { routes: [snapshot("route-1", {}, 0)], endpoint: "node-c" });
        h.service.handlePeerSnapshot("node-d", { routes: [snapshot("route-1", {}, 5)], endpoint: "node-d" });

        expect(h.service.isRouteShared(local)).toBe(true);
        expect(h.service.deriveEntry(local, 3)).toEqual({
            localWeight: 3,
            peers: [
                { nodeId: "node-b", weight: 2 },
                { nodeId: "node-c", weight: 0 },
            ],
        });

        // Different hostnames, disabled peer route, port routes and disabled local routes are not shared.
        const other = route({ hostnames: ["other.example.com"] });
        h.service.clearPeer("node-c");
        h.service.handlePeerSnapshot("node-b", {
            routes: [snapshot("route-1", { hostnames: ["other.example.com"] }, 2)],
            endpoint: "node-b",
        });
        expect(h.service.deriveEntry(local, 3)).toBeUndefined();
        h.service.handlePeerSnapshot("node-b", {
            routes: [snapshot("route-1", { hostnames: ["app.example.com"] }, 2)],
            endpoint: "node-b",
        });
        expect(h.service.deriveEntry(other, 3)).toBeUndefined();
        expect(h.service.deriveEntry(local, 0)).toEqual({
            localWeight: 0,
            peers: [{ nodeId: "node-b", weight: 2 }],
        });
        expect(h.service.deriveEntry(route({ ingressMode: "port", hostnames: [], listenPort: 8000 }), 1)).toBeUndefined();
        expect(h.service.deriveEntry(route({ enabled: false }), 1)).toBeUndefined();
    });

    it("flags id conflicts, ingress conflicts and join eligibility in remote routes", () => {
        const b = makePeer("node-b", { name: "Node B" });
        const c = makePeer("node-c", { name: "Node C" });
        const h = harness([b, c]);
        const localRoutes = [
            route({ id: "route-1", hostnames: ["app.example.com"] }),
            route({ id: "route-2", ingressMode: "port", hostnames: [], listenPort: 8000 }),
            route({ id: "route-3", hostnames: ["taken.example.com"] }),
        ];
        h.service.handlePeerSnapshot("node-b", {
            routes: [
                snapshot("route-1", { hostnames: ["different.example.com"] }, 2),
                snapshot("route-2", { ingressMode: "port", hostnames: [], listenPort: 8000 }, 1),
                snapshot("route-new", { hostnames: ["new.example.com"] }, 4),
                snapshot("route-taken-by-id", { hostnames: ["taken.example.com"] }, 1),
            ],
            endpoint: "node-b",
        });
        h.service.handlePeerSnapshot("node-c", {
            routes: [snapshot("route-new", { hostnames: ["new.example.com"] }, 6)],
            endpoint: "node-c",
        });
        const remoteRoutes = h.service.getRemoteRoutes(localRoutes);
        const find = (peerNodeId: string, id: string) => remoteRoutes.find((item) => item.peerNodeId === peerNodeId && item.id === id);
        expect(find("node-b", "route-1")).toMatchObject({
            peerNodeId: "node-b",
            peerName: "Node B",
            peerOnline: true,
            eligible: true,
            conflict: true,
            hasLocalRow: true,
            joinable: false,
        });
        expect(find("node-b", "route-1")?.conflictReason).toContain("different ingress");
        expect(find("node-b", "route-2")).toMatchObject({ conflict: true, joinable: false, hasLocalRow: true });
        expect(find("node-b", "route-taken-by-id")?.conflict).toBe(true);
        expect(find("node-b", "route-new")).toMatchObject({
            conflict: false,
            joinable: true,
            hasLocalRow: false,
            eligible: true,
        });
        expect(find("node-c", "route-new")?.conflict).toBe(false);
        const warnings = h.service.getWarnings(localRoutes);
        expect(warnings.some((warning) => warning.code === "route-id-conflict" && warning.routeId === "route-1")).toBe(true);
        expect(warnings.some((warning) => warning.code === "route-ingress-conflict")).toBe(true);
    });

    it("reports capability, descriptor and ingress warnings", () => {
        const valid = makePeer("node-valid", { name: "Valid" });
        const old = makePeer("node-old", { name: "Old", capabilities: [] });
        const missing = makePeer("node-missing", { name: "Missing", descriptor: "none" });
        const forged = makePeer("node-forged", { name: "Forged", descriptor: "forged" });
        const h = harness([valid, old, missing, forged]);
        const localRoutes = [route({ id: "route-1", hostnames: ["app.example.com"] })];
        h.service.handlePeerSnapshot("node-valid", {
            routes: [snapshot("route-1", { hostnames: ["other.example.com"] }, 1)],
            endpoint: "node-valid",
        });
        const warnings = h.service.getWarnings(localRoutes);
        expect(warnings).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ code: "peer-missing-capability", peerNodeId: "node-old" }),
                expect.objectContaining({ code: "peer-missing-descriptor", peerNodeId: "node-missing" }),
                expect.objectContaining({ code: "peer-invalid-descriptor", peerNodeId: "node-forged" }),
                expect.objectContaining({ code: "route-id-conflict", peerNodeId: "node-valid", routeId: "route-1" }),
            ]),
        );
    });

    it("resolves join announcements and rejects missing or disagreeing peers", () => {
        const b = makePeer("node-b");
        const c = makePeer("node-c");
        const h = harness([b, c]);
        expect(() => h.service.resolveJoinAnnouncement("route-1")).toThrow(/No online peer announces gateway route route-1/);
        const announcement = snapshot("route-1", {}, 2);
        h.service.handlePeerSnapshot("node-b", { routes: [announcement], endpoint: "node-b" });
        expect(h.service.resolveJoinAnnouncement("route-1")).toEqual(announcement);
        h.service.handlePeerSnapshot("node-c", {
            routes: [snapshot("route-1", { hostnames: ["other.example.com"] }, 1)],
            endpoint: "node-c",
        });
        expect(() => h.service.resolveJoinAnnouncement("route-1")).toThrow(/announcements for gateway route route-1 disagree/);
    });

    it("excludes peers without gateway-certstore-v1 from shared ACME/static routes", () => {
        const legacy = makePeer("node-legacy", {
            name: "Legacy",
            capabilities: [PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA],
        });
        const capable = makePeer("node-capable", {
            name: "Capable",
            capabilities: [PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA, PEER_CAPABILITY_GATEWAY_CERTSTORE],
        });
        const h = harness([legacy, capable]);
        const acmeAnnouncement = snapshot("route-acme", { tlsMode: "acme" }, 2);
        const plainAnnouncement = snapshot("route-plain", { tlsMode: "none", hostnames: ["plain.example.com"] }, 1);
        h.service.handlePeerSnapshot("node-legacy", { routes: [acmeAnnouncement, plainAnnouncement], endpoint: "node-legacy" });
        h.service.handlePeerSnapshot("node-capable", { routes: [acmeAnnouncement], endpoint: "node-capable" });
        const local = route({ id: "route-acme", tlsMode: "acme", hostnames: ["app.example.com"] });
        expect(h.service.isRouteShared(local)).toBe(true);
        expect(h.service.deriveEntry(local, 1)).toEqual({
            localWeight: 1,
            peers: [{ nodeId: "node-capable", weight: 2 }],
        });
        expect(h.service.resolveJoinAnnouncement("route-acme")).toEqual(acmeAnnouncement);

        const plain = route({ id: "route-plain", tlsMode: "none", hostnames: ["plain.example.com"] });
        expect(h.service.deriveEntry(plain, 1)).toEqual({
            localWeight: 1,
            peers: [{ nodeId: "node-legacy", weight: 1 }],
        });

        const remoteAcme = h.service.getRemoteRoutes([local]).filter((entry) => entry.id === "route-acme");
        const fromLegacy = remoteAcme.find((entry) => entry.peerNodeId === "node-legacy");
        const fromCapable = remoteAcme.find((entry) => entry.peerNodeId === "node-capable");
        expect(fromLegacy).toMatchObject({ eligible: false, joinable: false });
        expect(fromCapable).toMatchObject({ eligible: true });

        const warnings = h.service.getWarnings([local]);
        expect(warnings).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: "peer-missing-certstore-capability", peerNodeId: "node-legacy" })]),
        );
        expect(
            warnings.some((warning) => warning.code === "peer-missing-certstore-capability" && warning.peerNodeId === "node-capable"),
        ).toBe(false);
    });

    it("stores snapshots from capable peers before their descriptor arrives and activates them later", () => {
        const row = makePeer("node-b", { name: "Node B", descriptor: "valid" });
        const validGatewayData = row.gateway_data;
        row.gateway_data = null;
        const h = harness([row]);
        const announcement = snapshot("route-1", { tlsMode: "none" }, 2);
        expect(h.service.handlePeerSnapshot("node-b", { routes: [announcement], endpoint: "node-b" })).toEqual({
            accepted: 1,
            stored: true,
        });
        expect(h.service.getPeerSnapshot("node-b")?.routes).toHaveLength(1);
        const local = route({ id: "route-1", tlsMode: "none" });
        expect(h.service.isPeerEligible("node-b")).toBe(false);
        expect(h.service.isRouteShared(local)).toBe(false);
        expect(h.service.deriveEntry(local, 1)).toBeUndefined();
        expect(h.service.getRemoteRoutes([local])[0]).toMatchObject({ eligible: false, joinable: false });
        expect(() => h.service.resolveJoinAnnouncement("route-1")).toThrow(/No online peer announces gateway route route-1/);

        // A later descriptor refresh activates the already stored snapshot.
        row.gateway_data = validGatewayData;
        expect(h.service.isPeerEligible("node-b")).toBe(true);
        expect(h.service.isRouteShared(local)).toBe(true);
        expect(h.service.deriveEntry(local, 1)).toEqual({
            localWeight: 1,
            peers: [{ nodeId: "node-b", weight: 2 }],
        });
        expect(h.service.getRemoteRoutes([])[0]).toMatchObject({ eligible: true, joinable: true, hasLocalRow: false });
        expect(h.service.resolveJoinAnnouncement("route-1")).toEqual(announcement);
    });

    it("accepts snapshots from peers with invalid descriptors but still rejects offline or incapable peers", () => {
        const forged = makePeer("node-forged", { descriptor: "forged" });
        const forgedHarness = harness([forged]);
        const forgedAnnouncement = snapshot("route-forged", { hostnames: ["forged.example.com"] }, 1);
        expect(forgedHarness.service.handlePeerSnapshot("node-forged", { routes: [forgedAnnouncement], endpoint: "node-forged" })).toEqual({
            accepted: 1,
            stored: true,
        });
        expect(forgedHarness.service.isPeerEligible("node-forged")).toBe(false);
        expect(forgedHarness.service.getPeerSnapshot("node-forged")?.routes).toHaveLength(1);
        expect(forgedHarness.service.getRemoteRoutes([])[0]).toMatchObject({ eligible: false, joinable: false });

        const offline = harness([makePeer("node-b")], []);
        expect(offline.service.handlePeerSnapshot("node-b", { routes: [snapshot("route-offline")], endpoint: "node-b" })).toEqual({
            accepted: 0,
            stored: false,
            reason: "peer-not-eligible",
        });
        const incapable = harness([makePeer("node-old", { capabilities: [] })]);
        expect(incapable.service.handlePeerSnapshot("node-old", { routes: [snapshot("route-old")], endpoint: "node-old" })).toEqual({
            accepted: 0,
            stored: false,
            reason: "peer-not-eligible",
        });
    });

    it("counts alternative healthy targets for local and backend routes from eligible peers only", () => {
        const local = harness([makePeer("node-a")]);
        local.service.handlePeerSnapshot("node-a", { routes: [snapshot("route-1", {}, 2)], endpoint: "node-a" });
        expect(local.service.alternativeHealthyTargets(route())).toEqual({ healthyTargets: 2, peers: ["node-a"] });
        expect(local.service.alternativeHealthyTargets(route({ hostnames: ["other.example.com"] }))).toEqual({
            healthyTargets: 0,
            peers: [],
        });
        expect(local.service.alternativeHealthyTargets(route({ enabled: false }))).toEqual({ healthyTargets: 0, peers: [] });
        expect(local.service.alternativeHealthyTargets(route({ ingressMode: "port", listenPort: 8080 }))).toEqual({
            healthyTargets: 0,
            peers: [],
        });
        local.onlineSet.delete("node-a");
        expect(local.service.alternativeHealthyTargets(route())).toEqual({ healthyTargets: 0, peers: [] });

        const backend = harness([makePeer("node-a"), makePeer("node-b")]);
        backend.service.handlePeerSnapshot("node-a", {
            routes: [snapshot("route-1", { role: "backend", stack: "app", service: "web" }, 3)],
            endpoint: "node-a",
        });
        backend.service.handlePeerSnapshot("node-b", {
            routes: [snapshot("route-1", { role: "backend", stack: "app", service: "web" }, 2)],
            endpoint: "node-b",
        });
        expect(backend.service.alternativeHealthyTargets(route({ role: "backend" }))).toEqual({
            healthyTargets: 5,
            peers: ["node-a", "node-b"],
        });
    });
});
