import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATEWAY_CERTSTORE_CAPABILITY } from "../../../common/gateway";
import { Database } from "../../db/database";
import { CertLockRepository, CertStoreRepository, type PeerRow } from "../../db/repositories";
import { CertStoreService } from "../../services/cert-store";
import type { Runtime } from "../../runtime";
import type { RpcContext } from "../context";
import { certStoreHandlers } from "./cert-store";

const tempDirs: string[] = [];
const databases: Database[] = [];

function peerRow(capabilities: string[]): PeerRow {
    return {
        id: 1,
        node_id: "node-b",
        name: "Peer B",
        url: null,
        addresses: "[]",
        ed_public_key: "",
        x_public_key: "",
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: null,
        remote_name: null,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify(capabilities),
        gateway_data: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
    };
}

function setup(capabilities: string[]) {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-certstore-handler-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const service = new CertStoreService({
        storeRepo: new CertStoreRepository(db),
        lockRepo: new CertLockRepository(db),
        dataDir: dir,
        nodeId: "node-a",
    });
    const runtime = {
        certStore: service,
        peers: { get: (nodeId: string) => (nodeId === "node-b" ? peerRow(capabilities) : undefined) },
    } as unknown as Runtime;
    const context = (session: unknown) => ({ runtime, session }) as unknown as RpcContext;
    return { service, context };
}

async function invoke(
    handler: (ctx: RpcContext, args: unknown[], reply: (...args: unknown[]) => void) => unknown,
    ctx: RpcContext,
    args: unknown[],
) {
    const replies: unknown[] = [];
    await handler(ctx, args, (...replyArgs: unknown[]) => {
        replies.push(replyArgs.length === 1 ? replyArgs[0] : replyArgs);
    });
    return replies[0] as Record<string, unknown>;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("certificate store peer handlers", () => {
    it("rejects browser sessions and peers without gateway-certstore-v1", async () => {
        const legacy = setup([]);
        const record = {
            key: "acme/handler/key",
            value: Buffer.from("value").toString("base64url"),
            version: 1,
            writer: "node-b",
            updatedAt: 1,
            tombstone: false,
        };
        const browser = await invoke(certStoreHandlers.gatewayCertStorePut, legacy.context({ userID: 1 }), [record]);
        expect(browser).toMatchObject({ ok: false, msg: expect.stringMatching(/only accepted from paired peers/) });
        const oldPeer = await invoke(certStoreHandlers.gatewayCertStorePut, legacy.context({ peerNodeId: "node-b" }), [record]);
        expect(oldPeer).toMatchObject({ ok: false, msg: expect.stringMatching(/does not advertise gateway-certstore-v1/) });
        expect(legacy.service.getForPeer("acme/handler/key").found).toBe(false);
    });

    it("serves put, get, list, sync and lock events from a capable peer", async () => {
        const capable = setup([GATEWAY_CERTSTORE_CAPABILITY]);
        const ctx = capable.context({ peerNodeId: "node-b" });
        const value = Buffer.from("value").toString("base64url");
        const record = {
            key: "acme/handler/key",
            value,
            version: 5,
            writer: "node-b",
            updatedAt: 10,
            tombstone: false,
        };
        expect(await invoke(certStoreHandlers.gatewayCertStorePut, ctx, [record])).toEqual({
            ok: true,
            applied: true,
            version: 5,
        });
        const fetched = await invoke(certStoreHandlers.gatewayCertStoreGet, ctx, ["acme/handler/key"]);
        expect(fetched).toMatchObject({ ok: true, found: true, exists: true, entry: { key: "acme/handler/key", value } });
        const listed = await invoke(certStoreHandlers.gatewayCertStoreList, ctx, ["acme/handler", true]);
        expect(listed.ok).toBe(true);
        expect((listed.entries as Array<{ key: string }>).map((entry) => entry.key)).toEqual(["acme/handler/key"]);
        const syncReply = await invoke(certStoreHandlers.gatewayCertStoreSync, ctx, [capable.service.buildDigest()]);
        expect(syncReply).toMatchObject({ ok: true, entries: [], need: [], locks: [], needLocks: [] });
        const lockReply = await invoke(certStoreHandlers.gatewayCertLock, ctx, [
            { action: "acquire", name: "issue_cert_handler.example.com", ttlMs: 1000 },
        ]);
        expect(lockReply).toMatchObject({ ok: true, acquired: true, ttlMs: 1000 });
        expect(
            capable.service.handlePeerLock("node-b", { action: "acquire", name: "issue_cert_handler.example.com", ttlMs: 1000 }),
        ).toMatchObject({
            ok: true,
            acquired: true,
        });
        const release = await invoke(certStoreHandlers.gatewayCertLock, ctx, [
            { action: "release", name: "issue_cert_handler.example.com" },
        ]);
        expect(release).toMatchObject({ ok: true });
    });
});
