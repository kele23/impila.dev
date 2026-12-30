import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../../db/database";
import { AuthSessionRepository, SettingRepository, UserRepository, WebAuthnCredentialRepository } from "../../db/repositories";
import { AuthService } from "../../services/auth";
import { StepUpService } from "../../services/step-up";
import { Runtime } from "../../runtime";
import { generatePasswordHash } from "../../password-hash";
import type { ClientSession } from "../session";
import type { RpcContext, RpcHandler } from "../context";
import { mainHandlers } from "./auth-settings";

const dirs: string[] = [];
const databases: Database[] = [];

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

interface FakeSocket {
    id: string;
    userID?: number;
    authSessionId?: string;
    runtime: unknown;
    events: string[];
    closed?: { code?: number; reason?: string };
    connected: boolean;
    sendEvent(event: string): void;
    close(code?: number, reason?: string): void;
    markDisconnected(): void;
    sendAck(): void;
}

function makeSocket(id: string, userID: number, authSessionId: string): FakeSocket {
    const socket: FakeSocket = {
        id,
        userID,
        authSessionId,
        runtime: undefined,
        events: [],
        connected: true,
        sendEvent(event: string) {
            socket.events.push("event:" + event);
        },
        close(code?: number, reason?: string) {
            socket.closed = { code, reason };
            socket.connected = false;
        },
        markDisconnected() {
            socket.connected = false;
        },
        sendAck() {},
    };
    return socket;
}

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-auth-settings-"));
    dirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const users = new UserRepository(db);
    const authSessions = new AuthSessionRepository(db);
    const settings = new SettingRepository(db);
    const auth = new AuthService(users, authSessions);
    const stepUp = new StepUpService(users, new WebAuthnCredentialRepository(db));
    const sessions = new Map<string, FakeSocket>();
    const authz = {
        requireUser(userId?: number) {
            const user = typeof userId === "number" ? users.findByIdActive(userId) : undefined;
            if (!user) {
                throw new Error("You are not logged in.");
            }
            return user;
        },
        requireAdmin(userId?: number) {
            const user = authz.requireUser(userId);
            if (user.role !== "admin") {
                throw new Error("Administrator access required");
            }
            return user;
        },
    };
    const runtime = Object.create(Runtime.prototype) as Runtime;
    Object.assign(runtime, {
        auth,
        authz,
        stepUp,
        sessions,
        settings: { get: async () => false },
        terminalService: { leaveAllSink: vi.fn() },
        userRepo: users,
        users: { getSessionUser: (id: number) => ({ id, username: "alice", role: "user" }) },
        authSessionRepo: authSessions,
        settingRepo: settings,
        jwtSecret: "old-secret",
    });
    function context(socket: FakeSocket, stepUpGrant?: string): RpcContext {
        socket.runtime = runtime;
        return { runtime, session: socket as unknown as ClientSession, stepUpGrant };
    }
    return { db, users, authSessions, settings, auth, stepUp, sessions, runtime, context, makeSocket };
}

async function call(handler: RpcHandler, ctx: RpcContext, args: unknown[] = []) {
    const replies: unknown[] = [];
    await handler(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

describe("auth settings session flows", () => {
    it("resetAllSessions revokes every session, keeps the caller signed in with a fresh session and disconnects others", async () => {
        const s = setup();
        const admin = s.users.create("admin", "hash", "admin");
        const alice = s.users.create("alice", "hash", "user");
        const adminSession = s.auth.createSessionToken(admin, s.runtime.jwtSecret);
        const aliceSession = s.auth.createSessionToken(alice, s.runtime.jwtSecret);
        const adminSocket = s.makeSocket("sock-admin", admin.id, adminSession.sessionId);
        const aliceSocket = s.makeSocket("sock-alice", alice.id, aliceSession.sessionId);
        s.sessions.set(adminSocket.id, adminSocket);
        s.sessions.set(aliceSocket.id, aliceSocket);
        const grant = s.stepUp.issueGrant({ userId: admin.id, sessionId: adminSocket.id, method: "password" });

        const replies = await call(mainHandlers.resetAllSessions, s.context(adminSocket), []);
        expect(replies).toHaveLength(1);
        const reply = replies[0] as { ok: boolean; users: number; token: string };
        expect(reply.ok).toBe(true);
        expect(reply.users).toBe(2);
        expect(typeof reply.token).toBe("string");
        expect(reply.token).not.toBe(adminSession.token);
        expect(s.runtime.jwtSecret).not.toBe("old-secret");
        expect(s.authSessions.findById(adminSession.sessionId)?.revoked_reason).toBe("session-reset");
        expect(s.authSessions.findById(aliceSession.sessionId)?.revoked_reason).toBe("session-reset");
        expect(s.auth.verifyToken(adminSession.token, s.runtime.jwtSecret).reason).toBe("invalid");
        expect(s.auth.verifyToken(aliceSession.token, s.runtime.jwtSecret).reason).toBe("invalid");
        expect(s.auth.verifyToken(reply.token, s.runtime.jwtSecret).user?.id).toBe(admin.id);
        expect(s.auth.isSessionActive(adminSocket.authSessionId, admin.id)).toBe(true);
        expect(aliceSocket.closed?.reason).toBe("refresh");
        expect(s.sessions.has(aliceSocket.id)).toBe(false);
        expect(s.sessions.has(adminSocket.id)).toBe(true);
        expect(() =>
            s.stepUp.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: adminSocket.id, event: "x" }),
        ).toThrow();
    });

    it("changePassword revokes old sessions, replaces the current session token and disconnects other sockets", async () => {
        const s = setup();
        const alice = s.users.create("alice", generatePasswordHash("testpass1"), "user");
        const oldSession = s.auth.createSessionToken(alice, s.runtime.jwtSecret);
        const otherSession = s.auth.createSessionToken(alice, s.runtime.jwtSecret);
        const aliceSocket = s.makeSocket("sock-alice", alice.id, oldSession.sessionId);
        const otherSocket = s.makeSocket("sock-other", alice.id, otherSession.sessionId);
        s.sessions.set(aliceSocket.id, aliceSocket);
        s.sessions.set(otherSocket.id, otherSocket);
        const grant = s.stepUp.issueGrant({ userId: alice.id, sessionId: aliceSocket.id, method: "password" });

        const replies = await call(mainHandlers.changePassword, s.context(aliceSocket), [
            { currentPassword: "testpass1", newPassword: "newpass1" },
        ]);
        expect(replies).toHaveLength(1);
        const reply = replies[0] as { ok: boolean; token: string };
        expect(reply.ok).toBe(true);
        expect(reply.token).not.toBe(oldSession.token);
        expect(s.authSessions.findById(oldSession.sessionId)?.revoked_reason).toBe("password-change");
        expect(s.authSessions.findById(otherSession.sessionId)?.revoked_reason).toBe("password-change");
        expect(s.auth.verifyToken(reply.token, s.runtime.jwtSecret).user?.id).toBe(alice.id);
        expect(aliceSocket.authSessionId).not.toBe(oldSession.sessionId);
        expect(s.auth.isSessionActive(aliceSocket.authSessionId, alice.id)).toBe(true);
        expect(otherSocket.closed?.reason).toBe("refresh");
        expect(s.sessions.has(otherSocket.id)).toBe(false);
        expect(() =>
            s.stepUp.requireGrant({ token: grant.stepUpToken, userId: alice.id, sessionId: aliceSocket.id, event: "x" }),
        ).toThrow();
    });
});
