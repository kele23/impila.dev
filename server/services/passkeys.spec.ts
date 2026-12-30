import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { RecoveryCodeRepository, UserRepository, WebAuthnCredentialRepository } from "../db/repositories";
import { generatePasswordHash } from "../password-hash";
import {
    hashRecoveryCode,
    INVALID_RECOVERY_CODE_MESSAGE,
    PASSKEY_CHALLENGE_TTL_MS,
    PasskeyService,
    resolvePasskeyConfig,
} from "./passkeys";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-passkey-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const credentials = new WebAuthnCredentialRepository(db);
    const recoveryCodes = new RecoveryCodeRepository(db);
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const service = new PasskeyService(users, credentials, recoveryCodes, () => new Date(nowMs));
    return {
        db,
        users,
        credentials,
        recoveryCodes,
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

describe("resolvePasskeyConfig", () => {
    it("derives same-origin defaults and honours environment overrides", () => {
        expect(resolvePasskeyConfig("http://localhost:5101", {})).toEqual({
            origin: "http://localhost:5101",
            rpID: "localhost",
            rpName: "impila",
        });

        const env = {
            IMPILA_WEBAUTHN_ORIGINS: "https://impila.example.com, https://admin.example.com",
            IMPILA_WEBAUTHN_RP_ID: "example.com",
            IMPILA_WEBAUTHN_RP_NAME: "Impila EU",
        } as NodeJS.ProcessEnv;
        expect(resolvePasskeyConfig("https://impila.example.com", env)).toEqual({
            origin: "https://impila.example.com",
            rpID: "example.com",
            rpName: "Impila EU",
        });
        expect(() => resolvePasskeyConfig("https://evil.example", env)).toThrow("This origin is not allowed");
        expect(resolvePasskeyConfig(undefined, env).origin).toBe("https://impila.example.com");
        expect(() => resolvePasskeyConfig(undefined, {})).toThrow("Unable to determine the origin");
        expect(() =>
            resolvePasskeyConfig("https://impila.example.com", {
                IMPILA_WEBAUTHN_RP_ID: "other.com",
            } as NodeJS.ProcessEnv),
        ).toThrow("RP ID is not valid");
        expect(() => resolvePasskeyConfig("ftp://example.com", {})).toThrow("Invalid request origin");
        expect(() => resolvePasskeyConfig("http://localhost:5101", { IMPILA_WEBAUTHN_ORIGINS: "not a url" } as NodeJS.ProcessEnv)).toThrow(
            "invalid origin",
        );
    });
});

describe("PasskeyService recovery codes", () => {
    it("accepts a recovery code once, normalizes input and bumps auth_version", () => {
        const { db, users, recoveryCodes, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        recoveryCodes.insertMany(alice.id, [hashRecoveryCode("ABCD-EFGH-JKLM")], "2026-01-01T00:00:00.000Z");

        const updated = service.loginWithRecoveryCode("alice", "abcd efgh jklm");
        expect(updated.id).toBe(alice.id);
        expect(updated.auth_version).toBe(1);
        expect(recoveryCodes.countUnused(alice.id)).toBe(0);
        expect(() => service.loginWithRecoveryCode("alice", "ABCD-EFGH-JKLM")).toThrow(INVALID_RECOVERY_CODE_MESSAGE);

        const bob = users.create("bob", generatePasswordHash("testpass1"), "user");
        recoveryCodes.insertMany(bob.id, [hashRecoveryCode("WXYZ-2345-6789")], "2026-01-01T00:00:00.000Z");
        expect(() => service.loginWithRecoveryCode("bob", "AAAA-AAAA-AAAA")).toThrow(INVALID_RECOVERY_CODE_MESSAGE);
        expect(users.findById(bob.id)?.auth_version).toBe(0);
        expect(() => service.loginWithRecoveryCode("nobody", "WXYZ-2345-6789")).toThrow(INVALID_RECOVERY_CODE_MESSAGE);

        users.setActive(bob.id, false);
        expect(() => service.loginWithRecoveryCode("bob", "WXYZ-2345-6789")).toThrow(INVALID_RECOVERY_CODE_MESSAGE);
        db.close();
    });
});

describe("PasskeyService passkey management", () => {
    it("lists passkeys, rejects password re-auth for passkey accounts and clears recovery codes when the last passkey goes", () => {
        const { db, users, credentials, recoveryCodes, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        addCredential(credentials, alice.id, "cred-1");
        recoveryCodes.insertMany(alice.id, [hashRecoveryCode("ABCD-EFGH-JKLM")], "2026-01-01T00:00:00.000Z");

        const status = service.getStatus(alice.id);
        expect(status.passkeys).toHaveLength(1);
        expect(status.passkeys[0]).toMatchObject({ label: "Laptop", lastUsedAt: null });
        expect(status.passwordLoginEnabled).toBe(true);
        expect(status.recoveryCodesRemaining).toBe(1);
        const credentialId = status.passkeys[0].id;

        expect(() => service.removePasskey(alice.id, credentialId, {})).toThrow("Re-authenticate with an existing passkey");
        expect(() => service.removePasskey(alice.id, credentialId, { currentPassword: "wrong" })).toThrow(
            "Re-authenticate with an existing passkey",
        );
        // Even the correct password cannot manage passkeys once a passkey is enrolled.
        expect(() => service.removePasskey(alice.id, credentialId, { currentPassword: "testpass1" })).toThrow(
            "Re-authenticate with an existing passkey",
        );
        const before = users.findById(alice.id)?.auth_version ?? 0;
        const removed = service.removePasskey(alice.id, credentialId, { recoveryBypass: true });
        expect(removed.remaining).toBe(0);
        expect(removed.user.password_login_enabled).toBe(1);
        expect(removed.user.auth_version).toBe(before + 1);
        expect(credentials.countByUser(alice.id)).toBe(0);
        expect(recoveryCodes.countUnused(alice.id)).toBe(0);
        db.close();
    });

    it("requires step-up/password for passwordless accounts and restores password login after the last passkey", () => {
        const { db, users, credentials, recoveryCodes, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        users.setPasswordLoginEnabled(alice.id, false);
        const first = addCredential(credentials, alice.id, "cred-1");
        const second = addCredential(credentials, alice.id, "cred-2");
        recoveryCodes.insertMany(
            alice.id,
            [hashRecoveryCode("ABCD-EFGH-JKLM"), hashRecoveryCode("WXYZ-2345-6789")],
            "2026-01-01T00:00:00.000Z",
        );

        expect(() => service.removePasskey(alice.id, first.id, {})).toThrow("Re-authenticate with an existing passkey");
        expect(() => service.removePasskey(alice.id, first.id, { stepUpToken: "not-a-real-token-123" })).toThrow(
            "Re-authentication expired",
        );

        const removedFirst = service.removePasskey(alice.id, first.id, { recoveryBypass: true });
        expect(removedFirst.remaining).toBe(1);
        expect(removedFirst.user.password_login_enabled).toBe(0);
        expect(recoveryCodes.countUnused(alice.id)).toBe(2);

        expect(() => service.removePasskey(alice.id, second.id, { currentPassword: "testpass1" })).toThrow(
            "Re-authenticate with an existing passkey",
        );
        const removedLast = service.removePasskey(alice.id, second.id, { recoveryBypass: true });
        expect(removedLast.remaining).toBe(0);
        expect(removedLast.user.password_login_enabled).toBe(1);
        expect(recoveryCodes.countUnused(alice.id)).toBe(0);

        const bob = users.create("bob", null, "user");
        const bobCredential = addCredential(credentials, bob.id, "cred-bob");
        expect(() => service.removePasskey(alice.id, bobCredential.id, { recoveryBypass: true })).toThrow("Passkey not found.");
        expect(() => service.removePasskey(alice.id, "x" as unknown as number, { recoveryBypass: true })).toThrow("Invalid passkey id");
        db.close();
    });
});

describe("PasskeyService ceremony starts", () => {
    it("enforces registration re-auth and expires unused challenges", async () => {
        const { db, users, credentials, service, advance } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        const origin = "http://localhost:5101";

        await expect(service.startRegistration(alice.id, {}, origin)).rejects.toThrow("Current password is required");
        await expect(service.startRegistration(alice.id, { currentPassword: "wrong" }, origin)).rejects.toThrow(
            "Incorrect current password",
        );

        const start = await service.startRegistration(alice.id, { currentPassword: "testpass1", label: "  Laptop  " }, origin);
        expect(start.options.rp.id).toBe("localhost");
        expect(start.options.user.name).toBe("alice");
        expect(start.options.excludeCredentials ?? []).toHaveLength(0);
        expect(start.options.authenticatorSelection?.userVerification).toBe("required");

        advance(PASSKEY_CHALLENGE_TTL_MS + 1);
        await expect(service.finishRegistration(start.flowId, {}, origin)).rejects.toThrow("expired");

        users.setPasswordLoginEnabled(alice.id, false);
        addCredential(credentials, alice.id, "cred-1");
        await expect(service.startRegistration(alice.id, {}, origin)).rejects.toThrow("Re-authenticate with an existing passkey");
        await expect(service.startRegistration(alice.id, { stepUpToken: "invalid-token-123" }, origin)).rejects.toThrow(
            "Re-authentication expired",
        );
        const bypass = await service.startRegistration(alice.id, { recoveryBypass: true, label: "Recovery" }, origin);
        expect((bypass.options.excludeCredentials ?? []).map((item) => item.id)).toEqual(["cred-1"]);
        db.close();
    });

    it("builds authentication and step-up options for registered passkeys", async () => {
        const { db, users, credentials, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        const bob = users.create("bob", generatePasswordHash("testpass1"), "user");
        addCredential(credentials, alice.id, "cred-alice");
        const origin = "http://localhost:5101";

        const auth = await service.startAuthentication("alice", origin);
        expect(auth.options.rpId).toBe("localhost");
        expect((auth.options.allowCredentials ?? []).map((item) => item.id)).toEqual(["cred-alice"]);
        expect(auth.options.userVerification).toBe("required");

        await expect(service.startAuthentication("bob", origin)).rejects.toThrow("No passkeys are registered for this account.");
        const discoverable = await service.startAuthentication(undefined, origin);
        expect(discoverable.options.allowCredentials ?? []).toHaveLength(0);
        await expect(service.startAuthentication("nobody", origin)).rejects.toThrow("No passkeys are registered for this account.");

        const stepUp = await service.startStepUp(alice.id, origin);
        expect((stepUp.options.allowCredentials ?? []).map((item) => item.id)).toEqual(["cred-alice"]);
        await expect(service.startStepUp(bob.id, origin)).rejects.toThrow("No passkeys are registered for this account.");
        db.close();
    });
});
