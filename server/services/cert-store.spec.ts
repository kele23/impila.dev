import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATEWAY_CERTSTORE_CAPABILITY, GATEWAY_CERTSTORE_EVENTS, type GatewayRoute } from "../../common/gateway";
import { Database } from "../db/database";
import { CertLockRepository, CertStoreRepository, type PeerRow } from "../db/repositories";
import {
    buildCertStoreAclContext,
    buildCertificateInventory,
    certificateExpiryWarnings,
    CERT_STORE_KEY_BYTES,
    CERT_STORE_KEY_FILE_MODE,
    CertStoreLockedError,
    CertStoreLockLostError,
    CertStoreService,
    certStoreKeyFilePath,
    certStoreKeyAllowed,
    certStoreListKeyAllowed,
    certStoreListPrefixAllowed,
    hasCertStoreEncryptionMagic,
    isValidCertLockName,
    isValidCertStoreKey,
    normalizeCertStorePrefix,
    staticCertificateStoreKeys,
    type CertStorePeerTransport,
} from "./cert-store";
import {
    certificateCoversHostnames,
    certificateHostnames,
    certificateNameMatchesHost,
    parseCertificatePem,
    validateStaticCertificate,
} from "./cert-crypto";
import type { PeerService, PeerStatus } from "./peers";

const tempDirs: string[] = [];
const databases: Database[] = [];
const certCache = new Map<string, { certificatePem: string; privateKeyPem: string }>();

function makeCert(
    hostnames: string[],
    options: { days?: number; cn?: string; san?: boolean } = {},
): { certificatePem: string; privateKeyPem: string } {
    const key =
        hostnames.join(",") + "|" + String(options.days ?? 30) + "|" + String(options.cn ?? "") + "|" + String(options.san !== false);
    const cached = certCache.get(key);
    if (cached) {
        return cached;
    }
    const dir = mkdtempSync(path.join(tmpdir(), "impila-cert-test-"));
    tempDirs.push(dir);
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const args = [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=" + (options.cn ?? hostnames[0] ?? "test.example.com"),
        "-days",
        String(options.days ?? 30),
    ];
    if (options.san !== false) {
        args.push("-addext", "subjectAltName=" + hostnames.map((host) => "DNS:" + host).join(","));
    }
    execFileSync("openssl", args, { stdio: "pipe" });
    const result = {
        certificatePem: readFileSync(certPath, "utf8"),
        privateKeyPem: readFileSync(keyPath, "utf8"),
    };
    certCache.set(key, result);
    return result;
}

function peerRow(nodeId: string): PeerRow {
    return {
        id: 1,
        node_id: nodeId,
        name: "Peer " + nodeId,
        url: null,
        addresses: "[]",
        ed_public_key: "",
        x_public_key: "",
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: null,
        remote_name: null,
        pairing_sas: null,
        last_seen_at: null,
        capabilities: JSON.stringify([GATEWAY_CERTSTORE_CAPABILITY]),
        gateway_data: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
    };
}

interface FakeNode {
    id: string;
    dir: string;
    db: Database;
    storeRepo: CertStoreRepository;
    lockRepo: CertLockRepository;
    service: CertStoreService;
    manager: FakePeerManager;
}

function dispatchEvent(target: CertStoreService, event: string, args: unknown[], from: string): unknown {
    if (event === GATEWAY_CERTSTORE_EVENTS.put) {
        return target.receivePeerPut(from, args[0]);
    }
    if (event === GATEWAY_CERTSTORE_EVENTS.get) {
        return target.getForPeer(args[0]);
    }
    if (event === GATEWAY_CERTSTORE_EVENTS.list) {
        return target.listForPeer(args[0], args[1] === true);
    }
    if (event === GATEWAY_CERTSTORE_EVENTS.sync) {
        return target.receivePeerSync(from, args[0]);
    }
    if (event === GATEWAY_CERTSTORE_EVENTS.lock) {
        return target.handlePeerLock(from, args[0]);
    }
    throw new Error("unknown certificate store event: " + event);
}

class FakePeerManager implements CertStorePeerTransport {
    silent = false;
    constructor(
        private readonly cluster: FakeCluster,
        private readonly selfId: string,
    ) {}
    call(peerNodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void, _timeoutMs?: number): void {
        if (this.silent) {
            return;
        }
        const target = this.cluster.nodes.get(peerNodeId);
        if (!target || !this.cluster.isOnline(this.selfId, peerNodeId)) {
            queueMicrotask(() => onReply([{ ok: false, msg: "Node is offline" }]));
            return;
        }
        queueMicrotask(() => {
            try {
                onReply([dispatchEvent(target.service, event, args, this.selfId)]);
            } catch (error) {
                onReply([{ ok: false, msg: error instanceof Error ? error.message : String(error) }]);
            }
        });
    }
    getStatus(nodeId: string): PeerStatus {
        return this.cluster.isOnline(this.selfId, nodeId) ? "online" : "offline";
    }
}

class FakeCluster {
    readonly nodes = new Map<string, FakeNode>();
    readonly statuses = new Map<string, Map<string, PeerStatus>>();
    nowMs = 1_000_000;
    private readonly dirs: string[] = [];
    private readonly dbs: Database[] = [];

