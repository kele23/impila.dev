import { describe, expect, it, vi } from "vitest";
import { peerHandlers } from "./peers";
import type { RpcContext, RpcReply } from "../context";
import { API_SCOPES, type ApiScope } from "../../services/api-tokens";
import { PairingError } from "../../services/pairing";
import type { DiscoveredNodeInfo } from "../../peer/discovery";
import type { LocalNodeInfo, PeerInfo, PeerStatus } from "../../services/peers";
import type { PeerRow } from "../../db/repositories";

const NOW = "2026-01-01T00:00:00.000Z";

function expandScopes(scopes: ApiScope[]): ApiScope[] {
    const selected = new Set(scopes);
    if (selected.has("admin")) {
        selected.add("write");
        selected.add("read");
    } else if (selected.has("write")) {
        selected.add("read");
    }
    return API_SCOPES.filter((scope) => selected.has(scope));
}

function makeRow(overrides: Partial<PeerRow> = {}): PeerRow {
    return {
        id: 1,
        node_id: "node-b",
        name: "Node B",
        url: "http://node-b:5001",
        addresses: "[]",
        ed_public_key: "peer-ed-public-key",
        x_public_key: "peer-x-public-key",
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: "1.5.0",
        remote_name: "Node B",
        pairing_sas: "AAAA-BBBB",
        last_seen_at: null,
        capabilities: JSON.stringify(["snapshot-store", "move-v2"]),
        gateway_data: null,
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
    };
}

function makeInfo(row: PeerRow, status: PeerStatus, version: string | null): PeerInfo {
    return {
        nodeId: row.node_id,
        name: row.name,
        url: row.url,
        addresses: JSON.parse(row.addresses) as string[],
        status,
        version,
        scopes: expandScopes(JSON.parse(row.scopes) as ApiScope[]),
        capabilities: JSON.parse(row.capabilities) as string[],
        fingerprint: "FP-" + row.node_id,
        pairingSas: row.pairing_sas,
        lastSeenAt: row.last_seen_at,
        createdAt: row.created_at,
    };
}

function createHarness() {
    const rows = new Map<string, PeerRow>();
    const peerRow = makeRow();
    rows.set(peerRow.node_id, peerRow);
    const local: LocalNodeInfo = {
        nodeId: "node-a",
        name: "Node A",
        url: null,
        fingerprint: "FP-node-a",
    };

    const peers = {
        get: vi.fn((nodeId: string) => rows.get(nodeId)),
        toInfo: vi.fn((row: PeerRow, status: PeerStatus, version: string | null = row.remote_version) => makeInfo(row, status, version)),
    };
    const manager = {
        listPayload: vi.fn(() => ({ local: { ...local }, peers: [makeInfo(peerRow, "online" as PeerStatus, peerRow.remote_version)] })),
        pushList: vi.fn(),
        pushInfo: vi.fn(),
        addPeer: vi.fn((peer: PeerRow) => {
            rows.set(peer.node_id, peer);
        }),
        updatePeer: vi.fn((nodeId: string, patch: { name?: string; scopes?: ApiScope[] }) => {
            const existing = rows.get(nodeId) as PeerRow;
            const next: PeerRow = {
                ...existing,
                name: patch.name ?? existing.name,
                scopes: patch.scopes ? JSON.stringify(expandScopes(patch.scopes)) : existing.scopes,
            };
            rows.set(nodeId, next);
            return makeInfo(next, "online" as PeerStatus, next.remote_version);
        }),
        removePeer: vi.fn((nodeId: string) => {
            rows.delete(nodeId);
        }),
        ping: vi.fn(async (nodeId: string) => {
            if (nodeId !== peerRow.node_id) {
                throw new Error("Node is offline");
            }
            return 12;
        }),
        getStatus: vi.fn(() => "online" as PeerStatus),
        getVersion: vi.fn(() => "1.5.0"),
    };
    const pairing = {
        createInvite: vi.fn((input: { baseUrl: string; scopes?: ApiScope[] }) => ({
            id: 7,
            url: input.baseUrl + "/pair#secret-token",
            secret: "secret-token",
            code: "AAAA-BBBB-CCCC-DDDD",
            expiresAt: "2030-01-01T00:00:00.000Z",
        })),
        consumeInvite: vi.fn(),
    };
    const nodeIdentity = {
        getLocalInfo: vi.fn(() => ({ ...local })),
        updateName: vi.fn((name: string) => {
            local.name = name;
        }),
    };
    const session = {
        id: "browser-1",
        endpoint: "",
        userID: 1 as number | undefined,
        isConnected: () => true,
        close: () => {},
    };
    const accessControl = {
        cleanupEndpoint: vi.fn(),
    };
    const authz = {
        requireAdmin(userId?: number) {
            if (!userId) {
                throw new Error("You are not logged in.");
            }
            if (userId !== 1) {
                throw new Error("Administrator access required");
            }
            return { id: userId, username: "admin", role: "admin" };
        },
        findActiveUser(userId?: number) {
            if (userId === 1) {
                return { id: 1, username: "admin", role: "admin" };
            }
            if (userId === 2) {
                return { id: 2, username: "user", role: "user" };
            }
            return undefined;
        },
        canAccessInstance: vi.fn(() => true),
    };
    const discovery = {
        listDiscovered: vi.fn((): DiscoveredNodeInfo[] => []),
    };
    const pushDiscovered = vi.fn();
    const runtime = { peerManager: manager, peers, pairing, nodeIdentity, accessControl, authz, discovery, pushDiscovered };
    const ctx = { runtime, session } as unknown as RpcContext;

    return { rows, local, peers, manager, pairing, nodeIdentity, session, ctx, authz, discovery, pushDiscovered };
}

