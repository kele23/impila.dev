import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { UserRepository, WebAuthnCredentialRepository } from "../db/repositories";
import { log } from "../log";
import { generatePasswordHash } from "../password-hash";
import { STEP_UP_GRANT_TTL_MS, STEP_UP_REQUIRED_CODE, STEP_UP_REQUIRED_MESSAGE, StepUpRequiredError, StepUpService } from "./step-up";

const tempDirs: string[] = [];

afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup(maxGrants?: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-stepup-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const credentials = new WebAuthnCredentialRepository(db);
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const service = new StepUpService(users, credentials, () => new Date(nowMs), maxGrants);
    return {
        db,
        users,
        credentials,
        service,
        advance(ms: number) {
            nowMs += ms;
        },
    };
}

function addCredential(credentials: WebAuthnCredentialRepository, userId: number, credentialId: string) {
    return credentials.insert({
        userId,
        credentialId,
        publicKey: "AAAA",
        counter: 0,
        transports: JSON.stringify(["internal"]),
        aaguid: null,
        label: "Laptop",
        createdAt: "2026-01-01T00:00:00.000Z",
    });
}

function expectStepUpRequired(action: () => unknown, methods: string[]) {
    try {
        action();
    } catch (error) {
        expect(error).toBeInstanceOf(StepUpRequiredError);
        const required = error as StepUpRequiredError;
        expect(required.code).toBe(STEP_UP_REQUIRED_CODE);
        expect(required.message).toBe(STEP_UP_REQUIRED_MESSAGE);
        expect(required.methods).toEqual(methods);
        return;
    }
    throw new Error("Expected StepUpRequiredError");
}

describe("StepUpService grants", () => {
    it("issues a reusable session-bound grant and expires it after the TTL", () => {
        const { db, users, credentials, service, advance } = setup();
        const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
        addCredential(credentials, admin.id, "cred-admin");
        users.setPasswordLoginEnabled(admin.id, false);

        const grant = service.issueGrant({ userId: admin.id, sessionId: "session-a", method: "passkey" });
        expect(grant.stepUpToken.length).toBeGreaterThan(30);
        expect(grant.method).toBe("passkey");
        expect(Date.parse(grant.expiresAt)).toBe(Date.parse("2026-01-01T00:00:00.000Z") + STEP_UP_GRANT_TTL_MS);

        // Nested/multiple admin actions reuse the same grant without prompting.
        expect(
            service.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "setSettings" }).method,
        ).toBe("passkey");
        expect(
            service.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "createUser" }).method,
        ).toBe("passkey");

        advance(STEP_UP_GRANT_TTL_MS + 1);
        expectStepUpRequired(
            () => service.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "setSettings" }),
            ["passkey"],
        );
        db.close();
    });

    it("rejects grants from another session, another user, malformed tokens and unchanged users", () => {
        const { db, users, credentials, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "admin");
        const bob = users.create("bob", generatePasswordHash("testpass1"), "admin");
        addCredential(credentials, alice.id, "cred-alice");
        addCredential(credentials, bob.id, "cred-bob");
        const grant = service.issueGrant({ userId: alice.id, sessionId: "session-a", method: "passkey" });

        for (const token of [undefined, null, 5, "", "short", "x".repeat(600), "not-a-token-with-enough-length"]) {
            expectStepUpRequired(
                () => service.requireGrant({ token, userId: alice.id, sessionId: "session-a", event: "setSettings" }),
                ["passkey"],
            );
        }
        expectStepUpRequired(
            () => service.requireGrant({ token: grant.stepUpToken, userId: alice.id, sessionId: "session-b", event: "setSettings" }),
            ["passkey"],
        );
        expectStepUpRequired(
            () => service.requireGrant({ token: grant.stepUpToken, userId: bob.id, sessionId: "session-a", event: "setSettings" }),
            ["passkey"],
        );

        users.bumpAuthVersion(alice.id);
        expectStepUpRequired(
            () => service.requireGrant({ token: grant.stepUpToken, userId: alice.id, sessionId: "session-a", event: "setSettings" }),
            ["passkey"],
        );

        users.setActive(alice.id, false);
        expectStepUpRequired(
            () => service.requireGrant({ token: grant.stepUpToken, userId: alice.id, sessionId: "session-a", event: "setSettings" }),
            [],
        );
        db.close();
    });

    it("consumes one-time grants for passkey management and revokes by session, user or all", () => {
        const { db, users, credentials, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "admin");
        addCredential(credentials, alice.id, "cred-alice");
        const oneTime = service.issueGrant({ userId: alice.id, sessionId: "session-a", method: "passkey" });
        expect(
            service.consumeGrant({ token: oneTime.stepUpToken, userId: alice.id, sessionId: "session-a", event: "passkey" }),
        ).not.toBeNull();
        expect(service.consumeGrant({ token: oneTime.stepUpToken, userId: alice.id, sessionId: "session-a", event: "passkey" })).toBeNull();

        const first = service.issueGrant({ userId: alice.id, sessionId: "session-a", method: "passkey" });
        const second = service.issueGrant({ userId: alice.id, sessionId: "session-b", method: "passkey" });
        service.revokeSession("session-a");
        expectStepUpRequired(
            () => service.requireGrant({ token: first.stepUpToken, userId: alice.id, sessionId: "session-a", event: "setSettings" }),
            ["passkey"],
        );
        expect(
            service.requireGrant({ token: second.stepUpToken, userId: alice.id, sessionId: "session-b", event: "setSettings" }),
        ).toBeTruthy();

        service.revokeUser(alice.id);
        expectStepUpRequired(
            () => service.requireGrant({ token: second.stepUpToken, userId: alice.id, sessionId: "session-b", event: "setSettings" }),
            ["passkey"],
        );

        const third = service.issueGrant({ userId: alice.id, sessionId: "session-b", method: "passkey" });
        service.revokeAll();
        expect(service.size).toBe(0);
        expectStepUpRequired(
            () => service.requireGrant({ token: third.stepUpToken, userId: alice.id, sessionId: "session-b", event: "setSettings" }),
            ["passkey"],
        );
        db.close();
    });

    it("bounds stored grants and evicts the oldest entries", () => {
        const { db, users, credentials, service } = setup(2);
        const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
        addCredential(credentials, admin.id, "cred-admin");
        const first = service.issueGrant({ userId: admin.id, sessionId: "s1", method: "passkey" });
        const second = service.issueGrant({ userId: admin.id, sessionId: "s2", method: "passkey" });
        const third = service.issueGrant({ userId: admin.id, sessionId: "s3", method: "passkey" });
        expect(service.size).toBe(2);
        expectStepUpRequired(
            () => service.requireGrant({ token: first.stepUpToken, userId: admin.id, sessionId: "s1", event: "setSettings" }),
            ["passkey"],
        );
        expect(service.requireGrant({ token: second.stepUpToken, userId: admin.id, sessionId: "s2", event: "setSettings" })).toBeTruthy();
        expect(service.requireGrant({ token: third.stepUpToken, userId: admin.id, sessionId: "s3", event: "setSettings" })).toBeTruthy();
        db.close();
    });
});