    addNode(
        id: string,
        options: {
            ackTimeoutMs?: number;
            readTimeoutMs?: number;
            syncTimeoutMs?: number;
            lockTtlMs?: number;
            tombstoneRetentionMs?: number;
        } = {},
    ): FakeNode {
        const dir = mkdtempSync(path.join(tmpdir(), "impila-certstore-"));
        this.dirs.push(dir);
        const db = new Database(dir);
        db.open();
        this.dbs.push(db);
        const storeRepo = new CertStoreRepository(db);
        const lockRepo = new CertLockRepository(db);
        const node = {
            id,
            dir,
            db,
            storeRepo,
            lockRepo,
            service: null as unknown as CertStoreService,
            manager: null as unknown as FakePeerManager,
        };
        this.nodes.set(id, node);
        this.statuses.set(id, new Map());
        node.manager = new FakePeerManager(this, id);
        node.service = new CertStoreService({
            storeRepo,
            lockRepo,
            dataDir: dir,
            nodeId: id,
            peers: {
                list: () =>
                    Array.from(this.nodes.values())
                        .filter((candidate) => candidate.id !== id)
                        .map((candidate) => peerRow(candidate.id)),
            } as unknown as Pick<PeerService, "list">,
            peerManager: node.manager,
            now: () => this.nowMs,
            ackTimeoutMs: options.ackTimeoutMs ?? 30,
            readTimeoutMs: options.readTimeoutMs ?? 20,
            syncTimeoutMs: options.syncTimeoutMs ?? 50,
            lockTtlMs: options.lockTtlMs ?? 1000,
            tombstoneRetentionMs: options.tombstoneRetentionMs,
        });
        return node;
    }

    connectAll(): void {
        for (const from of this.nodes.keys()) {
            const map = this.statuses.get(from) as Map<string, PeerStatus>;
            for (const to of this.nodes.keys()) {
                if (from !== to) {
                    map.set(to, "online");
                }
            }
        }
    }

    setAllOnline(online: boolean): void {
        for (const map of this.statuses.values()) {
            for (const to of map.keys()) {
                map.set(to, online ? "online" : "offline");
            }
        }
    }

    isOnline(from: string, to: string): boolean {
        return this.statuses.get(from)?.get(to) === "online";
    }

