import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../../db/database";
import { UserRepository, WebAuthnCredentialRepository } from "../../db/repositories";
import { log } from "../../log";
import { generatePasswordHash } from "../../password-hash";
import { stepUpIpLimiter, stepUpPasswordFailureLimiter } from "../../rate-limiter";
import { StepUpService } from "../../services/step-up";
import type { RpcContext, RpcReply } from "../context";
import { stepUpHandlers } from "./step-up";

const tempDirs: string[] = [];

beforeEach(() => {
    stepUpIpLimiter.reset();
    stepUpPasswordFailureLimiter.reset();
});

afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-stepup-handler-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const credentials = new WebAuthnCredentialRepository(db);
    const service = new StepUpService(users, credentials);
    const passkeys = {
        startStepUp: vi.fn(),
        finishStepUp: vi.fn(),
    };
    const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
    const runtime = {
        authz: {
            requireUser(userId?: number) {
                if (!userId) {
                    throw new Error("You are not logged in.");
                }
                const user = users.findByIdActive(userId);
                if (!user) {
                    throw new Error("You are not logged in.");
                }
                return user;
            },
        },
        stepUp: service,
        passkeys,
        getClientIP: vi.fn(async () => "127.0.0.1"),
    };
    const session: { id: string; userID?: number; origin?: string } = {
        id: "session-1",
        userID: admin.id,
        origin: "http://localhost:5101",
    };
    const ctx = { runtime, session } as unknown as RpcContext;
    return { db, users, credentials, service, passkeys, runtime, session, ctx, admin };
}

async function call(handler: string, ctx: RpcContext, args: unknown[] = []): Promise<Record<string, unknown>> {
    const replies: unknown[] = [];
    const reply: RpcReply = (...replyArgs: unknown[]) => {
        replies.push(replyArgs.length === 1 ? replyArgs[0] : replyArgs);
    };
    await stepUpHandlers[handler](ctx, args, reply);
    return (replies[0] ?? {}) as Record<string, unknown>;
}

describe("password step-up RPC", () => {
    it("issues a session-bound grant for a password-only admin", async () => {
        const { db, ctx, admin, service, session } = setup();
        const res = await call("completePasswordStepUp", ctx, [{ password: "testpass1" }]);
        expect(res).toMatchObject({ ok: true, method: "password" });
        expect(typeof res.stepUpToken).toBe("string");
        expect(
            service.requireGrant({
                token: res.stepUpToken,
                userId: admin.id,
                sessionId: session.id,
                event: "setSettings",
            }).method,
        ).toBe("password");
        db.close();
    });

    it("rejects malformed requests and unauthenticated callers", async () => {
        const { db, ctx, session } = setup();
        expect(await call("completePasswordStepUp", ctx, [])).toMatchObject({
            ok: false,
            msg: "Step-up options must be an object",
            msgi18n: true,
        });
        expect(await call("completePasswordStepUp", ctx, [{}])).toMatchObject({
            ok: false,
            msg: "Current password is required",
        });
        expect(await call("completePasswordStepUp", ctx, [{ password: 5 }])).toMatchObject({
            ok: false,
            msg: "Current password is required",
        });
        session.userID = undefined;
        expect(await call("completePasswordStepUp", ctx, [{ password: "testpass1" }])).toMatchObject({
            ok: false,
            msg: "You are not logged in.",
        });
        db.close();
    });

    it("rate limits password failures per account and IP", async () => {
        const { db, ctx } = setup();
        for (let i = 0; i < 10; i += 1) {
            expect(await call("completePasswordStepUp", ctx, [{ password: "wrong" }])).toMatchObject({
                ok: false,
                msg: "Incorrect current password",
            });
        }
        expect(await call("completePasswordStepUp", ctx, [{ password: "wrong" }])).toEqual({
            ok: false,
            msg: "Too frequently, try again later.",
        });
        // A correct password is also rejected while the failure window is full.
        expect(await call("completePasswordStepUp", ctx, [{ password: "testpass1" }])).toEqual({
            ok: false,
            msg: "Too frequently, try again later.",
        });
        db.close();
    });

    it("limits all step-up attempts per IP", async () => {
        const { db, ctx } = setup();
        for (let i = 0; i < 30; i += 1) {
            expect((await call("completePasswordStepUp", ctx, [{ password: "testpass1" }])).ok).toBe(true);
        }
        expect(await call("completePasswordStepUp", ctx, [{ password: "testpass1" }])).toEqual({
            ok: false,
            msg: "Too frequently, try again later.",
        });
        db.close();
    });

    it("refuses password step-up for passkey accounts and audits without secrets", async () => {
        const { db, ctx, credentials, admin, session } = setup();
        credentials.insert({
            userId: admin.id,
            credentialId: "cred-admin",
            publicKey: "AAAA",
            counter: 0,
            transports: JSON.stringify(["internal"]),
            aaguid: null,
            label: "Laptop",
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        const info = vi.spyOn(log, "info");
        const warn = vi.spyOn(log, "warn");
        const res = await call("completePasswordStepUp", ctx, [{ password: "testpass1" }]);
        expect(res).toMatchObject({ ok: false, msg: "Use a passkey to confirm your identity.", msgi18n: true });
        const logged = [...info.mock.calls, ...warn.mock.calls].map((item) => item.join(" ")).join("\n");
        expect(logged).toContain("Password step-up failed");
        expect(logged).not.toContain("testpass1");
        expect(logged).not.toContain(session.id);
        expect(stepUpPasswordFailureLimiter.size).toBe(0);
        db.close();
    });
});

describe("passkey step-up RPCs", () => {
    it("starts and finishes passkey step-up bound to the browser session", async () => {
        const { db, ctx, passkeys, session, admin, service } = setup();
        passkeys.startStepUp.mockResolvedValue({ flowId: "flow-1", options: { challenge: "c" } });
        const start = await call("startPasskeyStepUp", ctx, []);
        expect(start).toEqual({ ok: true, flowId: "flow-1", options: { challenge: "c" } });
        expect(passkeys.startStepUp).toHaveBeenCalledWith(admin.id, session.origin);

        const grant = service.issueGrant({ userId: admin.id, sessionId: session.id, method: "passkey" });
        passkeys.finishStepUp.mockResolvedValue(grant);
        const finish = await call("finishPasskeyStepUp", ctx, ["flow-1", { id: "cred-admin" }]);
        expect(finish).toMatchObject({ ok: true, stepUpToken: grant.stepUpToken, expiresAt: grant.expiresAt, method: "passkey" });
        expect(passkeys.finishStepUp).toHaveBeenCalledWith("flow-1", { id: "cred-admin" }, session.origin, admin.id, session.id);
        db.close();
    });

    it("rate limits and reports passkey step-up failures without logging the assertion", async () => {
        const { db, ctx, passkeys } = setup();
        const warn = vi.spyOn(log, "warn");
        passkeys.finishStepUp.mockRejectedValue(new Error("Passkey verification failed."));
        const failed = await call("finishPasskeyStepUp", ctx, ["flow-1", { id: "cred-secret-id" }]);
        expect(failed).toMatchObject({ ok: false, msg: "Passkey verification failed." });
        for (let i = 0; i < 29; i += 1) {
            await call("startPasskeyStepUp", ctx, []);
        }
        expect(await call("startPasskeyStepUp", ctx, [])).toEqual({ ok: false, msg: "Too frequently, try again later." });
        const logged = warn.mock.calls.map((item) => item.join(" ")).join("\n");
        expect(logged).not.toContain("cred-secret-id");
        db.close();
    });
});
