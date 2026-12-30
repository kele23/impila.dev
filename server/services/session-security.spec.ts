import { afterEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AuthSessionRepository, SettingRepository, UserRepository } from "../db/repositories";
import { AuthService, DEFAULT_SESSION_TTL_SECONDS } from "./auth";
import { ensureJwtSecret, revokeAllSessions, rotateJwtSecret } from "./session-security";

const dirs: string[] = [];
const databases: Database[] = [];

function openTemp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-session-security-"));
    dirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    return db;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("JWT secret and session rotation", () => {
    it("creates a stable secret and rotates it", () => {
        const db = openTemp();
        const settings = new SettingRepository(db);
        const first = ensureJwtSecret(settings);
        expect(first.length).toBeGreaterThan(30);
        expect(ensureJwtSecret(settings)).toBe(first);

        const rotated = rotateJwtSecret(settings);
        expect(rotated).not.toBe(first);
        expect(settings.getValue("jwtSecret")).toBe(rotated);
        expect(ensureJwtSecret(settings)).toBe(rotated);
    });

    it("invalidates tokens signed with the previous secret", () => {
        const db = openTemp();
        const settings = new SettingRepository(db);
        const users = new UserRepository(db);
        const auth = new AuthService(users, new AuthSessionRepository(db));
        const user = users.create("admin", "hash");
        const oldSecret = ensureJwtSecret(settings);
        const token = auth.createJWT(user, oldSecret);
        expect(auth.verifyToken(token, oldSecret).user?.id).toBe(user.id);
        const newSecret = rotateJwtSecret(settings);
        expect(auth.verifyToken(token, newSecret).reason).toBe("invalid");
    });

    it("bumps every user's auth_version to revoke all sessions", () => {
        const db = openTemp();
        const users = new UserRepository(db);
        const auth = new AuthService(users, new AuthSessionRepository(db));
        const secret = "test-secret";
        const alice = users.create("alice", "hash");
        const bob = users.create("bob", "hash");
        const aliceToken = auth.createJWT(alice, secret);
        const bobToken = auth.createJWT(bob, secret);
        expect(auth.verifyToken(aliceToken, secret).user?.id).toBe(alice.id);

        expect(revokeAllSessions(users)).toBe(2);
        expect(auth.verifyToken(aliceToken, secret).reason).toBe("invalid");
        expect(auth.verifyToken(bobToken, secret).reason).toBe("invalid");
    });
});

describe("JWT expiry", () => {
    it("embeds the configured session lifetime", () => {
        const db = openTemp();
        const users = new UserRepository(db);
        const user = users.create("admin", "hash");
        const auth = new AuthService(users, new AuthSessionRepository(db), 3600);
        const token = auth.createJWT(user, "secret");
        const decoded = jwt.decode(token) as { iat?: number; exp?: number };
        expect(decoded.exp).toBeDefined();
        expect((decoded.exp as number) - (decoded.iat as number)).toBe(3600);

        const defaultToken = new AuthService(users, new AuthSessionRepository(db)).createJWT(user, "secret");
        const defaultDecoded = jwt.decode(defaultToken) as { iat?: number; exp?: number };
        expect((defaultDecoded.exp as number) - (defaultDecoded.iat as number)).toBe(DEFAULT_SESSION_TTL_SECONDS);
    });

    it("rejects expired tokens as invalid", () => {
        const db = openTemp();
        const users = new UserRepository(db);
        const user = users.create("admin", "hash");
        const auth = new AuthService(users, new AuthSessionRepository(db));
        const expired = jwt.sign({ uid: user.id, av: user.auth_version, username: user.username }, "secret", { expiresIn: -10 });
        const result = auth.verifyToken(expired, "secret");
        expect(result.reason).toBe("invalid");
        expect(result.message).toContain("expired");
    });
});