    dispose(): void {
        for (const db of this.dbs.splice(0)) {
            db.close();
        }
        for (const dir of this.dirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
}

function singleService(options: { tombstoneRetentionMs?: number } = {}) {
    const cluster = new FakeCluster();
    const node = cluster.addNode("node-a", options);
    return { cluster, node, service: node.service };
}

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
        healthPath: "/",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "acme",
        tlsCertRef: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("CertStoreService local replica", () => {
    it("stores, loads, lists, stats, tombstones prefixes and re-stores keys", async () => {
        const { cluster, node, service } = singleService();
        try {
            const aliceReg = "acme/issuer/users/alice/reg.json";
            const aliceKey = "acme/issuer/users/alice/private.key";
            const bobReg = "acme/issuer/users/bob/reg.json";
            await service.store(aliceReg, Buffer.from("alice-reg"));
            await service.store(aliceKey, Buffer.from("alice-key"));
            await service.store(bobReg, Buffer.from("bob-reg"));

            expect((await service.load(aliceReg))?.toString()).toBe("alice-reg");
            expect(await service.exists(aliceReg)).toBe(true);
            expect(await service.exists("acme/issuer/users/alice")).toBe(true);
            expect(await service.exists("acme/issuer/users/missing")).toBe(false);
            expect(await service.load("acme/issuer/users/missing")).toBeNull();

            expect(await service.list("acme/issuer/users", false)).toEqual(["acme/issuer/users/alice", "acme/issuer/users/bob"]);
            expect(await service.list("acme/issuer/users", true)).toEqual([
                "acme/issuer/users/alice",
                "acme/issuer/users/alice/private.key",
                "acme/issuer/users/alice/reg.json",
                "acme/issuer/users/bob",
                "acme/issuer/users/bob/reg.json",
            ]);
            expect(await service.list("acme/other", false)).toEqual([]);

            const leafStat = await service.stat(aliceReg);
            expect(leafStat).toMatchObject({
                key: aliceReg,
                size: Buffer.byteLength("alice-reg"),
                isTerminal: true,
            });
            expect(Number.isFinite(Date.parse(leafStat?.modified ?? ""))).toBe(true);
            const directoryStat = await service.stat("acme/issuer/users/alice");
            expect(directoryStat).toMatchObject({
                key: "acme/issuer/users/alice",
                size: 0,
                isTerminal: false,
            });
            expect(await service.stat("acme/missing/key")).toBeNull();

            const beforeTombstone = node.storeRepo.get("acme/issuer/users/alice")?.version ?? 0;
            await service.delete("acme/issuer/users/alice");
            expect(await service.load(aliceReg)).toBeNull();
            expect(await service.load(aliceKey)).toBeNull();
            expect(await service.exists("acme/issuer/users/alice")).toBe(false);
            expect(await service.list("acme/issuer/users", false)).toEqual(["acme/issuer/users/bob"]);
            expect(node.storeRepo.get("acme/issuer/users/alice")?.tombstone).toBe(1);
            expect(node.storeRepo.get("acme/issuer/users/alice/reg.json")?.tombstone).toBe(1);
            expect(node.storeRepo.get("acme/issuer/users/alice/private.key")?.tombstone).toBe(1);
            await service.delete("acme/issuer/users/alice");
            expect(node.storeRepo.get("acme/issuer/users/alice")?.tombstone).toBe(1);

            await service.store(aliceReg, Buffer.from("alice-reg-2"));
            expect((await service.load(aliceReg))?.toString()).toBe("alice-reg-2");
            expect(await service.exists("acme/issuer/users/alice")).toBe(true);
            expect((node.storeRepo.get(aliceReg)?.version ?? 0) > beforeTombstone).toBe(true);
            expect(await service.list("acme/issuer/users/alice", false)).toEqual(["acme/issuer/users/alice/reg.json"]);
        } finally {
            cluster.dispose();
        }
    });

    it("resolves version conflicts by version and writer tie-break", async () => {
        const { cluster, node, service } = singleService();
        try {
            const key = "acme/issuer/conflict";
            await service.store(key, Buffer.from("v1"));
            const initial = node.storeRepo.get(key);
            if (!initial) {
                throw new Error("missing initial row");
            }
            const lower = service.receivePeerPut("node-b", {
                key,
                value: Buffer.from("older").toString("base64url"),
                version: initial.version - 1,
                writer: "node-z",
                updatedAt: initial.updated_at,
                tombstone: false,
            });
            expect(lower.applied).toBe(false);
            expect((await service.load(key))?.toString()).toBe("v1");

            const lowerWriter = service.receivePeerPut("node-b", {
                key,
                value: Buffer.from("same-v-lower-writer").toString("base64url"),
                version: initial.version,
                writer: "aaa",
                updatedAt: initial.updated_at,
                tombstone: false,
            });
            expect(lowerWriter.applied).toBe(false);

            const higherWriter = service.receivePeerPut("node-b", {
                key,
                value: Buffer.from("same-v-higher-writer").toString("base64url"),
                version: initial.version,
                writer: "zzz",
                updatedAt: initial.updated_at,
                tombstone: false,
            });
            expect(higherWriter.applied).toBe(true);
            expect((await service.load(key))?.toString()).toBe("same-v-higher-writer");

            const higherVersion = service.receivePeerPut("node-b", {
                key,
                value: Buffer.from("newer").toString("base64url"),
                version: initial.version + 5,
                writer: "aaa",
                updatedAt: initial.updated_at + 1,
                tombstone: false,
            });
            expect(higherVersion.applied).toBe(true);
            expect((await service.load(key))?.toString()).toBe("newer");
            const tombstoned = service.receivePeerPut("node-b", {
                key,
                value: "",
                version: initial.version + 6,
                writer: "bbb",
                updatedAt: initial.updated_at + 2,
                tombstone: true,
            });
            expect(tombstoned.applied).toBe(true);
            expect(await service.load(key)).toBeNull();
        } finally {
            cluster.dispose();
        }
    });

    it("prunes expired locks and retained tombstones", async () => {
        const cluster = new FakeCluster();
        const node = cluster.addNode("node-a", { tombstoneRetentionMs: 1000 });
        try {
            await node.service.store("acme/old/key", Buffer.from("x"));
            await node.service.delete("acme/old");
            await node.service.acquireLock("storage_clean", 500);
            cluster.nowMs += 500;
            node.service.cleanup();
            expect(node.lockRepo.get("storage_clean")).toBeUndefined();
            expect(node.storeRepo.get("acme/old")?.tombstone).toBe(1);
            cluster.nowMs += 1000;
            node.service.cleanup();
            expect(node.storeRepo.get("acme/old")).toBeUndefined();
            expect(node.storeRepo.get("acme/old/key")).toBeUndefined();
            expect(await node.service.load("acme/old/key")).toBeNull();
        } finally {
            cluster.dispose();
        }
    });
});

describe("certificate store ACL and key validation", () => {
    it("validates keys, prefixes and lock names", () => {
        expect(isValidCertStoreKey("acme/issuer/users/a")).toBe(true);
        expect(isValidCertStoreKey("certificates/issuer/example.com/example.com.crt")).toBe(true);
        expect(isValidCertStoreKey("")).toBe(false);
        expect(isValidCertStoreKey("/acme/x")).toBe(false);
        expect(isValidCertStoreKey("acme//x")).toBe(false);
        expect(isValidCertStoreKey("acme/./x")).toBe(false);
        expect(isValidCertStoreKey("acme/../x")).toBe(false);
        expect(isValidCertStoreKey("acme\\x")).toBe(false);
        expect(isValidCertStoreKey("acme/x\u0000y")).toBe(false);
        expect(isValidCertStoreKey("x".repeat(2000))).toBe(false);
        expect(normalizeCertStorePrefix("acme/issuer/")).toBe("acme/issuer");
        expect(normalizeCertStorePrefix("acme/../x")).toBeNull();
        expect(normalizeCertStorePrefix("")).toBeNull();

        expect(isValidCertLockName("issue_cert_example.com")).toBe(true);
        expect(isValidCertLockName("register_acme_account_x")).toBe(true);
        expect(isValidCertLockName("ari_abc-123")).toBe(true);
        expect(isValidCertLockName("issue_cert_*.example.com")).toBe(true);
        expect(isValidCertLockName("")).toBe(false);
        expect(isValidCertLockName("a/b")).toBe(false);
        expect(isValidCertLockName("a b")).toBe(false);
        expect(isValidCertLockName("../x")).toBe(false);
    });

    it("applies namespace ACL for keys, list prefixes and list output", () => {
        const acl = buildCertStoreAclContext([
            route(),
            route({ id: "static-route", hostnames: ["Static.Example.com."], tlsMode: "static" }),
            route({ id: "disabled", enabled: false, hostnames: ["disabled.example.com"] }),
            route({ id: "port-route", ingressMode: "hostname", hostnames: ["port.example.com"], listenPort: null }),
        ]);
        expect(Array.from(acl.hostnames).sort()).toEqual(["app.example.com", "port.example.com", "static.example.com"]);
        expect(acl.staticRouteIds.has("disabled")).toBe(true);

        expect(certStoreKeyAllowed("acme/issuer/users/a/private.key", acl)).toBe(true);
        expect(certStoreKeyAllowed("certificates/issuer/app.example.com/app.example.com.crt", acl)).toBe(true);
        expect(certStoreKeyAllowed("certificates/issuer/static.example.com/static.example.com.crt", acl)).toBe(true);
        expect(certStoreKeyAllowed("certificates/issuer/other.example.com/other.crt", acl)).toBe(false);
        expect(certStoreKeyAllowed("certificates/issuer/disabled.example.com/disabled.crt", acl)).toBe(false);
        expect(certStoreKeyAllowed("certificates/issuer", acl)).toBe(false);
        expect(certStoreKeyAllowed("impila_static/static-route/cert.pem", acl)).toBe(true);
        expect(certStoreKeyAllowed("impila_static/unknown-route/cert.pem", acl)).toBe(false);
        expect(certStoreKeyAllowed("other/key", acl)).toBe(false);
        expect(certStoreKeyAllowed("acme", acl)).toBe(false);
        expect(certStoreKeyAllowed("../acme/x", acl)).toBe(false);
        expect(certStoreKeyAllowed("/acme/x", acl)).toBe(false);

        expect(certStoreListPrefixAllowed("acme")).toBe(true);
        expect(certStoreListPrefixAllowed("acme/issuer")).toBe(true);
        expect(certStoreListPrefixAllowed("certificates")).toBe(true);
        expect(certStoreListPrefixAllowed("certificates/issuer")).toBe(true);
        expect(certStoreListPrefixAllowed("impila_static")).toBe(false);
        expect(certStoreListPrefixAllowed("other")).toBe(false);

        expect(certStoreListKeyAllowed("certificates/issuer", acl)).toBe(true);
        expect(certStoreListKeyAllowed("certificates/issuer/app.example.com", acl)).toBe(true);
        expect(certStoreListKeyAllowed("certificates/issuer/app.example.com/app.example.com.crt", acl)).toBe(true);
        expect(certStoreListKeyAllowed("certificates/issuer/other.example.com", acl)).toBe(false);
        expect(certStoreListKeyAllowed("certificates/issuer/other.example.com/other.crt", acl)).toBe(false);
        expect(certStoreListKeyAllowed("acme/issuer/users", acl)).toBe(true);
    });
});

describe("certificate crypto helpers", () => {
    it("parses certificates, hostnames and validates static pairs", () => {
        const valid = makeCert(["app.example.com", "www.example.com"]);
        const cert = parseCertificatePem(valid.certificatePem);
        expect(cert).not.toBeNull();
        if (!cert) {
            return;
        }
        expect(certificateHostnames(cert)).toEqual(["app.example.com", "www.example.com"]);
        expect(certificateCoversHostnames(cert, ["app.example.com", "www.example.com"])).toBe(true);
        expect(certificateCoversHostnames(cert, ["app.example.com", "other.example.com"])).toBe(false);
        expect(certificateNameMatchesHost("*.example.com", "a.example.com")).toBe(true);
        expect(certificateNameMatchesHost("*.example.com", "a.b.example.com")).toBe(false);
        expect(certificateNameMatchesHost("*.example.com", "example.com")).toBe(false);
        expect(parseCertificatePem("not a certificate")).toBeNull();

        const validated = validateStaticCertificate(valid, ["app.example.com"], Date.parse("2026-01-01T00:00:00.000Z"));
        expect(validated.certificatePem.endsWith("\n")).toBe(true);
        expect(validated.privateKeyPem.endsWith("\n")).toBe(true);

        const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        expect(() => validateStaticCertificate({ ...valid, privateKeyPem: otherKey }, ["app.example.com"])).toThrow(/does not match/);
        expect(() => validateStaticCertificate(valid, ["other.example.com"])).toThrow(/does not cover/);
        expect(() => validateStaticCertificate(valid, ["app.example.com"], Date.parse("2100-01-01T00:00:00.000Z"))).toThrow(/expired/);
        expect(() => validateStaticCertificate({ certificatePem: "bad", privateKeyPem: valid.privateKeyPem }, ["app.example.com"])).toThrow(
            /PEM certificate/,
        );
        expect(() =>
            validateStaticCertificate({ certificatePem: valid.certificatePem, privateKeyPem: "bad" }, ["app.example.com"]),
        ).toThrow(/PEM private key/);

        const wildcard = makeCert(["*.example.com"]);
        const wildcardCert = parseCertificatePem(wildcard.certificatePem);
        expect(wildcardCert).not.toBeNull();
        if (wildcardCert) {
            expect(certificateCoversHostnames(wildcardCert, ["api.example.com"])).toBe(true);
            expect(certificateCoversHostnames(wildcardCert, ["deep.api.example.com"])).toBe(false);
        }

        const cnOnly = makeCert([], { cn: "cn.example.com", san: false });
        const cnCert = parseCertificatePem(cnOnly.certificatePem);
        expect(cnCert).not.toBeNull();
        if (cnCert) {
            expect(certificateHostnames(cnCert)).toEqual(["cn.example.com"]);
        }
    });
});

describe("certificate store replication", () => {
    it("eagerly pushes stores to reachable members and supports read-through", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            const c = cluster.addNode("node-c");
            cluster.connectAll();

            await a.service.store("acme/issuer/challenge_tokens/app.example.com.json", Buffer.from("token"));
            expect(b.storeRepo.get("acme/issuer/challenge_tokens/app.example.com.json")?.tombstone).toBe(0);
            expect(c.storeRepo.get("acme/issuer/challenge_tokens/app.example.com.json")?.tombstone).toBe(0);
            expect((await b.service.load("acme/issuer/challenge_tokens/app.example.com.json"))?.toString()).toBe("token");

            // Read-through on a node that missed the store (partitioned at write time).
            cluster.setAllOnline(false);
            await a.service.store("acme/issuer/missed/key", Buffer.from("missed-value"));
            expect(b.storeRepo.get("acme/issuer/missed/key")).toBeUndefined();
            cluster.setAllOnline(true);
            expect((await b.service.load("acme/issuer/missed/key"))?.toString()).toBe("missed-value");
            expect(b.storeRepo.get("acme/issuer/missed/key")?.tombstone).toBe(0);
            expect(await b.service.exists("acme/issuer/missed/key")).toBe(true);
            expect(await b.service.stat("acme/issuer/missed/key")).toMatchObject({ isTerminal: true, size: 12 });

            // List read-through merges keys from multiple peers and persists them.
            cluster.setAllOnline(false);
            await a.service.store("acme/merge/a.json", Buffer.from("from-a"));
            await c.service.store("acme/merge/c.json", Buffer.from("from-c"));
            expect(b.storeRepo.get("acme/merge/a.json")).toBeUndefined();
            expect(b.storeRepo.get("acme/merge/c.json")).toBeUndefined();
            cluster.setAllOnline(true);
            const listed = await b.service.list("acme/merge", true);
            expect(listed).toEqual(["acme/merge/a.json", "acme/merge/c.json"]);
            expect(b.storeRepo.get("acme/merge/a.json")?.tombstone).toBe(0);
            expect(b.storeRepo.get("acme/merge/c.json")?.tombstone).toBe(0);
            expect(await b.service.exists("acme/merge")).toBe(true);
        } finally {
            cluster.dispose();
        }
    });

    it("bounds eager push and read-through waits when a peer is silent", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a", { ackTimeoutMs: 20, readTimeoutMs: 20 });
            cluster.addNode("node-b");
            cluster.connectAll();
            a.manager.silent = true;
            const started = Date.now();
            await a.service.store("acme/silent/key", Buffer.from("value"));
            const storeElapsed = Date.now() - started;
            expect(storeElapsed).toBeLessThan(800);
            expect((await a.service.load("acme/silent/key"))?.toString()).toBe("value");

            // A silent peer does not block read-through past the bounded timeout.
            const b = cluster.nodes.get("node-b");
            if (!b) {
                throw new Error("missing node-b");
            }
            a.manager.silent = false;
            b.manager.silent = true;
            // Store on node-b without pushing to node-a, then read through from node-a.
            await b.service.store("acme/silent/other", Buffer.from("other"));
            expect(a.storeRepo.get("acme/silent/other")).toBeUndefined();
            const readStarted = Date.now();
            const missing = await a.service.load("acme/only-on-b");
            expect(missing).toBeNull();
            expect(Date.now() - readStarted).toBeLessThan(800);
            expect((await a.service.load("acme/silent/other"))?.toString()).toBe("other");
        } finally {
            cluster.dispose();
        }
    });

    it("converges stores, tombstones and locks after a partition heals", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            cluster.setAllOnline(false);
            await a.service.store("acme/part/key-a", Buffer.from("a"));
            await b.service.store("acme/part/key-b", Buffer.from("b"));
            expect(a.storeRepo.get("acme/part/key-b")).toBeUndefined();
            expect(b.storeRepo.get("acme/part/key-a")).toBeUndefined();

            cluster.setAllOnline(true);
            await a.service.initiateSync(b.id);
            expect((await a.service.load("acme/part/key-b"))?.toString()).toBe("b");
            expect((await b.service.load("acme/part/key-a"))?.toString()).toBe("a");
            expect(a.storeRepo.get("acme/part/key-a")?.version).toBe(b.storeRepo.get("acme/part/key-a")?.version);
            expect(a.storeRepo.get("acme/part/key-b")?.version).toBe(b.storeRepo.get("acme/part/key-b")?.version);

            // Delete on one side during another partition, then converge via tombstone.
            cluster.setAllOnline(false);
            await a.service.delete("acme/part/key-a");
            cluster.setAllOnline(true);
            await a.service.initiateSync(b.id);
            expect(await a.service.load("acme/part/key-a")).toBeNull();
            expect(await b.service.load("acme/part/key-a")).toBeNull();
            expect(b.storeRepo.get("acme/part/key-a")?.tombstone).toBe(1);
            expect(b.storeRepo.get("acme/part/key-a/child")).toBeUndefined();
        } finally {
            cluster.dispose();
        }
    });

    it("catch-up runs when a peer becomes ready", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            cluster.setAllOnline(false);
            await a.service.store("acme/catchup/key", Buffer.from("ready"));
            cluster.setAllOnline(true);
            b.service.handlePeerReady(a.id);
            for (let attempt = 0; attempt < 50; attempt++) {
                if (b.storeRepo.get("acme/catchup/key")?.tombstone === 0) {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            expect((await b.service.load("acme/catchup/key"))?.toString()).toBe("ready");
        } finally {
            cluster.dispose();
        }
    });
});