describe("StepUpService methods and password fallback", () => {
    it("prefers passkeys and rejects password fallback once a passkey exists", () => {
        const { db, users, credentials, service } = setup();
        const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
        expect(service.methodsForUser(admin.id)).toEqual(["password"]);
        const passwordGrant = service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "testpass1" });
        expect(passwordGrant.method).toBe("password");
        expect(
            service.requireGrant({ token: passwordGrant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "setSettings" })
                .method,
        ).toBe("password");

        // Enrolling a passkey switches the account to passkey-only step-up.
        addCredential(credentials, admin.id, "cred-admin");
        users.setPasswordLoginEnabled(admin.id, false);
        expect(service.methodsForUser(admin.id)).toEqual(["passkey"]);
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "testpass1" })).toThrow(
            "Use a passkey to confirm your identity.",
        );
        // Existing grants from the password method remain bound to its auth_version.
        expect(
            service.requireGrant({ token: passwordGrant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "setSettings" })
                .method,
        ).toBe("password");
        db.close();
    });

    it("rejects wrong passwords, malformed passwords and inactive accounts", () => {
        const { db, users, service } = setup();
        const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "wrong" })).toThrow(
            "Incorrect current password",
        );
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: 5 })).toThrow(
            "Incorrect current password",
        );
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "" })).toThrow(
            "Incorrect current password",
        );
        users.setActive(admin.id, false);
        expect(service.methodsForUser(admin.id)).toEqual([]);
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "testpass1" })).toThrow(
            "Use a passkey to confirm your identity.",
        );
        db.close();
    });

    it("audits issuance, use and failures without logging grant secrets or passwords", () => {
        const { db, users, service } = setup();
        const info = vi.spyOn(log, "info");
        const warn = vi.spyOn(log, "warn");
        const admin = users.create("admin", generatePasswordHash("testpass1"), "admin");
        const grant = service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "testpass1" });
        service.requireGrant({ token: grant.stepUpToken, userId: admin.id, sessionId: "session-a", event: "setSettings" });
        expect(() => service.completePasswordStepUp({ userId: admin.id, sessionId: "session-a", password: "secret-password" })).toThrow();
        expectStepUpRequired(
            () =>
                service.requireGrant({ token: "invalid-token-value-123", userId: admin.id, sessionId: "session-a", event: "setSettings" }),
            ["password"],
        );

        const logged = [...info.mock.calls, ...warn.mock.calls].map((call) => call.join(" ")).join("\n");
        expect(logged).toContain("Step-up grant issued");
        expect(logged).toContain("Step-up grant used for setSettings");
        expect(logged).toContain("Password step-up failed");
        expect(logged).toContain("Step-up required for setSettings");
        expect(logged).not.toContain(grant.stepUpToken);
        expect(logged).not.toContain("testpass1");
        expect(logged).not.toContain("secret-password");
        db.close();
    });
});