async function call(handler: string, args: unknown[], ctx: RpcContext): Promise<unknown> {
    const replies: unknown[] = [];
    const reply: RpcReply = (...replyArgs: unknown[]) => {
        replies.push(replyArgs.length === 1 ? replyArgs[0] : replyArgs);
    };
    await peerHandlers[handler](ctx, args, reply);
    return replies[0];
}

describe("peer RPC handlers", () => {
    it("requires login for every peer handler", async () => {
        for (const handler of Object.keys(peerHandlers)) {
            const harness = createHarness();
            harness.session.userID = undefined;
            const res = await call(handler, [{}], harness.ctx);
            expect(res, handler).toEqual({ ok: false, msg: "You are not logged in.", msgi18n: true });
        }
    });

    it("returns the local node and peer list", async () => {
        const harness = createHarness();
        const res = await call("peerList", [], harness.ctx);
        expect(harness.manager.listPayload).toHaveBeenCalledTimes(1);
        expect(res).toMatchObject({
            ok: true,
            local: { nodeId: "node-a", name: "Node A" },
            peers: [{ nodeId: "node-b", status: "online", scopes: ["read", "write", "admin"] }],
        });
    });

    it("returns LAN-discovered nodes to admins only", async () => {
        const harness = createHarness();
        const discovered = [
            {
                nodeId: "node-c",
                name: "Node C",
                version: "1.5.0",
                url: "http://192.168.1.30:5001",
                addresses: ["http://192.168.1.30:5001"],
                fingerprint: "FP-node-c",
                lastSeenAt: NOW,
            },
        ];
        harness.discovery.listDiscovered.mockReturnValue(discovered);

        const res = await call("discoveredNodes", [], harness.ctx);
        expect(res).toEqual({ ok: true, discovered });

        harness.session.userID = 2;
        const denied = await call("discoveredNodes", [], harness.ctx);
        expect(denied).toEqual({ ok: false, msg: "Administrator access required", msgi18n: true });
    });

    it("keeps peerList readable for users but limits peer management to admins", async () => {
        const harness = createHarness();
        harness.session.userID = 2;
        const res = await call("peerList", [], harness.ctx);
        expect(res).toMatchObject({ ok: true, local: { nodeId: "node-a" } });
        expect((res as { peers: unknown[] }).peers).toHaveLength(1);
        for (const handler of [
            "discoveredNodes",
            "createPeerInvite",
            "consumePeerInvite",
            "updatePeer",
            "revokePeer",
            "pingPeer",
            "updateLocalNode",
        ]) {
            const denied = await call(
                handler,
                [{ nodeId: "node-b", name: "x", scopes: ["read"], baseUrl: "http://node-a:5001", link: "http://node-a:5001/pair#secret" }],
                harness.ctx,
            );
            expect(denied, handler).toEqual({ ok: false, msg: "Administrator access required", msgi18n: true });
        }
        expect(harness.manager.removePeer).not.toHaveBeenCalled();
        expect(harness.pairing.createInvite).not.toHaveBeenCalled();
    });

    it("filters paired-node metadata by the user's instance grants", async () => {
        const harness = createHarness();
        harness.session.userID = 2;
        harness.authz.canAccessInstance.mockReturnValue(false);
        const res = await call("peerList", [], harness.ctx);
        expect(res).toMatchObject({ ok: true, local: { nodeId: "node-a" }, peers: [] });
        harness.authz.canAccessInstance.mockReturnValue(true);
        const allowed = await call("peerList", [], harness.ctx);
        expect((allowed as { peers: Array<{ nodeId: string }> }).peers.map((peer) => peer.nodeId)).toEqual(["node-b"]);
    });

    describe("createPeerInvite", () => {
        it("uses the saved local node url when baseUrl is omitted", async () => {
            const harness = createHarness();
            harness.local.url = "http://node-a:5001";
            const res = await call("createPeerInvite", [{ scopes: ["read"] }], harness.ctx);
            expect(harness.pairing.createInvite).toHaveBeenCalledWith({ baseUrl: "http://node-a:5001", scopes: ["read"] });
            expect(harness.manager.pushList).toHaveBeenCalled();
            expect(res).toEqual({
                ok: true,
                invite: {
                    id: 7,
                    url: "http://node-a:5001/pair#secret-token",
                    secret: "secret-token",
                    code: "AAAA-BBBB-CCCC-DDDD",
                    expiresAt: "2030-01-01T00:00:00.000Z",
                },
            });
        });

        it("requires a baseUrl when the local node has no url", async () => {
            const harness = createHarness();
            const res = await call("createPeerInvite", [{}], harness.ctx);
            expect(harness.pairing.createInvite).not.toHaveBeenCalled();
            expect(res).toMatchObject({ ok: false, msg: "Node URL is required to create an invite" });
        });

        it("accepts an explicit http(s) baseUrl and trims it", async () => {
            const harness = createHarness();
            await call("createPeerInvite", [{ baseUrl: "https://node-a.example/base/" }], harness.ctx);
            expect(harness.pairing.createInvite).toHaveBeenCalledWith({ baseUrl: "https://node-a.example/base", scopes: undefined });
        });

        it("rejects invalid base URLs and scopes", async () => {
            for (const args of [
                [{ baseUrl: "ftp://node-a" }],
                [{ baseUrl: "not a url" }],
                [{ baseUrl: "http://node-a", scopes: ["root"] }],
                [{ baseUrl: "http://node-a", scopes: "read" }],
                [{ baseUrl: 42 }],
            ]) {
                const harness = createHarness();
                const res = await call("createPeerInvite", args, harness.ctx);
                expect(harness.pairing.createInvite).not.toHaveBeenCalled();
                expect(res).toMatchObject({ ok: false });
            }
        });
    });

    describe("consumePeerInvite", () => {
        it("stores the paired peer and returns the SAS + inviter info", async () => {
            const harness = createHarness();
            const peerRow = makeRow({ node_id: "node-c", name: "Node C", scopes: JSON.stringify(["read"]) });
            const inviter: LocalNodeInfo = { nodeId: "node-c", name: "Node C", url: "http://node-c:5001", fingerprint: "FP-node-c" };
            harness.pairing.consumeInvite.mockResolvedValue({ peer: peerRow, sas: "1234-5678", inviter });
            const res = await call(
                "consumePeerInvite",
                [
                    {
                        url: "http://node-c:5001",
                        kind: "code",
                        credential: "AAAA-BBBB-CCCC-DDDD",
                        myUrl: "http://node-a:5001",
                        grantScopes: ["read"],
                    },
                ],
                harness.ctx,
            );
            expect(harness.pairing.consumeInvite).toHaveBeenCalledWith({
                url: "http://node-c:5001",
                kind: "code",
                credential: "AAAA-BBBB-CCCC-DDDD",
                myUrl: "http://node-a:5001",
                grantScopes: ["read"],
            });
            expect(harness.manager.addPeer).toHaveBeenCalledWith(peerRow);
            expect(res).toMatchObject({
                ok: true,
                sas: "1234-5678",
                inviter,
                peer: { nodeId: "node-c", name: "Node C", scopes: ["read"] },
            });
        });

        it("maps pairing errors to stable messages", async () => {
            const cases: Array<[ConstructorParameters<typeof PairingError>[0], string]> = [
                ["invalid_invite", "Invalid or expired pairing code"],
                ["unreachable", "Unable to reach the peer node"],
                ["pairing_failed", "Pairing failed"],
                ["rate_limited", "Too many pairing attempts. Try again later."],
            ];
            for (const [code, msg] of cases) {
                const harness = createHarness();
                harness.pairing.consumeInvite.mockRejectedValue(new PairingError(code));
                const res = await call(
                    "consumePeerInvite",
                    [{ url: "http://node-c:5001", kind: "secret", credential: "secret-value" }],
                    harness.ctx,
                );
                expect(harness.manager.addPeer).not.toHaveBeenCalled();
                expect(res).toEqual({ ok: false, msg });
            }
        });

        it("validates url, kind, credential and grantScopes before calling pairing", async () => {
            for (const args of [
                [{}],
                [{ url: "http://node-c", kind: "password", credential: "x" }],
                [{ url: "http://node-c", kind: "code", credential: "" }],
                [{ url: "http://node-c", kind: "code", credential: "x", grantScopes: ["nope"] }],
                [{ url: "http://node-c", kind: "code", credential: "x", myUrl: 5 }],
            ]) {
                const harness = createHarness();
                const res = await call("consumePeerInvite", args, harness.ctx);
                expect(harness.pairing.consumeInvite).not.toHaveBeenCalled();
                expect(res).toMatchObject({ ok: false });
            }
        });
    });

    describe("updatePeer", () => {
        it("updates name and scopes", async () => {
            const harness = createHarness();
            const res = await call("updatePeer", [{ nodeId: "node-b", name: "  Renamed  ", scopes: ["read"] }], harness.ctx);
            expect(harness.manager.updatePeer).toHaveBeenCalledWith("node-b", { name: "Renamed", scopes: ["read"] });
            expect(res).toMatchObject({ ok: true, peer: { nodeId: "node-b", name: "Renamed", scopes: ["read"] } });
        });

        it("returns the current info when there is nothing to patch", async () => {
            const harness = createHarness();
            const res = await call("updatePeer", [{ nodeId: "node-b" }], harness.ctx);
            expect(harness.manager.updatePeer).not.toHaveBeenCalled();
            expect(res).toMatchObject({ ok: true, peer: { nodeId: "node-b" } });
        });

        it("rejects unknown peers and invalid fields", async () => {
            for (const args of [
                [{}],
                [{ nodeId: "missing" }],
                [{ nodeId: "node-b", name: "" }],
                [{ nodeId: "node-b", name: "x".repeat(65) }],
                [{ nodeId: "node-b", name: 7 }],
                [{ nodeId: "node-b", scopes: ["root"] }],
                [{ nodeId: "node-b", scopes: null }],
            ]) {
                const harness = createHarness();
                const res = await call("updatePeer", args, harness.ctx);
                expect(harness.manager.updatePeer).not.toHaveBeenCalled();
                expect(res).toMatchObject({ ok: false });
            }
        });
    });

    describe("revokePeer", () => {
        it("removes the peer and asks the manager to notify it", async () => {
            const harness = createHarness();
            const res = await call("revokePeer", [{ nodeId: "node-b" }], harness.ctx);
            expect(harness.manager.removePeer).toHaveBeenCalledWith("node-b", { notifyPeer: true });
            expect(res).toEqual({ ok: true });
        });

        it("rejects missing or unknown node ids", async () => {
            for (const args of [[{}], [{ nodeId: "missing" }], [{ nodeId: 5 }]]) {
                const harness = createHarness();
                const res = await call("revokePeer", args, harness.ctx);
                expect(harness.manager.removePeer).not.toHaveBeenCalled();
                expect(res).toMatchObject({ ok: false });
            }
        });
    });

    describe("pingPeer", () => {
        it("returns the measured latency", async () => {
            const harness = createHarness();
            const res = await call("pingPeer", [{ nodeId: "node-b" }], harness.ctx);
            expect(harness.manager.ping).toHaveBeenCalledWith("node-b");
            expect(res).toEqual({ ok: true, latencyMs: 12 });
        });

        it("replies with the manager error when the peer is offline", async () => {
            const harness = createHarness();
            harness.manager.ping.mockRejectedValue(new Error("Node is offline"));
            const res = await call("pingPeer", [{ nodeId: "node-b" }], harness.ctx);
            expect(res).toMatchObject({ ok: false, msg: "Node is offline" });
        });

        it("rejects unknown peers without pinging", async () => {
            const harness = createHarness();
            const res = await call("pingPeer", [{ nodeId: "missing" }], harness.ctx);
            expect(harness.manager.ping).not.toHaveBeenCalled();
            expect(res).toMatchObject({ ok: false });
        });
    });

    describe("updateLocalNode", () => {
        it("renames the local node and pushes the peer list", async () => {
            const harness = createHarness();
            const res = await call("updateLocalNode", [{ name: "  Home  " }], harness.ctx);
            expect(harness.nodeIdentity.updateName).toHaveBeenCalledWith("Home");
            expect(harness.manager.pushInfo).toHaveBeenCalled();
            expect(harness.manager.pushList).toHaveBeenCalled();
            expect(res).toMatchObject({ ok: true, local: { nodeId: "node-a", name: "Home" } });
        });

        it("rejects invalid names", async () => {
            for (const args of [[{}], [{ name: "" }], [{ name: "x".repeat(65) }], [{ name: 12 }]]) {
                const harness = createHarness();
                const res = await call("updateLocalNode", args, harness.ctx);
                expect(harness.nodeIdentity.updateName).not.toHaveBeenCalled();
                expect(res).toMatchObject({ ok: false });
            }
        });
    });
});