describe("certificate store locks", () => {
    it("acquires, conflicts, renews and releases across peers", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            const name = "issue_cert_app.example.com";
            expect(await a.service.acquireLock(name, 1000)).toEqual({ ttlMs: 1000 });
            expect(b.lockRepo.get(name)?.owner).toBe("node-a");
            await expect(b.service.acquireLock(name, 1000)).rejects.toBeInstanceOf(CertStoreLockedError);
            await expect(b.service.acquireLock(name, 1000)).rejects.toMatchObject({ holder: "node-a" });

            cluster.nowMs += 400;
            expect(await a.service.renewLock(name, 1000)).toEqual({ ttlMs: 1000 });
            expect(b.lockRepo.get(name)?.expires_at).toBe(cluster.nowMs + 1000);
            expect(await a.service.renewLock(name, 200)).toEqual({ ttlMs: 200 });

            await a.service.releaseLock(name);
            expect(a.lockRepo.get(name)).toBeUndefined();
            expect(b.lockRepo.get(name)).toBeUndefined();
            expect(await b.service.acquireLock(name, 1000)).toEqual({ ttlMs: 1000 });
            await b.service.releaseLock(name);
        } finally {
            cluster.dispose();
        }
    });

    it("expires stale locks, allows takeover and reports lost renewals", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            const name = "register_acme_account_x";
            await a.service.acquireLock(name, 100);
            cluster.nowMs += 50;
            expect(await a.service.renewLock(name, 100)).toEqual({ ttlMs: 100 });
            cluster.nowMs += 150;
            await expect(a.service.renewLock(name, 100)).rejects.toBeInstanceOf(CertStoreLockLostError);
            expect(await b.service.acquireLock(name, 100)).toEqual({ ttlMs: 100 });
            expect(b.lockRepo.get(name)?.owner).toBe("node-b");
            await a.service.releaseLock(name);
            expect(b.lockRepo.get(name)?.owner).toBe("node-b");
            await b.service.releaseLock(name);
            expect(b.lockRepo.get(name)).toBeUndefined();
        } finally {
            cluster.dispose();
        }
    });

    it("keeps duplicate partition locks and converges deterministically", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            cluster.setAllOnline(false);
            const name = "storage_clean";
            await a.service.acquireLock(name, 1000);
            await b.service.acquireLock(name, 1000);
            expect(a.lockRepo.get(name)?.owner).toBe("node-a");
            expect(b.lockRepo.get(name)?.owner).toBe("node-b");
            cluster.setAllOnline(true);
            await b.service.initiateSync(a.id);
            await a.service.initiateSync(b.id);
            const winner = a.lockRepo.get(name);
            expect(winner).toBeDefined();
            expect(winner?.owner).toBe(b.lockRepo.get(name)?.owner);
            expect(winner?.expires_at).toBe(b.lockRepo.get(name)?.expires_at);
            expect(winner?.updated_at).toBe(b.lockRepo.get(name)?.updated_at);
        } finally {
            cluster.dispose();
        }
    });

    it("bounds lock acquire waits when a peer is silent", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a", { ackTimeoutMs: 20 });
            cluster.addNode("node-b");
            cluster.connectAll();
            a.manager.silent = true;
            const started = Date.now();
            expect(await a.service.acquireLock("issue_cert_silent", 1000)).toEqual({ ttlMs: 1000 });
            expect(Date.now() - started).toBeLessThan(800);
        } finally {
            cluster.dispose();
        }
    });
});

