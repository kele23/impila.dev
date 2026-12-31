import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Database } from "./database";
import {
    AlertEventRepository,
    AuthSessionRepository,
    CertLockRepository,
    CertStoreRepository,
    ConsoleAuditRepository,
    McpAuditRepository,
    NodeIdentityRepository,
    OpsRunRepository,
    PeerInviteRepository,
    PeerRepository,
    SettingRepository,
    SnapshotRunRepository,
    SnapshotScheduleRepository,
    UserRepository,
} from "./repositories";
import { SettingsService } from "../services/settings";
import { AuthService, WEAK_PASSWORD_MESSAGE } from "../services/auth";
import { PeerService } from "../services/peers";

const tempDirs: string[] = [];

function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-db-test-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function openTemp() {
    const dir = makeTempDir();
    const db = new Database(dir);
    db.open();
    return { dir, db };
}

function tableNames(db: Database) {
    return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
}

const MESH_TABLES = ["node_identity", "peer", "peer_invite"];

describe("greenfield node:sqlite database", () => {
    it("creates tables, index and migration version on a fresh database", () => {
        const { db } = openTemp();

        expect(tableNames(db)).toEqual(
            expect.arrayContaining([
                "setting",
                "user",
                "user_invite",
                "webauthn_credential",
                "recovery_code",
                "tag",
                "user_tag_grant",
                "user_instance",
                "stack_tag",
                "console_audit",
                "api_token",
                "mcp_audit",
                "oauth_client",
                "oauth_authorization_code",
                "oauth_refresh_token",
                "snapshot_schedule",
                "snapshot_run",
                "alert_event",
                "ops_run",
                "gateway_route",
                "cert_store",
                "cert_lock",
                "auth_session",
                "port_inventory_cache",
                ...MESH_TABLES,
            ]),
        );
        expect(tableNames(db)).not.toContain("agent");
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(db.getCell<string>("PRAGMA journal_mode")).toBe("wal");
        expect(db.getCell<number>("PRAGMA foreign_keys")).toBe(1);
        const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => row.name);
        expect(indexes).toContain("index_console_audit_created");
        expect(indexes).toEqual(
            expect.arrayContaining([
                "index_api_token_user_id",
                "index_api_token_prefix",
                "index_mcp_audit_created_at",
                "index_peer_invite_secret_hash",
                "index_api_token_oauth_client",
                "index_api_token_oauth_family",
                "index_oauth_auth_code_client",
                "index_oauth_auth_code_expires",
                "index_oauth_refresh_client",
                "index_oauth_refresh_family",
                "index_oauth_refresh_user",
                "index_snapshot_run_stack_started",
                "index_alert_event_dedupe_created",
                "index_alert_event_status_created",
                "index_ops_run_kind_started",
                "index_ops_run_stack_started",
                "index_gateway_route_stack_service",
                "index_port_inventory_cache_captured",
                "index_cert_store_updated_at",
                "index_cert_lock_expires_at",
                "index_auth_session_user",
                "index_auth_session_expires",
                "index_auth_session_revoked",
            ]),
        );
        expect(indexes).toEqual(
            expect.arrayContaining([
                "index_user_invite_user_id",
                "index_user_invite_token_hash",
                "index_webauthn_credential_user_id",
                "index_recovery_code_user_id",
                "index_user_tag_grant_tag_id",
                "index_stack_tag_endpoint_stack",
                "index_stack_tag_tag_id",
            ]),
        );
        const tokenColumns = db.all<{ name: string }>("PRAGMA table_info(api_token)").map((row) => row.name);
        expect(tokenColumns).toContain("auth_version");
        const codeColumns = db.all<{ name: string }>("PRAGMA table_info(oauth_authorization_code)").map((row) => row.name);
        expect(codeColumns).toContain("auth_version");
        const refreshColumns = db.all<{ name: string }>("PRAGMA table_info(oauth_refresh_token)").map((row) => row.name);
        expect(refreshColumns).toContain("auth_version");
        const auditColumns = db.all<{ name: string }>("PRAGMA table_info(mcp_audit)").map((row) => row.name);
        expect(auditColumns).toContain("details");

        db.close();
    });

    it("is idempotent across restarts and preserves data", () => {
        const dir = makeTempDir();
        const first = new Database(dir);
        first.open();
        const users = new UserRepository(first);
        const created = users.create("admin", "hash");
        expect(created.id).toBeGreaterThan(0);
        first.close();

        const second = new Database(dir);
        second.open();
        const usersAgain = new UserRepository(second);
        expect(usersAgain.count()).toBe(1);
        expect(usersAgain.findFirst()?.username).toBe("admin");
        expect(second.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        second.close();
    });

    it("adopts an existing pre-migration table without losing rows", () => {
        const dir = makeTempDir();
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(
            "CREATE TABLE setting (id INTEGER PRIMARY KEY AUTOINCREMENT, key VARCHAR(200) NOT NULL UNIQUE, value TEXT, type VARCHAR(20))",
        );
        seed.prepare("INSERT INTO setting (key, value, type) VALUES ('legacy', '\"value\"', 'general')").run();
        seed.close();

        const db = new Database(dir);
        db.open();
        expect(tableNames(db)).toEqual(
            expect.arrayContaining([
                "setting",
                "user",
                "user_invite",
                "webauthn_credential",
                "recovery_code",
                "tag",
                "user_tag_grant",
                "user_instance",
                "stack_tag",
                "console_audit",
                "api_token",
                "mcp_audit",
                "alert_event",
                "ops_run",
                "gateway_route",
                "cert_store",
                "cert_lock",
                "auth_session",
                ...MESH_TABLES,
            ]),
        );
        expect(tableNames(db)).not.toContain("agent");
        expect(db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'legacy'")?.value).toBe('"value"');
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        db.close();
    });

    it("upgrades a version 1 database to the latest version without losing rows", () => {
        const dir = makeTempDir();
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(`
            CREATE TABLE setting (id INTEGER PRIMARY KEY AUTOINCREMENT, key VARCHAR(200) NOT NULL UNIQUE, value TEXT, type VARCHAR(20));
            CREATE TABLE \`user\` (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username VARCHAR(255) NOT NULL UNIQUE,
            password VARCHAR(255),
            active BOOLEAN NOT NULL DEFAULT 1,
            timezone VARCHAR(150),
            twofa_secret VARCHAR(64),
            twofa_status BOOLEAN NOT NULL DEFAULT 0,
            twofa_last_token VARCHAR(6)
            );
        `);
        seed.prepare("INSERT INTO setting (key, value, type) VALUES ('legacy', '\"value\"', 'general')").run();
        seed.prepare("INSERT INTO `user` (username, password, active) VALUES ('legacy', 'hash', 1)").run();
        seed.exec("PRAGMA user_version = 1");
        seed.close();

        const db = new Database(dir);
        db.open();
        expect(tableNames(db)).toEqual(
            expect.arrayContaining([
                "setting",
                "user",
                "user_invite",
                "webauthn_credential",
                "recovery_code",
                "tag",
                "user_tag_grant",
                "user_instance",
                "stack_tag",
                "api_token",
                "mcp_audit",
                "alert_event",
                "ops_run",
                "gateway_route",
                "cert_store",
                "cert_lock",
                "auth_session",
                ...MESH_TABLES,
            ]),
        );
        expect(db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'legacy'")?.value).toBe('"value"');
        const user = db.get<{ username: string; role: string; auth_version: number; password_login_enabled: number }>(
            "SELECT username, role, auth_version, password_login_enabled FROM `user` WHERE username = 'legacy'",
        );
        expect(user).toEqual({
            username: "legacy",
            role: "admin",
            auth_version: 0,
            password_login_enabled: 1,
        });
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        db.close();
    });

    it("drops the legacy agent table when upgrading from version 2", () => {
        const dir = makeTempDir();
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(
            "CREATE TABLE setting (id INTEGER PRIMARY KEY AUTOINCREMENT, key VARCHAR(200) NOT NULL UNIQUE, value TEXT, type VARCHAR(20))",
        );
        seed.exec(
            "CREATE TABLE `user` (id INTEGER PRIMARY KEY AUTOINCREMENT, username VARCHAR(255) NOT NULL UNIQUE, " +
                "password VARCHAR(255), active BOOLEAN NOT NULL DEFAULT 1, timezone VARCHAR(150), " +
                "twofa_secret VARCHAR(64), twofa_status BOOLEAN NOT NULL DEFAULT 0, twofa_last_token VARCHAR(6))",
        );
        seed.exec(
            "CREATE TABLE agent (id INTEGER PRIMARY KEY AUTOINCREMENT, url VARCHAR(255) NOT NULL UNIQUE, " +
                "username VARCHAR(255) NOT NULL, password VARCHAR(255) NOT NULL, name VARCHAR(255), active BOOLEAN NOT NULL DEFAULT 1)",
        );
        seed.prepare("INSERT INTO agent (url, username, password, name, active) VALUES ('http://old:5001', 'u', 'p', 'legacy', 1)").run();
        seed.exec("PRAGMA user_version = 2");
        seed.close();

        const db = new Database(dir);
        db.open();
        expect(tableNames(db)).not.toContain("agent");
        expect(tableNames(db)).toEqual(
            expect.arrayContaining([
                ...MESH_TABLES,
                "user_invite",
                "webauthn_credential",
                "recovery_code",
                "tag",
                "user_tag_grant",
                "user_instance",
                "stack_tag",
                "alert_event",
                "ops_run",
            ]),
        );
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        db.close();
    });

    it("adds mcp_audit details when upgrading from version 14 and survives a double-up", () => {
        const dir = makeTempDir();
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(`
            CREATE TABLE mcp_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_id INTEGER,
                user_id INTEGER,
                tool TEXT NOT NULL,
                required_scope TEXT NOT NULL,
                ok INTEGER NOT NULL,
                error_code TEXT,
                duration_ms INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX index_mcp_audit_created_at ON mcp_audit(created_at);
            INSERT INTO mcp_audit (token_id, user_id, tool, required_scope, ok, error_code, duration_ms, created_at)
                VALUES (7, 1, 'settings_get', 'read', 1, NULL, 12, '2026-01-01T00:00:00.000Z');
            PRAGMA user_version = 14;
        `);
        seed.close();

        const db = new Database(dir);
        db.open();
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(db.all<{ name: string }>("PRAGMA table_info(mcp_audit)").map((row) => row.name)).toContain("details");
        expect(db.get<{ tool: string; details: string | null }>("SELECT tool, details FROM mcp_audit WHERE id = 1")).toEqual({
            tool: "settings_get",
            details: null,
        });
        new McpAuditRepository(db).insert({
            tokenId: 7,
            userId: 1,
            tool: "settings_update",
            requiredScope: "admin",
            ok: true,
            errorCode: null,
            durationMs: 4,
            details: JSON.stringify({ node: "local", changed: ["trustProxy"] }),
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        expect(db.getCell<number>("SELECT COUNT(*) FROM mcp_audit")).toBe(2);

        // Re-running the v15 migration against a database that already has the column must not fail.
        db.exec("PRAGMA user_version = 14");
        db.close();
        const reopened = new Database(dir);
        reopened.open();
        expect(reopened.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(reopened.getCell<number>("SELECT COUNT(*) FROM mcp_audit")).toBe(2);
        expect(reopened.get<{ details: string | null }>("SELECT details FROM mcp_audit WHERE id = 2")?.details).toBe(
            JSON.stringify({ node: "local", changed: ["trustProxy"] }),
        );
        reopened.close();
    });
});

describe("repositories", () => {
    it("handles users, settings, node identity, peers, invites and joined console audit rows", () => {
        const { db } = openTemp();
        const users = new UserRepository(db);
        const settings = new SettingRepository(db);
        const identities = new NodeIdentityRepository(db);
        const peers = new PeerRepository(db);
        const invites = new PeerInviteRepository(db);
        const audit = new ConsoleAuditRepository(db);

        const user = users.create("alice", "hash1");
        expect(users.findByUsernameActive("alice")?.id).toBe(user.id);
        expect(users.findByIdActive(user.id)?.username).toBe("alice");
        users.updatePassword(user.id, "hash2");
        expect(users.findById(user.id)?.password).toBe("hash2");

        settings.insert("foo", JSON.stringify({ a: 1 }), "general");
        expect(settings.getValue("foo")).toBe('{"a":1}');
        settings.updateValueByKey("foo", JSON.stringify({ a: 2 }));
        expect(JSON.parse(settings.getValue("foo") as string)).toEqual({ a: 2 });
        settings.updateById(settings.findByKey("foo")!.id, JSON.stringify({ a: 3 }), "general");
        expect(settings.listByType("general").map((row) => row.key)).toEqual(["foo"]);

        // Node identity is a single row keyed by id = 1.
        expect(identities.get()).toBeUndefined();
        const identity = identities.insert({
            nodeId: "node-local",
            name: "Local Node",
            url: null,
            edPrivateKey: "ed-private",
            edPublicKey: "ed-public",
            xPrivateKey: "x-private",
            xPublicKey: "x-public",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(identity.id).toBe(1);
        expect(identity.node_id).toBe("node-local");
        expect(identities.get()?.x_private_key).toBe("x-private");
        identities.update(identity.id, { name: "Renamed", updatedAt: "2026-01-01T00:01:00.000Z" });
        expect(identities.get()?.name).toBe("Renamed");
        expect(identities.get()?.url).toBeNull();
        expect(identities.get()?.ed_private_key).toBe("ed-private");
        identities.update(identity.id, { url: "http://local:5001", updatedAt: "2026-01-01T00:02:00.000Z" });
        const updatedIdentity = identities.get()!;
        expect(updatedIdentity.url).toBe("http://local:5001");
        expect(updatedIdentity.name).toBe("Renamed");
        expect(updatedIdentity.updated_at).toBe("2026-01-01T00:02:00.000Z");
        expect(updatedIdentity.gateway_ed_private_key).toBeNull();
        expect(updatedIdentity.gateway_internal_token).toBeNull();
        identities.updateGatewayInternalToken(identity.id, "internal-token", "2026-01-01T00:02:30.000Z");
        expect(identities.get()?.gateway_internal_token).toBe("internal-token");
        expect(identities.get()?.updated_at).toBe("2026-01-01T00:02:30.000Z");
        identities.updateGatewayIdentity(identity.id, {
            gatewayEdPrivateKey: "gw-ed-private",
            gatewayEdPublicKey: "gw-ed-public",
            gatewayXPrivateKey: "gw-x-private",
            gatewayXPublicKey: "gw-x-public",
            gatewayCredentialNotBefore: "2026-01-01T00:00:00.000Z",
            gatewayCredentialExpiresAt: "2026-01-31T00:00:00.000Z",
            updatedAt: "2026-01-01T00:03:00.000Z",
        });
        const gatewayIdentity = identities.get()!;
        expect(gatewayIdentity.gateway_ed_private_key).toBe("gw-ed-private");
        expect(gatewayIdentity.gateway_x_public_key).toBe("gw-x-public");
        expect(gatewayIdentity.gateway_credential_expires_at).toBe("2026-01-31T00:00:00.000Z");
        expect(gatewayIdentity.ed_private_key).toBe("ed-private");

        // Peers keep JSON columns as text; partial updates preserve other columns.
        const peer = peers.insert({
            nodeId: "node-remote",
            name: "Remote",
            url: "http://remote:5001",
            edPublicKey: "ed-remote",
            xPublicKey: "x-remote",
            scopes: JSON.stringify(["read", "write"]),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(peer.id).toBeGreaterThan(0);
        expect(peer.addresses).toBe("[]");
        expect(peer.remote_version).toBeNull();
        expect(peer.remote_name).toBeNull();
        expect(peer.pairing_sas).toBeNull();
        expect(peer.capabilities).toBe("[]");
        expect(peer.gateway_data).toBeNull();
        expect(peers.findByNodeId("node-remote")?.name).toBe("Remote");
        peers.update("node-remote", {
            name: "Remote 2",
            url: null,
            addresses: JSON.stringify(["10.0.0.2:5001"]),
            edPublicKey: "ed-remote-2",
            xPublicKey: "x-remote-2",
            scopes: JSON.stringify(["admin", "write", "read"]),
            remoteVersion: "1.2.3",
            remoteName: "Remote Node",
            pairingSas: "ABCD-EFGH",
            lastSeenAt: "2026-01-01T00:02:00.000Z",
            capabilities: JSON.stringify(["snapshot-store", "move-v2"]),
            gatewayData: JSON.stringify({ credential: { version: 1 }, udpPort: 8443, wsPort: 8444 }),
            updatedAt: "2026-01-01T00:02:00.000Z",
        });
        const updatedPeer = peers.findByNodeId("node-remote")!;
        expect(updatedPeer.name).toBe("Remote 2");
        expect(updatedPeer.url).toBeNull();
        expect(JSON.parse(updatedPeer.addresses)).toEqual(["10.0.0.2:5001"]);
        expect(JSON.parse(updatedPeer.scopes)).toEqual(["admin", "write", "read"]);
        expect(updatedPeer.ed_public_key).toBe("ed-remote-2");
        expect(updatedPeer.x_public_key).toBe("x-remote-2");
        expect(updatedPeer.remote_version).toBe("1.2.3");
        expect(updatedPeer.remote_name).toBe("Remote Node");
        expect(updatedPeer.pairing_sas).toBe("ABCD-EFGH");
        expect(updatedPeer.last_seen_at).toBe("2026-01-01T00:02:00.000Z");
        expect(updatedPeer.capabilities).toBe(JSON.stringify(["snapshot-store", "move-v2"]));
        expect(updatedPeer.gateway_data).toBe(JSON.stringify({ credential: { version: 1 }, udpPort: 8443, wsPort: 8444 }));
        expect(updatedPeer.created_at).toBe("2026-01-01T00:00:00.000Z");
        expect(updatedPeer.updated_at).toBe("2026-01-01T00:02:00.000Z");
        peers.update("node-remote", { pairingSas: "WXYZ-1234", updatedAt: "2026-01-01T00:03:00.000Z" });
        expect(peers.findByNodeId("node-remote")?.pairing_sas).toBe("WXYZ-1234");
        expect(peers.findByNodeId("node-remote")?.name).toBe("Remote 2");
        peers.insert({
            nodeId: "node-other",
            name: "Other",
            url: null,
            edPublicKey: "ed-other",
            xPublicKey: "x-other",
            scopes: "[]",
            createdAt: "2026-01-01T00:04:00.000Z",
            updatedAt: "2026-01-01T00:04:00.000Z",
        });
        expect(peers.list().map((row) => row.node_id)).toEqual(["node-remote", "node-other"]);
        peers.deleteByNodeId("node-remote");
        expect(peers.findByNodeId("node-remote")).toBeUndefined();
        expect(peers.list().map((row) => row.node_id)).toEqual(["node-other"]);

        // Invite hashes are looked up by secret or code; markUsed is single-use.
        const invite = invites.insert({
            secretHash: "secret-hash",
            codeHash: "code-hash",
            scopes: JSON.stringify(["read"]),
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:10:00.000Z",
        });
        expect(invite.id).toBeGreaterThan(0);
        expect(invite.used_at).toBeNull();
        expect(invite.used_by_node_id).toBeNull();
        expect(invites.findBySecretHash("secret-hash")?.id).toBe(invite.id);
        expect(invites.findByCodeHash("code-hash")?.id).toBe(invite.id);
        expect(invites.findBySecretHash("missing")).toBeUndefined();
        expect(invites.findByCodeHash("missing")).toBeUndefined();
        expect(invites.markUsed(invite.id, "2026-01-01T00:01:00.000Z", "node-joiner")).toBe(true);
        expect(invites.markUsed(invite.id, "2026-01-01T00:02:00.000Z", "node-other")).toBe(false);
        const usedInvite = invites.findBySecretHash("secret-hash")!;
        expect(usedInvite.used_at).toBe("2026-01-01T00:01:00.000Z");
        expect(usedInvite.used_by_node_id).toBe("node-joiner");
        invites.insert({
            secretHash: "expired-hash",
            codeHash: "expired-code",
            scopes: "[]",
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T00:00:00.000Z",
        });
        invites.insert({
            secretHash: "future-hash",
            codeHash: "future-code",
            scopes: "[]",
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: "2026-01-01T01:00:00.000Z",
        });
        // Both the already-used invite (expires 00:10) and the expired one are removed.
        expect(invites.deleteExpired("2026-01-01T00:30:00.000Z")).toBe(2);
        expect(invites.findBySecretHash("expired-hash")).toBeUndefined();
        expect(invites.findBySecretHash("secret-hash")).toBeUndefined();
        expect(invites.findBySecretHash("future-hash")).toBeDefined();

        audit.insert({
            userId: user.id,
            endpoint: "",
            event: "open-console",
            command: null,
            stack: null,
            service: null,
            created: "2026-01-01 00:00:00",
        });
        audit.insert({
            userId: user.id,
            endpoint: "node-remote",
            event: "command",
            command: "ls",
            stack: "demo",
            service: null,
            created: "2026-01-01 00:00:01",
        });
        const rows = audit.list(10, 0);
        expect(audit.count()).toBe(2);
        expect(rows[0].event).toBe("command");
        expect(rows[0].username).toBe("alice");
        expect(rows[0].command).toBe("ls");
        expect(rows[1].event).toBe("open-console");
        db.close();
    });

    it("persists peer capabilities and exposes them on PeerInfo", () => {
        const { db } = openTemp();
        const service = new PeerService(new PeerRepository(db));
        const created = service.upsertFromPairing({
            nodeId: "node-caps",
            name: "Node Caps",
            url: null,
            edPublicKey: "ed",
            xPublicKey: "x",
            scopes: ["read"],
            pairingSas: null,
        });
        expect(created.capabilities).toBe("[]");
        expect(service.toInfo(created, "offline").capabilities).toEqual([]);

        const updated = service.applyRemoteCapabilities("node-caps", ["snapshot-store", "move-v2", "move-v2", "snapshot-store"]);
        expect(updated?.capabilities).toBe(JSON.stringify(["snapshot-store", "move-v2"]));
        expect(service.toInfo(updated as NonNullable<typeof updated>, "online").capabilities).toEqual(["snapshot-store", "move-v2"]);
        expect(service.listInfos(() => ({ status: "online" }))[0]?.capabilities).toEqual(["snapshot-store", "move-v2"]);
        expect(service.applyRemoteCapabilities("missing", ["move-v2"])).toBeUndefined();

        // Invalid capability lists clear stored capabilities instead of throwing.
        service.applyRemoteCapabilities("node-caps", ["move-v2", 5]);
        expect(service.toInfo(service.get("node-caps") as NonNullable<ReturnType<PeerService["get"]>>, "online").capabilities).toEqual([]);
        service.applyRemoteCapabilities("node-caps", "move-v2");
        expect(service.toInfo(service.get("node-caps") as NonNullable<ReturnType<PeerService["get"]>>, "online").capabilities).toEqual([]);
        db.close();
    });
});

describe("SettingsService", () => {
    it("preserves JSON typing, cache and type restrictions", async () => {
        const { db } = openTemp();
        const repo = new SettingRepository(db);
        const service = new SettingsService(repo);

        expect(await service.get("missing")).toBeNull();
        await service.set("flag", true, "general");
        expect(await service.get("flag")).toBe(true);

        await service.setSettings("general", {
            flag: false,
            object: { nested: [1, 2] },
        });
        expect(await service.get("flag")).toBe(false);
        expect(await service.get("object")).toEqual({ nested: [1, 2] });
        expect(await service.getSettings("general")).toEqual({
            flag: false,
            object: { nested: [1, 2] },
        });

        // Existing keys keep their type; setSettings only writes matching types.
        repo.insert("other", JSON.stringify("old"), "other");
        await service.setSettings("general", { other: "new", created: "yes" });
        expect(repo.getValue("other")).toBe('"old"');
        expect(JSON.parse(repo.getValue("created") as string)).toBe("yes");
        expect((await service.getSettings("general")).created).toBe("yes");

        // Raw-string values fall back instead of failing JSON parsing.
        repo.insert("raw", "not json", "general");
        expect(await service.get("raw")).toBe("not json");

        service.stopCacheCleaner();
        db.close();
    });
});

describe("AuthService", () => {
    it("validates setup, login, JWT, and password changes", async () => {
        const { db } = openTemp();
        const users = new UserRepository(db);
        const auth = new AuthService(users, new AuthSessionRepository(db));

        await expect(auth.setupAdmin("admin", "123")).rejects.toThrow(WEAK_PASSWORD_MESSAGE);
        const admin = await auth.setupAdmin("admin", "testpass1");
        expect(admin.username).toBe("admin");
        expect(auth.countUsers()).toBe(1);
        await expect(auth.setupAdmin("second", "testpass1")).rejects.toThrow("impila has been initialized.");

        expect(auth.login("admin", "wrong")).toBeNull();
        expect(auth.login("admin", "testpass1")?.id).toBe(admin.id);

        const secret = "jwt-secret";
        const token = auth.createJWT(admin, secret);
        expect(auth.verifyToken(token, secret).user?.username).toBe("admin");
        expect(auth.verifyToken(token, "wrong-secret").reason).toBe("invalid");
        expect(auth.verifyToken("not-a-jwt", secret).reason).toBe("invalid");

        expect(() => auth.verifyCurrentPassword(admin.id, "wrong")).toThrow("Incorrect current password");
        expect(() => auth.verifyCurrentPassword(admin.id, 5)).toThrow("Wrong data type?");
        expect(() => auth.changePassword(admin.id, "wrong", "newpass1")).toThrow("Incorrect current password");
        expect(() => auth.changePassword(admin.id, "testpass1", "1")).toThrow(WEAK_PASSWORD_MESSAGE);

        auth.changePassword(admin.id, "testpass1", "newpass1");
        expect(auth.login("admin", "testpass1")).toBeNull();
        expect(auth.login("admin", "newpass1")?.id).toBe(admin.id);
        // Tokens are invalidated by the password hash fingerprint.
        expect(auth.verifyToken(token, secret).reason).toBe("invalid");
        expect(auth.verifyToken(token, secret).message).toContain("password change");
        db.close();
    });
});

describe("snapshot schedule and run repositories", () => {
    it("persists schedules, lists due schedules and claims atomically", () => {
        const { db } = openTemp();
        const schedules = new SnapshotScheduleRepository(db);
        const base = {
            target: "local",
            frequency: "daily",
            atTime: "03:30",
            weekday: null,
            timezone: "Europe/Rome",
            enabled: true,
            keepLast: 7,
            keepDaily: 0,
            keepWeekly: 0,
            keepMonthly: 0,
            nextRunAt: "2026-01-02T02:30:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const inserted = schedules.upsert({ ...base, stackName: "alpha" });
        expect(inserted.id).toBeGreaterThan(0);
        expect(inserted.enabled).toBe(1);
        expect(inserted.weekday).toBeNull();

        const updated = schedules.upsert({
            ...base,
            stackName: "alpha",
            atTime: "04:00",
            enabled: false,
            nextRunAt: "2026-01-02T03:00:00.000Z",
            updatedAt: "2026-01-01T01:00:00.000Z",
        });
        expect(updated.id).toBe(inserted.id);
        expect(updated.created_at).toBe("2026-01-01T00:00:00.000Z");
        expect(updated.at_time).toBe("04:00");
        expect(updated.enabled).toBe(0);
        expect(updated.updated_at).toBe("2026-01-01T01:00:00.000Z");

        schedules.upsert({ ...base, stackName: "beta", nextRunAt: "2026-01-01T12:00:00.000Z" });
        expect(schedules.list().map((row) => row.stack_name)).toEqual(["alpha", "beta"]);
        expect(schedules.get("missing")).toBeUndefined();

        // Disabled alpha is never due; beta is due once its next run time passed.
        expect(schedules.listDue("2026-01-02T00:00:00.000Z").map((row) => row.stack_name)).toEqual(["beta"]);
        expect(schedules.listDue("2026-01-01T00:00:00.000Z")).toEqual([]);

        // claim advances only when the observed next_run_at still matches and the schedule is enabled.
        expect(
            schedules.claim(inserted.id, "2026-01-02T03:00:00.000Z", "2026-01-03T03:00:00.000Z", "2026-01-02T03:00:01.000Z"),
        ).toBeUndefined();
        const beta = schedules.get("beta") as NonNullable<ReturnType<SnapshotScheduleRepository["get"]>>;
        const claimed = schedules.claim(beta.id, "2026-01-01T12:00:00.000Z", "2026-01-02T12:00:00.000Z", "2026-01-01T12:00:01.000Z");
        expect(claimed?.next_run_at).toBe("2026-01-02T12:00:00.000Z");
        expect(claimed?.updated_at).toBe("2026-01-01T12:00:01.000Z");
        expect(
            schedules.claim(beta.id, "2026-01-01T12:00:00.000Z", "2026-01-03T12:00:00.000Z", "2026-01-01T12:00:02.000Z"),
        ).toBeUndefined();

        expect(schedules.deleteByStack("alpha")).toBe(1);
        expect(schedules.deleteByStack("alpha")).toBe(0);
        expect(schedules.delete("beta")).toBe(true);
        expect(schedules.delete("beta")).toBe(false);
        expect(schedules.list()).toEqual([]);
        db.close();
    });

    it("records, updates, lists and summarizes snapshot runs", () => {
        const { db } = openTemp();
        const runs = new SnapshotRunRepository(db);
        const first = runs.insert({
            scheduleId: 3,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "running",
            startedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(first.id).toBeGreaterThan(0);
        expect(first.snapshot_id).toBeNull();
        expect(first.warnings).toBe(0);
        expect(first.retention_deleted).toBe(0);
        expect(first.retention_error).toBeNull();

        runs.insert({
            scheduleId: null,
            stackName: "demo",
            trigger: "manual",
            target: "peer-a",
            status: "success",
            startedAt: "2026-01-02T00:00:00.000Z",
            snapshotId: "20260102-000000-abcd",
            sizeBytes: 100,
            warnings: 2,
            finishedAt: "2026-01-02T00:00:05.000Z",
            durationMs: 5000,
        });
        runs.insert({
            scheduleId: 3,
            stackName: "demo",
            trigger: "schedule",
            target: "local",
            status: "failed",
            startedAt: "2026-01-03T00:00:00.000Z",
            error: "boom",
            finishedAt: "2026-01-03T00:00:01.000Z",
            durationMs: 1000,
        });
        runs.insert({
            scheduleId: null,
            stackName: "other",
            trigger: "manual",
            target: "local",
            status: "success",
            startedAt: "2026-01-04T00:00:00.000Z",
        });

        const updated = runs.update(first.id, {
            status: "success",
            snapshotId: "20260101-000000-abcd",
            finishedAt: "2026-01-01T00:00:02.000Z",
            durationMs: 2000,
            sizeBytes: 50,
            warnings: 0,
            retentionDeleted: 4,
            retentionError: "retention boom",
        });
        expect(updated?.status).toBe("success");
        expect(updated?.snapshot_id).toBe("20260101-000000-abcd");
        expect(updated?.retention_deleted).toBe(4);
        expect(updated?.retention_error).toBe("retention boom");
        expect(runs.update(9999, { status: "failed" })).toBeUndefined();

        expect(runs.listByStack("demo", 10).map((row) => row.started_at)).toEqual([
            "2026-01-03T00:00:00.000Z",
            "2026-01-02T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
        ]);
        expect(runs.listByStack("demo", 2)).toHaveLength(2);
        expect(runs.listByStack("demo")).toHaveLength(3);
        expect(runs.latestByStack("demo")?.status).toBe("failed");
        expect(runs.latestSuccessByStack("demo")?.started_at).toBe("2026-01-02T00:00:00.000Z");
        expect(runs.latestSuccessByStack("missing")).toBeUndefined();
        expect(runs.listStackNames()).toEqual(["demo", "other"]);

        // Interrupted runs are marked failed with a duration when starting again.
        expect(runs.failRunning("Interrupted", "2026-01-05T00:00:10.000Z")).toBe(0);
        const crashed = runs.insert({
            scheduleId: 7,
            stackName: "crashed",
            trigger: "schedule",
            target: "local",
            status: "running",
            startedAt: "2026-01-05T00:00:00.000Z",
        });
        expect(runs.failRunning("Interrupted", "2026-01-05T00:00:10.000Z")).toBe(1);
        const recovered = runs.getById(crashed.id);
        expect(recovered?.status).toBe("failed");
        expect(recovered?.error).toBe("Interrupted");
        expect(recovered?.finished_at).toBe("2026-01-05T00:00:10.000Z");
        expect(recovered?.duration_ms).toBe(10000);
        expect(runs.latestByStack("demo")?.status).toBe("failed");

        // Detaching a schedule keeps run history but clears dangling schedule ids.
        expect(runs.detachSchedule("demo")).toBe(2);
        for (const row of runs.listByStack("demo")) {
            expect(row.schedule_id).toBeNull();
        }
        expect(runs.detachSchedule("demo")).toBe(0);

        expect(runs.deleteByStack("demo")).toBe(3);
        expect(runs.listByStack("demo")).toEqual([]);
        expect(runs.latestSuccessByStack("other")?.started_at).toBe("2026-01-04T00:00:00.000Z");
        db.close();
    });
});

describe("alert event and ops run repositories", () => {
    it("persists, updates, filters and retries alert events", () => {
        const { db } = openTemp();
        const events = new AlertEventRepository(db);
        const first = events.insert({
            kind: "backup-failed",
            dedupeKey: "backup-failed:1",
            subject: "demo",
            message: "disk full",
            payload: { stackName: "demo", runId: 1 },
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        expect(first.id).toBeGreaterThan(0);
        expect(first.status).toBe("pending");
        expect(first.attempts).toBe(0);
        expect(first.error).toBeNull();
        expect(first.sent_at).toBeNull();
        expect(JSON.parse(first.payload as string)).toEqual({ stackName: "demo", runId: 1 });

        const failed = events.update(first.id, {
            status: "failed",
            attempts: 1,
            error: "Webhook returned HTTP 500",
            sentAt: null,
        });
        expect(failed?.status).toBe("failed");
        expect(failed?.attempts).toBe(1);
        expect(failed?.error).toBe("Webhook returned HTTP 500");
        expect(events.update(9999, { status: "sent" })).toBeUndefined();

        events.insert({
            kind: "backup-failed",
            dedupeKey: "backup-failed:1",
            subject: "demo",
            message: "again",
            status: "pending",
            attempts: 3,
            createdAt: "2026-01-02T00:00:00.000Z",
        });
        events.insert({
            kind: "backup-stale",
            dedupeKey: "backup-stale:demo",
            subject: "demo",
            message: "stale",
            status: "pending",
            attempts: 1,
            createdAt: "2026-01-03T00:00:00.000Z",
        });
        events.insert({
            kind: "store-low-space",
            dedupeKey: "store-low-space",
            subject: "Backup store",
            message: "full",
            status: "sent",
            attempts: 1,
            createdAt: "2026-01-04T00:00:00.000Z",
            sentAt: "2026-01-04T00:00:01.000Z",
        });
        events.insert({
            kind: "host-disk",
            dedupeKey: "host-disk",
            subject: "Host disk",
            message: "skipped",
            status: "skipped",
            attempts: 0,
            error: "No alert webhook configured",
            createdAt: "2026-01-05T00:00:00.000Z",
        });

        expect(events.list().map((row) => row.kind)).toEqual([
            "host-disk",
            "store-low-space",
            "backup-stale",
            "backup-failed",
            "backup-failed",
        ]);
        expect(events.list({ kind: "backup-failed" }).map((row) => row.created_at)).toEqual([
            "2026-01-02T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
        ]);
        expect(events.list({ limit: 2 })).toHaveLength(2);
        expect(events.latestByDedupeKey("backup-failed:1")?.message).toBe("again");
        expect(events.latestByDedupeKey("missing")).toBeUndefined();

        // Only pending/failed rows with attempts below the cap are retried, oldest first.
        expect(events.listRetryable(3).map((row) => row.message)).toEqual(["disk full", "stale"]);
        const sent = events.update(first.id, { status: "sent", attempts: 2, error: null, sentAt: "2026-01-06T00:00:00.000Z" });
        expect(sent?.sent_at).toBe("2026-01-06T00:00:00.000Z");
        expect(events.listRetryable(3).map((row) => row.message)).toEqual(["stale"]);
        db.close();
    });

    it("records ops runs with durations and looks up the latest run per stack", () => {
        const { db } = openTemp();
        const runs = new OpsRunRepository(db);
        const update = runs.insert({
            kind: "update",
            stackName: "demo",
            status: "success",
            detail: "updated 2 images",
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:05.000Z",
        });
        expect(update.duration_ms).toBe(5000);
        expect(update.stack_name).toBe("demo");
        expect(update.finished_at).toBe("2026-01-01T00:00:05.000Z");

        const prune = runs.insert({
            kind: "prune",
            status: "failed",
            detail: "docker unavailable",
            startedAt: "2026-01-02T00:00:00.000Z",
        });
        expect(prune.stack_name).toBeNull();
        expect(prune.finished_at).toBeNull();
        expect(prune.duration_ms).toBeNull();

        runs.insert({
            kind: "heal",
            stackName: "demo",
            status: "success",
            startedAt: "2026-01-03T00:00:00.000Z",
            finishedAt: "2026-01-03T00:00:02.000Z",
        });
        runs.insert({
            kind: "update",
            stackName: "other",
            status: "failed",
            startedAt: "2026-01-04T00:00:00.000Z",
        });

        expect(runs.getById(update.id)?.detail).toBe("updated 2 images");
        expect(runs.list().map((row) => row.kind)).toEqual(["update", "heal", "prune", "update"]);
        expect(runs.list({ kind: "update" }).map((row) => row.stack_name)).toEqual(["other", "demo"]);
        expect(runs.list({ limit: 2 })).toHaveLength(2);
        expect(runs.latestForStack("demo")?.kind).toBe("heal");
        expect(runs.latestForStack("demo", "update")?.status).toBe("success");
        expect(runs.latestForStack("demo", "heal")?.started_at).toBe("2026-01-03T00:00:00.000Z");
        expect(runs.latestForStack("demo", "prune")).toBeUndefined();
        expect(runs.latestForStack("missing")).toBeUndefined();
        db.close();
    });

    it("stores certificate replicas with versions/tombstones and lease locks", () => {
        const { db } = openTemp();
        const store = new CertStoreRepository(db);
        const locks = new CertLockRepository(db);
        expect(store.all()).toEqual([]);
        expect(store.maxVersion()).toBe(0);
        const first = store.upsert({
            key: "acme/a/b",
            value: Buffer.from("v1"),
            version: 10,
            writer: "node-a",
            updatedAt: 1000,
            tombstone: false,
        });
        expect(store.get("acme/a/b")).toMatchObject({ version: 10, writer: "node-a", tombstone: 0 });
        expect(Buffer.from(first.value).toString()).toBe("v1");
        expect(store.maxVersion()).toBe(10);
        store.upsert({
            key: "acme/a/b/c",
            value: Buffer.from("child"),
            version: 11,
            writer: "node-a",
            updatedAt: 1001,
            tombstone: false,
        });
        store.upsert({
            key: "acme/a/d",
            value: Buffer.from("d"),
            version: 12,
            writer: "node-a",
            updatedAt: 1001,
            tombstone: false,
        });
        expect(store.listDescendants("acme/a").map((row) => row.key)).toEqual(["acme/a/b", "acme/a/b/c", "acme/a/d"]);
        expect(store.listUnder("acme/a/b").map((row) => row.key)).toEqual(["acme/a/b", "acme/a/b/c"]);
        store.upsert({
            key: "acme/a/b",
            value: new Uint8Array(0),
            version: 13,
            writer: "node-a",
            updatedAt: 1002,
            tombstone: true,
        });
        expect(store.get("acme/a/b")?.tombstone).toBe(1);
        expect(store.pruneTombstones(1002)).toBe(0);
        expect(store.pruneTombstones(1003)).toBe(1);
        expect(store.get("acme/a/b")).toBeUndefined();
        expect(store.delete("acme/a/d")).toBe(true);
        expect(store.delete("acme/a/d")).toBe(false);

        locks.upsert({ name: "issue_cert_x", owner: "node-a", expiresAt: 2000, updatedAt: 1000 });
        expect(locks.get("issue_cert_x")).toMatchObject({ owner: "node-a", expires_at: 2000 });
        locks.upsert({ name: "ari_1", owner: "node-b", expiresAt: 1500, updatedAt: 1000 });
        expect(locks.all().map((row) => row.name)).toEqual(["ari_1", "issue_cert_x"]);
        expect(locks.deleteOwned("issue_cert_x", "node-b")).toBe(false);
        expect(locks.deleteExpired(1600)).toBe(1);
        expect(locks.all().map((row) => row.name)).toEqual(["issue_cert_x"]);
        expect(locks.deleteOwned("issue_cert_x", "node-a")).toBe(true);
        expect(locks.all()).toEqual([]);
        db.close();
    });
});
