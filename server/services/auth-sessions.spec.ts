import { afterEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { AuthSessionRepository, UserRepository } from "../db/repositories";
import { AuthService, MAX_SESSIONS_PER_USER, REVOKED_SESSION_RETENTION_MS } from "./auth";

const dirs: string[] = [];
const databases: Database[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-auth-sessions-"));
    dirs.push(dir);
    return dir;
}

function openTemp(dir = tempDir()) {
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const users = new UserRepository(db);
    const sessions = new AuthSessionRepository(db);
    const auth = new AuthService(users, sessions);
    return { dir, db, users, sessions, auth };
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("per-session JWTs and server-side session state", () => {
    it("issues a unique session id per token and persists its metadata", () => {
        const { users, sessions, auth } = openTemp();
        const alice = users.create("alice", "hash");
        const secret = "secret";
        const first = auth.createSessionToken(alice, secret);
        const second = auth.createSessionToken(alice, secret);

        expect(first.sessionId).not.toBe(second.sessionId);
        const decoded = jwt.decode(first.token) as { sid?: string; uid?: number; av?: number };
        expect(decoded.sid).toBe(first.sessionId);
        expect(decoded.uid).toBe(alice.id);
        expect(decoded.av).toBe(alice.auth_version);

        const row = sessions.findById(first.sessionId);
        expect(row).toMatchObject({ user_id: alice.id, auth_version: alice.auth_version, revoked_at: null });
        expect(row?.expires_at).toBe(first.expiresAt);
        const result = auth.verifyToken(first.token, secret);
        expect(result.user?.id).toBe(alice.id);
        expect(result.sessionId).toBe(first.sessionId);
    });

    it("rejects tokens without sid instead of leaving an indefinite bypass", () => {
        const { users, auth } = openTemp();
        const alice = users.create("alice", "hash");
        const legacy = jwt.sign({ uid: alice.id, av: alice.auth_version, username: alice.username }, "secret", {
            expiresIn: 3600,
        });
        const result = auth.verifyToken(legacy, "secret");
        expect(result.reason).toBe("invalid");
        expect(result.message).toContain("log in again");
    });

    it("rejects revoked sessions immediately and keeps auth_version checks", () => {
        const { db, users, auth } = openTemp();
        const alice = users.create("alice", "hash");
        const secret = "secret";
        const issued = auth.createSessionToken(alice, secret);
        expect(auth.isSessionActive(issued.sessionId, alice.id)).toBe(true);

        expect(auth.revokeSession(issued.sessionId, "test")).toBe(true);
        expect(auth.isSessionActive(issued.sessionId, alice.id)).toBe(false);
        expect(auth.verifyToken(issued.token, secret).reason).toBe("invalid");

        const fresh = auth.createSessionToken(alice, secret);
        users.bumpAuthVersion(alice.id);
        expect(auth.isSessionActive(fresh.sessionId, alice.id)).toBe(false);
        const bumped = auth.verifyToken(fresh.token, secret);
        expect(bumped.reason).toBe("invalid");
        expect(bumped.message).toContain("password change");

        const another = users.create("bob", "hash");
        const bobToken = auth.createSessionToken(another, secret);
        expect(auth.verifyToken(bobToken.token, secret).user?.id).toBe(another.id);
        db.run("UPDATE auth_session SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), bobToken.sessionId]);
        const expired = auth.verifyToken(bobToken.token, secret);
        expect(expired.reason).toBe("invalid");
        expect(expired.message).toContain("expired");
    });

    it("lists safe metadata for active, revoked and admin-wide sessions", () => {
        const { users, auth } = openTemp();
        const alice = users.create("alice", "hash");
        const bob = users.create("bob", "hash", "user");
        const secret = "secret";
        const aliceOne = auth.createSessionToken(alice, secret);
        const aliceTwo = auth.createSessionToken(alice, secret);
        const bobOne = auth.createSessionToken(bob, secret);
        auth.revokeSession(aliceTwo.sessionId, "self-revoke");

        const own = auth.listSessions({ userId: alice.id });
        expect(own.map((session) => session.id)).toEqual([aliceOne.sessionId]);
        expect(Object.keys(own[0])).not.toContain("token");
        expect(own[0]).toMatchObject({ userId: alice.id, username: "alice", active: true, revokedAt: null });

        const withRevoked = auth.listSessions({ userId: alice.id, includeRevoked: true });
        expect(withRevoked.find((session) => session.id === aliceTwo.sessionId)).toMatchObject({
            active: false,
            revokedReason: "self-revoke",
        });
        expect(withRevoked.find((session) => session.id === aliceOne.sessionId)?.active).toBe(true);

        const all = auth.listSessions();
        expect(all.map((session) => session.id).sort()).toEqual([aliceOne.sessionId, bobOne.sessionId].sort());

        expect(auth.revokeSessionsForUser(bob.id, "user-disabled")).toBe(1);
        expect(auth.listSessions({ userId: bob.id })).toEqual([]);
        expect(auth.verifyToken(bobOne.token, secret).reason).toBe("invalid");
    });

    it("revokes every session on reset and persists revocations across restart", () => {
        const dir = tempDir();
        const first = openTemp(dir);
        const alice = first.users.create("alice", "hash");
        const secret = "secret";
        const one = first.auth.createSessionToken(alice, secret);
        const two = first.auth.createSessionToken(alice, secret);
        expect(first.auth.revokeAllSessions("session-reset")).toBe(2);
        expect(first.auth.verifyToken(one.token, secret).reason).toBe("invalid");
        first.db.close();
        databases.splice(databases.indexOf(first.db), 1);

        const reopened = openTemp(dir);
        expect(reopened.auth.verifyToken(one.token, secret).reason).toBe("invalid");
        expect(reopened.auth.verifyToken(two.token, secret).reason).toBe("invalid");
        const fresh = reopened.auth.createSessionToken(alice, secret);
        expect(reopened.auth.verifyToken(fresh.token, secret).user?.id).toBe(alice.id);
    });

    it("prunes expired and old revoked sessions and bounds sessions per user", () => {
        const { db, users, sessions, auth } = openTemp();
        const alice = users.create("alice", "hash");
        const now = new Date("2026-06-01T00:00:00.000Z");
        const old = "2026-05-01T00:00:00.000Z";
        sessions.insert({
            id: "expired-session",
            userId: alice.id,
            authVersion: alice.auth_version,
            createdAt: old,
            lastSeenAt: old,
            expiresAt: old,
        });
        sessions.insert({
            id: "old-revoked",
            userId: alice.id,
            authVersion: alice.auth_version,
            createdAt: old,
            lastSeenAt: old,
            expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        });
        sessions.revoke("old-revoked", new Date(now.getTime() - REVOKED_SESSION_RETENTION_MS - 1000).toISOString(), "test");
        expect(auth.pruneSessions(now)).toBeGreaterThanOrEqual(2);
        expect(sessions.findById("expired-session")).toBeUndefined();
        expect(sessions.findById("old-revoked")).toBeUndefined();

        for (let i = 0; i < MAX_SESSIONS_PER_USER + 15; i++) {
            auth.createSessionToken(alice, "secret");
        }
        const count = db.get<{ count: number }>("SELECT COUNT(*) AS count FROM auth_session WHERE user_id = ?", [alice.id]);
        expect(Number(count?.count)).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);
    });
});