describe("certificate inventory", () => {
    it("builds ACME and static inventory entries with holders and skips corrupt PEM", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            cluster.addNode("node-b");
            const cert = makeCert(["app.example.com"]);
            const certKey = "certificates/issuer-key/app.example.com/app.example.com.crt";
            await a.service.store(certKey, Buffer.from(cert.certificatePem));
            await a.service.store("certificates/issuer-key/bad.example.com/bad.example.com.crt", Buffer.from("corrupt"));
            const staticKeys = staticCertificateStoreKeys("route-1");
            await a.service.store(staticKeys.certificateKey, Buffer.from(cert.certificatePem));
            await a.service.store(staticKeys.privateKeyKey, Buffer.from(cert.privateKeyPem));

            // Before the peer is online the inventory lists only the local holder.
            const localOnly = a.service.getInventory();
            expect(localOnly).toHaveLength(2);
            expect(localOnly.every((entry) => entry.holders.join(",") === "node-a" && entry.shared === false)).toBe(true);

            cluster.connectAll();
            const inventory = a.service.getInventory();
            expect(inventory).toHaveLength(2);
            expect(inventory.map((entry) => entry.source).sort()).toEqual(["acme", "static"]);
            for (const entry of inventory) {
                expect(entry.hostnames).toEqual(["app.example.com"]);
                expect(entry.issuer.length).toBeGreaterThan(0);
                expect(Number.isFinite(Date.parse(entry.notBefore))).toBe(true);
                expect(Number.isFinite(Date.parse(entry.notAfter))).toBe(true);
                expect(entry.holders).toEqual(["node-a", "node-b"]);
                expect(entry.shared).toBe(true);
            }

            const short = makeCert(["short.example.com"], { days: 1 });
            const shortRows = [{ key: "certificates/i/short.example.com/short.example.com.crt", value: Buffer.from(short.certificatePem) }];
            const shortInventory = buildCertificateInventory(shortRows, ["node-a"]);
            expect(shortInventory).toHaveLength(1);
            const notAfterMs = Date.parse(shortInventory[0].notAfter);
            expect(certificateExpiryWarnings(shortInventory, notAfterMs - 2 * 3600000)).toEqual([
                expect.objectContaining({ code: "certificate-expiring" }),
            ]);
            expect(certificateExpiryWarnings(shortInventory, notAfterMs - 2 * 86400000)).toEqual([]);
            expect(certificateExpiryWarnings(shortInventory, notAfterMs + 1)).toEqual([
                expect.objectContaining({ code: "certificate-expired" }),
            ]);
            expect(certificateExpiryWarnings(shortInventory, notAfterMs - 30 * 86400000)).toEqual([]);
        } finally {
            cluster.dispose();
        }
    });
});

