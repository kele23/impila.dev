import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../db/database";
import { CertLockRepository, CertStoreRepository } from "../db/repositories";
import { CertStoreService } from "./cert-store";
import { handleCertStoreRequest, type CertStoreApiDeps } from "./cert-store-api";

const tempDirs: string[] = [];
const databases: Database[] = [];

function setup(overrides: Partial<CertStoreApiDeps> = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-certstore-api-"));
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
    const deps: CertStoreApiDeps = {
        token: "secret-token",
        certStore: service,
        acl: () => ({
            hostnames: new Set(["app.example.com"]),
            staticRouteIds: new Set(["route-1"]),
        }),
        ...overrides,
    };
    return { db, service, deps };
}

function call(deps: CertStoreApiDeps, body: unknown, options: { token?: string | null; method?: string } = {}) {
    const method = options.method ?? "POST";
    const headers: Record<string, string> = {};
    const token = options.token === undefined ? "secret-token" : options.token;
    if (token !== null) {
        headers.authorization = "Bearer " + token;
    }
    return handleCertStoreRequest(
        new Request("http://impila.local/api/internal/gateway/certstore", {
            method,
            headers,
            body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        }),
        deps,
    );
}

async function json(response: Response) {
    return (await response.json()) as Record<string, unknown>;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("internal certificate store API", () => {
    it("enforces the bearer token and request shape", async () => {
        const { deps } = setup();
        for (const token of [null, "", "wrong-token"]) {
            const response = await call(deps, { op: "exists", key: "acme/x/y" }, { token });
            expect(response.status).toBe(401);
            expect(await json(response)).toEqual({ ok: false, error: "unauthorized" });
        }
        const method = await call(deps, null, { method: "GET" });
        expect(method.status).toBe(405);
        expect(method.headers.get("allow")).toBe("POST");
        expect((await call(deps, "not-json")).status).toBe(400);
        expect((await call(deps, [])).status).toBe(400);
        expect((await call(deps, { key: "acme/x/y" })).status).toBe(400);
        expect((await call(deps, { op: "unknown", key: "acme/x/y" })).status).toBe(400);
        const invalidOp = await json(await call(deps, { op: 42 }));
        expect(invalidOp).toEqual({ ok: false, error: "bad_request" });
    });

    it("runs store, load, exists, stat, list and delete with ACL filtering", async () => {
        const { deps, service } = setup();
        const key = "certificates/issuer/app.example.com/app.example.com.crt";
        const value = Buffer.from("cert-bytes").toString("base64url");
        const stored = await call(deps, { op: "store", key, value });
        expect(stored.status).toBe(200);
        expect(await json(stored)).toEqual({ ok: true });

        const loaded = await call(deps, { op: "load", key });
        expect(loaded.status).toBe(200);
        expect(await json(loaded)).toEqual({ ok: true, value });

        expect(await json(await call(deps, { op: "exists", key }))).toEqual({ ok: true, exists: true });
        expect(await json(await call(deps, { op: "exists", key: "acme/missing/key" }))).toEqual({ ok: true, exists: false });

        const stat = await call(deps, { op: "stat", key });
        expect(stat.status).toBe(200);
        expect(await json(stat)).toMatchObject({
            ok: true,
            info: { key, size: 10, isTerminal: true },
        });
        expect((await call(deps, { op: "stat", key: "acme/missing/key" })).status).toBe(404);
        expect(await json(await call(deps, { op: "load", key: "acme/missing/key" }))).toEqual({
            ok: false,
            error: "not_found",
        });

        // Store unrelated namespaces directly, then verify List filters them out.
        await service.store("certificates/issuer/other.example.com/other.example.com.crt", Buffer.from("other"));
        await service.store("acme/issuer/users/alice/reg.json", Buffer.from("reg"));
        const listed = await call(deps, { op: "list", prefix: "certificates", recursive: true });
        expect(listed.status).toBe(200);
        const listedBody = await json(listed);
        expect(listedBody.ok).toBe(true);
        expect(listedBody.keys).toEqual([
            "certificates/issuer",
            "certificates/issuer/app.example.com",
            "certificates/issuer/app.example.com/app.example.com.crt",
        ]);
        const acme = await json(await call(deps, { op: "list", prefix: "acme", recursive: true }));
        expect(acme).toEqual({
            ok: true,
            keys: ["acme/issuer", "acme/issuer/users", "acme/issuer/users/alice", "acme/issuer/users/alice/reg.json"],
        });
        const children = await json(await call(deps, { op: "list", prefix: "certificates", recursive: false }));
        expect(children).toEqual({ ok: true, keys: ["certificates/issuer"] });

        // Static route keys are allowed for existing route ids only.
        const staticKey = "impila_static/route-1/cert.pem";
        expect((await call(deps, { op: "store", key: staticKey, value })).status).toBe(200);
        expect((await call(deps, { op: "load", key: staticKey })).status).toBe(200);
        expect((await call(deps, { op: "load", key: "impila_static/unknown/cert.pem" })).status).toBe(403);

        const deleted = await call(deps, { op: "delete", key });
        expect(deleted.status).toBe(200);
        expect(await json(deleted)).toEqual({ ok: true });
        expect((await call(deps, { op: "load", key })).status).toBe(404);
        expect((await call(deps, { op: "delete", key })).status).toBe(200);
    });

    it("rejects forbidden namespaces, invalid keys and malformed payloads", async () => {
        const { deps } = setup();
        for (const key of [
            "certificates/issuer/other.example.com/other.example.com.crt",
            "other/key",
            "acme",
            "impila_static/unknown/cert.pem",
        ]) {
            const response = await call(deps, { op: "load", key });
            expect(response.status).toBe(403);
            expect(await json(response)).toEqual({ ok: false, error: "forbidden" });
        }
        for (const key of ["", "/acme/x", "acme/../x", "acme//x", "acme\\x", 123]) {
            const response = await call(deps, { op: "load", key });
            expect(response.status).toBe(400);
        }
        expect((await call(deps, { op: "store", key: "acme/ok/key", value: "not base64 !!!" })).status).toBe(400);
        expect((await call(deps, { op: "store", key: "acme/ok/key", value: 123 })).status).toBe(400);
        expect((await call(deps, { op: "list", prefix: "acme/../x" })).status).toBe(400);
        expect((await call(deps, { op: "list", prefix: "" })).status).toBe(400);
        expect((await call(deps, { op: "list", prefix: "other" })).status).toBe(403);
        expect((await call(deps, { op: "list", prefix: "impila_static" })).status).toBe(403);
        expect((await call(deps, { op: "list", prefix: "acme", recursive: "yes" })).status).toBe(400);
    });

    it("maps lock, renew, lease and unlock ops and conflicts", async () => {
        const { deps, service } = setup();
        const name = "issue_cert_app.example.com";
        await service.acquireLock(name, 500, "node-b");
        const locked = await call(deps, { op: "lock", name, ttlMs: 500 });
        expect(locked.status).toBe(409);
        expect(await json(locked)).toEqual({ ok: false, error: "locked", holder: "node-b" });
        expect((await call(deps, { op: "renew", name, ttlMs: 500 })).status).toBe(409);
        expect(await json(await call(deps, { op: "lease", name, ttlMs: 500 }))).toEqual({ ok: false, error: "lost" });

        await service.releaseLock(name, "node-b");
        const acquired = await call(deps, { op: "lock", name, ttlMs: 500 });
        expect(acquired.status).toBe(200);
        expect(await json(acquired)).toEqual({ ok: true, acquired: true, ttlMs: 500 });
        expect(await json(await call(deps, { op: "renew", name, ttlMs: 700 }))).toEqual({ ok: true, ttlMs: 700 });
        expect(await json(await call(deps, { op: "lease", name, ttlMs: 800 }))).toEqual({ ok: true, ttlMs: 800 });
        expect(await json(await call(deps, { op: "unlock", name }))).toEqual({ ok: true });
        expect(await json(await call(deps, { op: "unlock", name }))).toEqual({ ok: true });
        expect((await call(deps, { op: "renew", name, ttlMs: 100 })).status).toBe(409);
        expect((await call(deps, { op: "lock", name: "bad name" })).status).toBe(400);
        expect((await call(deps, { op: "lock", name })).status).toBe(200);
        expect((await call(deps, { op: "unlock", name })).status).toBe(200);
        expect((await call(deps, { op: "lock", name, ttlMs: -1 })).status).toBe(400);
        expect((await call(deps, { op: "lock", name, ttlMs: 1.5 })).status).toBe(400);
    });
});
