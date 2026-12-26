import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Database } from "./database";
import { AgentRepository, ConsoleAuditRepository, SettingRepository, UserRepository } from "./repositories";
import { SettingsService } from "../services/settings";
import { AuthService, WEAK_PASSWORD_MESSAGE } from "../services/auth";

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

describe("greenfield node:sqlite database", () => {
    it("creates tables, index and migration version on a fresh database", () => {
        const { db } = openTemp();

        expect(tableNames(db)).toEqual(expect.arrayContaining(["setting", "user", "agent", "console_audit", "api_token", "mcp_audit"]));
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(2);
        expect(db.getCell<string>("PRAGMA journal_mode")).toBe("wal");
        expect(db.getCell<number>("PRAGMA foreign_keys")).toBe(1);
        const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => row.name);
        expect(indexes).toContain("index_console_audit_created");
        expect(indexes).toEqual(
            expect.arrayContaining(["index_api_token_user_id", "index_api_token_prefix", "index_mcp_audit_created_at"]),
        );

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
        expect(second.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(2);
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
        expect(tableNames(db)).toEqual(expect.arrayContaining(["setting", "user", "agent", "console_audit", "api_token", "mcp_audit"]));
        expect(db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'legacy'")?.value).toBe('"value"');
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(2);
        db.close();
    });

    it("upgrades a version 1 database to version 2 without losing rows", () => {
        const dir = makeTempDir();
        const seed = new DatabaseSync(path.join(dir, "dockge.db"));
        seed.exec(
            "CREATE TABLE setting (id INTEGER PRIMARY KEY AUTOINCREMENT, key VARCHAR(200) NOT NULL UNIQUE, value TEXT, type VARCHAR(20))",
        );
        seed.prepare("INSERT INTO setting (key, value, type) VALUES ('legacy', '\"value\"', 'general')").run();
        seed.exec("PRAGMA user_version = 1");
        seed.close();

        const db = new Database(dir);
        db.open();
        expect(tableNames(db)).toEqual(expect.arrayContaining(["setting", "api_token", "mcp_audit"]));
        expect(db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'legacy'")?.value).toBe('"value"');
        expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(2);
        db.close();
    });
});

describe("repositories", () => {
    it("handles users, settings, agents and joined console audit rows", () => {
        const { db } = openTemp();
        const users = new UserRepository(db);
        const settings = new SettingRepository(db);
        const agents = new AgentRepository(db);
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

        const agent = agents.insert("http://agent:5001", "u", "p", "Agent 1");
        expect(agent.id).toBeGreaterThan(0);
        expect(agents.findByUrl("http://agent:5001")?.name).toBe("Agent 1");
        agents.updateNameByUrl("http://agent:5001", "Renamed");
        expect(agents.findByUrl("http://agent:5001")?.name).toBe("Renamed");
        agents.deleteByUrl("http://agent:5001");
        expect(agents.findByUrl("http://agent:5001")).toBeUndefined();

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
            endpoint: "agent:5001",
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
        const auth = new AuthService(users);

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