function storedRowBytes(node: FakeNode, key: string): Buffer {
    const row = node.db.get<{ value: Uint8Array }>("SELECT value FROM cert_store WHERE key = ?", [key]);
    if (!row) {
        throw new Error("missing cert_store row for " + key);
    }
    return Buffer.from(row.value);
}

function storedDatabaseBytes(node: FakeNode): Buffer {
    const chunks: Buffer[] = [];
    for (const file of [node.db.sqlitePath, node.db.sqlitePath + "-wal"]) {
        if (existsSync(file)) {
            chunks.push(readFileSync(file));
        }
    }
    return Buffer.concat(chunks);
}

describe("certificate store encryption at rest", () => {
    it("stores encrypted values in SQLite, creates a 0600 key file, loads/deletes, and keeps inventory parsing", async () => {
        const { cluster, node, service } = singleService();
        try {
            const keyPath = certStoreKeyFilePath(node.dir);
            expect(existsSync(keyPath)).toBe(false);

            const cert = makeCert(["app.example.com"]);
            await service.saveStaticCertificate("route-1", cert.certificatePem, cert.privateKeyPem);

            expect(existsSync(keyPath)).toBe(true);
            if (process.platform !== "win32") {
                expect(statSync(keyPath).mode & 0o777).toBe(CERT_STORE_KEY_FILE_MODE);
            }
            expect(readFileSync(keyPath).byteLength).toBe(CERT_STORE_KEY_BYTES);

            const privateKeyKey = staticCertificateStoreKeys("route-1").privateKeyKey;
            const stored = storedRowBytes(node, privateKeyKey);
            expect(hasCertStoreEncryptionMagic(stored)).toBe(true);
            expect(stored.includes(Buffer.from("BEGIN PRIVATE KEY"))).toBe(false);
            expect(stored.includes(Buffer.from(cert.privateKeyPem))).toBe(false);
            const databaseBytes = storedDatabaseBytes(node);
            expect(databaseBytes.includes(Buffer.from("BEGIN PRIVATE KEY"))).toBe(false);
            expect(databaseBytes.includes(Buffer.from(cert.privateKeyPem))).toBe(false);

            const loaded = await service.loadStaticCertificate("route-1");
            expect(loaded).toEqual({ certificatePem: cert.certificatePem, privateKeyPem: cert.privateKeyPem });
            expect(await service.stat(privateKeyKey)).toMatchObject({
                size: Buffer.byteLength(cert.privateKeyPem),
                isTerminal: true,
            });
            expect(service.getInventory()).toEqual([expect.objectContaining({ source: "static", hostnames: ["app.example.com"] })]);

            await service.deleteStaticCertificates("route-1");
            expect(await service.loadStaticCertificate("route-1")).toBeNull();
            const tombstone = node.storeRepo.get(privateKeyKey);
            expect(tombstone?.tombstone).toBe(1);
            expect(tombstone?.value.byteLength).toBe(0);
        } finally {
            cluster.dispose();
        }
    });

    it("replicates plaintext over the peer wire format and encrypts with each node's own key", async () => {
        const cluster = new FakeCluster();
        try {
            const a = cluster.addNode("node-a");
            const b = cluster.addNode("node-b");
            cluster.connectAll();
            const key = "acme/issuer/users/alice/private.key";
            const secret = "-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----\n";
            await a.service.store(key, Buffer.from(secret));

            const wire = a.service.getForPeer(key);
            expect(wire.ok).toBe(true);
            expect(wire.found).toBe(true);
            expect(wire.entry?.value).toBe(Buffer.from(secret).toString("base64url"));
            expect((await b.service.load(key))?.toString()).toBe(secret);

            const aStored = storedRowBytes(a, key);
            const bStored = storedRowBytes(b, key);
            expect(hasCertStoreEncryptionMagic(aStored)).toBe(true);
            expect(hasCertStoreEncryptionMagic(bStored)).toBe(true);
            expect(aStored.includes(Buffer.from(secret))).toBe(false);
            expect(bStored.includes(Buffer.from(secret))).toBe(false);
            expect(aStored.equals(bStored)).toBe(false);
            expect(readFileSync(certStoreKeyFilePath(a.dir)).equals(readFileSync(certStoreKeyFilePath(b.dir)))).toBe(false);
        } finally {
            cluster.dispose();
        }
    });

    it("migrates legacy plaintext rows on startup and on read while preserving version/writer/timestamp", async () => {
        const cluster = new FakeCluster();
        try {
            const node = cluster.addNode("node-a");
            const startupKey = "acme/issuer/legacy/startup";
            node.storeRepo.upsert({
                key: startupKey,
                value: Buffer.from("legacy-startup-secret"),
                version: 42,
                writer: "node-old",
                updatedAt: 1234,
                tombstone: false,
            });
            node.service.start();
            node.service.stop();
            const startupRow = node.storeRepo.get(startupKey);
            expect(startupRow).toBeDefined();
            const startupStored = storedRowBytes(node, startupKey);
            expect(hasCertStoreEncryptionMagic(startupStored)).toBe(true);
            expect(startupStored.includes(Buffer.from("legacy-startup-secret"))).toBe(false);
            expect(startupRow).toMatchObject({ version: 42, writer: "node-old", updated_at: 1234, tombstone: 0 });
            expect((await node.service.load(startupKey))?.toString()).toBe("legacy-startup-secret");

            const lazyKey = "acme/issuer/legacy/lazy";
            node.storeRepo.upsert({
                key: lazyKey,
                value: Buffer.from("legacy-lazy-secret"),
                version: 7,
                writer: "node-lazy",
                updatedAt: 5678,
                tombstone: false,
            });
            expect((await node.service.load(lazyKey))?.toString()).toBe("legacy-lazy-secret");
            const lazyStored = storedRowBytes(node, lazyKey);
            expect(hasCertStoreEncryptionMagic(lazyStored)).toBe(true);
            expect(lazyStored.includes(Buffer.from("legacy-lazy-secret"))).toBe(false);
            expect(node.storeRepo.get(lazyKey)).toMatchObject({ version: 7, writer: "node-lazy", updated_at: 5678, tombstone: 0 });
        } finally {
            cluster.dispose();
        }
    });

    it("skips corrupt or undecryptable rows without crashing reads or inventory", async () => {
        const cluster = new FakeCluster();
        try {
            const node = cluster.addNode("node-a");
            const key = "certificates/issuer/app.example.com/app.example.com.crt";
            await node.service.store(key, Buffer.from("ciphertext-source"));
            const row = node.storeRepo.get(key);
            if (!row) {
                throw new Error("missing row");
            }
            const tampered = Buffer.from(row.value);
            tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff;
            node.storeRepo.upsert({
                key,
                value: tampered,
                version: row.version,
                writer: row.writer,
                updatedAt: row.updated_at,
                tombstone: false,
            });

            expect(await node.service.load(key)).toBeNull();
            expect(await node.service.stat(key)).toBeNull();
            expect(() => node.service.getInventory()).not.toThrow();
            expect(node.service.getInventory()).toEqual([]);
        } finally {
            cluster.dispose();
        }
    });

    it("fails closed when the key file is missing while encrypted rows exist, keeps locks working, and recovers when restored", async () => {
        const { cluster, node, service } = singleService();
        try {
            const key = "acme/issuer/users/alice/private.key";
            const secret = "missing-key-secret";
            await service.store(key, Buffer.from(secret));
            const keyPath = certStoreKeyFilePath(node.dir);
            const savedKey = readFileSync(keyPath);
            const encryptedBefore = storedRowBytes(node, key);
            rmSync(keyPath);

            const restarted = new CertStoreService({
                storeRepo: node.storeRepo,
                lockRepo: node.lockRepo,
                dataDir: node.dir,
                nodeId: "node-a",
            });
            expect(() => restarted.start()).not.toThrow();
            restarted.stop();
            expect(existsSync(keyPath)).toBe(false);
            await expect(restarted.load(key)).rejects.toThrow(/key file is missing/i);
            await expect(restarted.store("acme/issuer/new/key", Buffer.from("new"))).rejects.toThrow(/key file is missing/i);
            expect(existsSync(keyPath)).toBe(false);
            expect(storedRowBytes(node, key).equals(encryptedBefore)).toBe(true);
            expect(restarted.getInventory()).toEqual([]);

            expect(await restarted.acquireLock("issue_lock", 1000)).toEqual({ ttlMs: 1000 });
            expect(await restarted.renewLock("issue_lock", 1000)).toEqual({ ttlMs: 1000 });
            await restarted.releaseLock("issue_lock");
            expect(node.lockRepo.get("issue_lock")).toBeUndefined();

            writeFileSync(keyPath, savedKey, { mode: CERT_STORE_KEY_FILE_MODE });
            expect((await restarted.load(key))?.toString()).toBe(secret);
            await restarted.store("acme/issuer/new/key", Buffer.from("new"));
            expect((await restarted.load("acme/issuer/new/key"))?.toString()).toBe("new");
        } finally {
            cluster.dispose();
        }
    });
});
