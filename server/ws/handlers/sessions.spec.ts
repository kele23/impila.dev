import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../../db/database";
import { AuthSessionRepository, UserRepository, WebAuthnCredentialRepository } from "../../db/repositories";
import { AuthService } from "../../services/auth";
import { StepUpService } from "../../services/step-up";
import { Runtime } from "../../runtime";
import type { ClientSession } from "../session";
import type { RpcContext, RpcHandler } from "../context";
import { sessionHandlers } from "./sessions";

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
    sendEvent(event: string, ..._args: unknown[]): void;
    close(code?: number, reason?: string): void;
    markDisconnected(): void;
    sendAck(id: number, args: unknown[]): void;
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
            socket.events.push("close:" + String(reason ?? ""));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-session-handlers-"));
    dirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const users = new UserRepository(db);
    const authSessions = new AuthSessionRepository(db);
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
        authSessionRepo: authSessions,
    });
    const secret = "jwt-secret";
    function context(socket: FakeSocket, stepUpGrant?: string): RpcContext {
        socket.runtime = runtime;
        return { runtime, session: socket as unknown as ClientSession, stepUpGrant };
    }
    return { db, users, authSessions, auth, stepUp, sessions, runtime, secret, context, makeSocket };
}

async function call(handler: RpcHandler, ctx: RpcContext, args: unknown[] = []) {
    const replies: unknown[] = [];
    await handler(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

describe("session WS handlers", () => {
    it("logs out: revokes the current session, clears step-up grants and closes the socket after the ack", async () => {
        const s = setup();
        const admin = s.users.create("admin", "hash", "admin");
        const issued = s.auth.createSessionToken(admin, s.secret);
        const socket = s.makeSocket("sock-1", admin.id, issued.sessionId);
        s.sessions.set(socket.id, socket);
        const grant = s.stepUp.issueGrant({ userId: admin.id, sessionId: socket.id, method: "password" });
        const ctx = s.context(socket);
        const order: string[] = [];
        await sessionHandlers.logout(ctx, [], (...args: unknown[]) => {
            order.push("reply");
            expect(args[0]).toEqual({ ok: true });
        });
        order.push(...socket.events);
        expect(order[0]).toBe("reply");
        expect(order).toContain("close:session-revoked");
        expect(order).not.toContain("event:refresh");
        expect(s.authSessions.findById(issued.sessionId)?.revoked_reason).toBe("logout");
        expect(s.sessions.has(socket.id)).toBe(false);
        expect(() => s.stepUp.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: socket.id, event: "x" })).toThrow();
        expect(s.auth.verifyToken(issued.token, s.secret).reason).toBe("invalid");
    });

    it("lists only active sessions for the caller and marks the current session", async () => {
        const s = setup();
        const admin = s.users.create("admin", "hash", "admin");
        const alice = s.users.create("alice", "hash", "user");
        const bob = s.users.create("bob", "hash", "user");
        const aliceSession = s.auth.createSessionToken(alice, s.secret);
        const aliceRevoked = s.auth.createSessionToken(alice, s.secret);
        const bobSession = s.auth.createSessionToken(bob, s.secret);
        s.auth.revokeSession(aliceRevoked.sessionId, "self-revoke");
        const aliceSocket = s.makeSocket("sock-alice", alice.id, aliceSession.sessionId);
        const aliceCtx = s.context(aliceSocket);

        const own = (await call(sessionHandlers.listSessions, aliceCtx, []))[0] as {
            ok: boolean;
            sessions: Array<Record<string, unknown>>;
        };
        expect(own.ok).toBe(true);
        expect(own.sessions.map((session) => session.id)).toEqual([aliceSession.sessionId]);
        expect(own.sessions[0]).toMatchObject({ userId: alice.id, username: "alice", current: true, active: true });
        expect(own.sessions[0]).not.toHaveProperty("token");
        expect(own.sessions[0]).not.toHaveProperty("tokenHash");
        expect(own.sessions[0]).not.toHaveProperty("authVersion");

        const revoked = (await call(sessionHandlers.listSessions, aliceCtx, [{ includeRevoked: true }]))[0] as {
            sessions: Array<Record<string, unknown>>;
        };
        expect(revoked.sessions.map((session) => session.id).sort()).toEqual([aliceSession.sessionId, aliceRevoked.sessionId].sort());
        expect(revoked.sessions.find((session) => session.id === aliceRevoked.sessionId)).toMatchObject({
            active: false,
            revokedAt: expect.any(String),
        });

        expect(await call(sessionHandlers.listSessions, aliceCtx, [{ all: true }])).toEqual([
            { ok: false, msg: "Administrator access required", msgi18n: true },
        ]);

        const adminSession = s.auth.createSessionToken(admin, s.secret);
        const adminCtx = s.context(s.makeSocket("sock-admin", admin.id, adminSession.sessionId));
        const all = (await call(sessionHandlers.listSessions, adminCtx, [{ all: true }]))[0] as {
            sessions: Array<Record<string, unknown>>;
        };
        expect(all.sessions.map((session) => session.id).sort()).toEqual(
            [aliceSession.sessionId, adminSession.sessionId, bobSession.sessionId].sort(),
        );
        expect(all.sessions.find((session) => session.id === adminSession.sessionId)?.current).toBe(true);
        const forUser = (await call(sessionHandlers.listSessions, adminCtx, [{ userId: bob.id }]))[0] as {
            sessions: Array<Record<string, unknown>>;
        };
        expect(forUser.sessions.map((session) => session.id)).toEqual([bobSession.sessionId]);
        expect(await call(sessionHandlers.listSessions, aliceCtx, [{ includeRevoked: "yes" }])).toEqual([
            { ok: false, msg: "includeRevoked must be a boolean", msgi18n: true },
        ]);
    });

    it("self-revokes a session without step-up, disconnects its socket and invalidates its step-up grant", async () => {
        const s = setup();
        const alice = s.users.create("alice", "hash", "user");
        const current = s.auth.createSessionToken(alice, s.secret);
        const other = s.auth.createSessionToken(alice, s.secret);
        const currentSocket = s.makeSocket("sock-current", alice.id, current.sessionId);
        const otherSocket = s.makeSocket("sock-other", alice.id, other.sessionId);
        s.sessions.set(currentSocket.id, currentSocket);
        s.sessions.set(otherSocket.id, otherSocket);
        const otherGrant = s.stepUp.issueGrant({ userId: alice.id, sessionId: otherSocket.id, method: "password" });

        const replies = await call(sessionHandlers.revokeSession, s.context(currentSocket), [other.sessionId]);
        expect(replies).toEqual([{ ok: true, revoked: true }]);
        expect(s.authSessions.findById(other.sessionId)?.revoked_reason).toBe("self-revoke");
        expect(otherSocket.closed?.reason).toBe("session-revoked");
        expect(s.sessions.has(otherSocket.id)).toBe(false);
        expect(currentSocket.closed).toBeUndefined();
        expect(s.auth.isSessionActive(current.sessionId, alice.id)).toBe(true);
        expect(() =>
            s.stepUp.requireGrant({ token: otherGrant.stepUpToken, userId: alice.id, sessionId: otherSocket.id, event: "x" }),
        ).toThrow();

        expect(await call(sessionHandlers.revokeSession, s.context(currentSocket), [other.sessionId])).toEqual([
            { ok: true, revoked: false },
        ]);
        expect(await call(sessionHandlers.revokeSession, s.context(currentSocket), ["missing"])).toEqual([
            { ok: false, msg: "Session not found", msgi18n: true },
        ]);
        expect(await call(sessionHandlers.revokeSession, s.context(currentSocket), [42])).toEqual([
            { ok: false, msg: "Invalid session id", msgi18n: true },
        ]);
    });

    it("requires admin and step-up to revoke another user's session", async () => {
        const s = setup();
        const admin = s.users.create("admin", "hash", "admin");
        const alice = s.users.create("alice", "hash", "user");
        const adminSession = s.auth.createSessionToken(admin, s.secret);
        const aliceSession = s.auth.createSessionToken(alice, s.secret);
        const adminSocket = s.makeSocket("sock-admin", admin.id, adminSession.sessionId);
        const aliceSocket = s.makeSocket("sock-alice", alice.id, aliceSession.sessionId);
        s.sessions.set(adminSocket.id, adminSocket);
        s.sessions.set(aliceSocket.id, aliceSocket);
        const aliceGrant = s.stepUp.issueGrant({ userId: alice.id, sessionId: aliceSocket.id, method: "password" });
        const aliceCtx = s.context(aliceSocket);
        const adminCtx = s.context(adminSocket);

        expect(await call(sessionHandlers.revokeSession, aliceCtx, [adminSession.sessionId])).toEqual([
            { ok: false, msg: "Administrator access required", msgi18n: true },
        ]);
        const challenge = await call(sessionHandlers.revokeSession, adminCtx, [aliceSession.sessionId]);
        expect(challenge).toEqual([
            {
                ok: false,
                code: "STEP_UP_REQUIRED",
                stepUpRequired: true,
                stepUpMethods: ["password"],
                msg: "stepUp.required",
                msgi18n: true,
            },
        ]);
        expect(s.authSessions.findById(aliceSession.sessionId)?.revoked_at).toBeNull();

        const grant = s.stepUp.issueGrant({ userId: admin.id, sessionId: adminSocket.id, method: "password" });
        // A grant issued for a different socket must not authorize the revoke.
        const otherAdminSocket = s.makeSocket("sock-admin-2", admin.id, adminSession.sessionId);
        const wrongGrant = s.stepUp.issueGrant({ userId: admin.id, sessionId: otherAdminSocket.id, method: "password" });
        expect(
            await call(sessionHandlers.revokeSession, { ...adminCtx, stepUpGrant: wrongGrant.stepUpToken }, [aliceSession.sessionId]),
        ).toEqual([
            {
                ok: false,
                code: "STEP_UP_REQUIRED",
                stepUpRequired: true,
                stepUpMethods: ["password"],
                msg: "stepUp.required",
                msgi18n: true,
            },
        ]);

        const ok = await call(sessionHandlers.revokeSession, { ...adminCtx, stepUpGrant: grant.stepUpToken }, [aliceSession.sessionId]);
        expect(ok).toEqual([{ ok: true, revoked: true }]);
        expect(s.authSessions.findById(aliceSession.sessionId)?.revoked_reason).toBe(`admin-revoke:${admin.id}`);
        expect(aliceSocket.closed?.reason).toBe("session-revoked");
        expect(() =>
            s.stepUp.requireGrant({ token: aliceGrant.stepUpToken, userId: alice.id, sessionId: aliceSocket.id, event: "x" }),
        ).toThrow();
        // The current admin session and its socket are unaffected.
        expect(s.auth.isSessionActive(adminSession.sessionId, admin.id)).toBe(true);
        expect(adminSocket.closed).toBeUndefined();
    });
});
