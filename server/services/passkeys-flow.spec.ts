import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { verifyRegistration, verifyAuthentication } = vi.hoisted(() => ({
    verifyRegistration: vi.fn(),
    verifyAuthentication: vi.fn(),
}));

vi.mock("@simplewebauthn/server", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@simplewebauthn/server")>();
    return {
        ...actual,
        verifyRegistrationResponse: verifyRegistration,
        verifyAuthenticationResponse: verifyAuthentication,
    };
});

import { Database } from "../db/database";
import { RecoveryCodeRepository, UserRepository, WebAuthnCredentialRepository } from "../db/repositories";
import { generatePasswordHash } from "../password-hash";
import { PasskeyService } from "./passkeys";

const tempDirs: string[] = [];
const ORIGIN = "http://localhost:5101";
const AAGUID = "00000000-0000-0000-0000-000000000000";

beforeEach(() => {
    verifyRegistration.mockReset();
    verifyAuthentication.mockReset();
});

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-passkey-flow-test-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    const users = new UserRepository(db);
    const credentials = new WebAuthnCredentialRepository(db);
    const recoveryCodes = new RecoveryCodeRepository(db);
    const service = new PasskeyService(users, credentials, recoveryCodes);
    return { db, users, credentials, recoveryCodes, service };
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

describe("PasskeyService registration flow", () => {
    it("enrolls the first passkey, disables password login, bumps auth_version and returns recovery codes", async () => {
        const { db, users, credentials, recoveryCodes, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        const start = await service.startRegistration(alice.id, { currentPassword: "testpass1", label: "  Laptop  " }, ORIGIN);
        verifyRegistration.mockResolvedValue({
            verified: true,
            registrationInfo: {
                credential: {
                    id: "cred-1",
                    publicKey: new Uint8Array([1, 2, 3]),
                    counter: 0,
                    transports: ["internal"],
                },
                aaguid: AAGUID,
            },
        });

        const before = users.findById(alice.id)?.auth_version ?? 0;
        const result = await service.finishRegistration(start.flowId, { id: "cred-1" }, ORIGIN);

        expect(verifyRegistration).toHaveBeenCalledWith(
            expect.objectContaining({
                expectedChallenge: start.options.challenge,
                expectedOrigin: ORIGIN,
                expectedRPID: "localhost",
                requireUserVerification: true,
            }),
        );
        expect(result.firstPasskey).toBe(true);
        expect(result.recoveryCodes).toHaveLength(8);
        expect(new Set(result.recoveryCodes).size).toBe(8);
        expect(result.recoveryCodes?.[0]).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        expect(result.user.password_login_enabled).toBe(0);
        expect(result.user.auth_version).toBe(before + 1);
        expect(result.credential).toMatchObject({ label: "Laptop", lastUsedAt: null });
        expect(credentials.findByCredentialId("cred-1")).toMatchObject({
            user_id: alice.id,
            label: "Laptop",
            counter: 0,
            transports: JSON.stringify(["internal"]),
            aaguid: AAGUID,
        });
        expect(recoveryCodes.countUnused(alice.id)).toBe(8);

        await expect(service.finishRegistration(start.flowId, { id: "cred-1" }, ORIGIN)).rejects.toThrow("expired");
        db.close();
    });

    it("requires a passkey step-up for passwordless enrollment and allows additional passkeys", async () => {
        const { db, users, credentials, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        addCredential(credentials, alice.id, "cred-1");
        users.setPasswordLoginEnabled(alice.id, false);

        await expect(service.startRegistration(alice.id, {}, ORIGIN)).rejects.toThrow("Re-authenticate with an existing passkey");

        const stepStart = await service.startStepUp(alice.id, ORIGIN);
        verifyAuthentication.mockResolvedValue({
            verified: true,
            authenticationInfo: { newCounter: 1 },
        });
        const step = await service.finishStepUp(stepStart.flowId, { id: "cred-1" }, ORIGIN, alice.id, "session-1");
        expect(step.stepUpToken.length).toBeGreaterThan(20);
        expect(credentials.findByCredentialId("cred-1")?.counter).toBe(1);

        const start = await service.startRegistration(
            alice.id,
            { stepUpToken: step.stepUpToken, label: "Backup", sessionId: "session-1" },
            ORIGIN,
        );
        // A step-up token authorizes exactly one passkey operation.
        await expect(
            service.startRegistration(alice.id, { stepUpToken: step.stepUpToken, sessionId: "session-1" }, ORIGIN),
        ).rejects.toThrow("Re-authentication expired");

        verifyRegistration.mockResolvedValue({
            verified: true,
            registrationInfo: {
                credential: {
                    id: "cred-2",
                    publicKey: new Uint8Array([4, 5]),
                    counter: 0,
                    transports: ["hybrid"],
                },
                aaguid: AAGUID,
            },
        });
        const before = users.findById(alice.id)?.auth_version ?? 0;
        const second = await service.finishRegistration(start.flowId, { id: "cred-2" }, ORIGIN);
        expect(second.firstPasskey).toBe(false);
        expect(second.recoveryCodes).toBeNull();
        expect(second.user.auth_version).toBe(before);
        expect(second.user.password_login_enabled).toBe(0);
        expect(credentials.countByUser(alice.id)).toBe(2);
        db.close();
    });
});

describe("PasskeyService authentication flow", () => {
    it("authenticates, updates the counter and rejects replay or counter regression", async () => {
        const { db, users, credentials, service } = setup();
        const alice = users.create("alice", generatePasswordHash("testpass1"), "user");
        addCredential(credentials, alice.id, "cred-1");

        verifyAuthentication.mockResolvedValue({
            verified: true,
            authenticationInfo: { newCounter: 2 },
        });
        const start = await service.startAuthentication("alice", ORIGIN);
        const user = await service.finishAuthentication(start.flowId, { id: "cred-1" }, ORIGIN);
        expect(user.id).toBe(alice.id);
        expect(credentials.findByCredentialId("cred-1")?.counter).toBe(2);
        expect(credentials.findByCredentialId("cred-1")?.last_used_at).not.toBeNull();

        await expect(service.finishAuthentication(start.flowId, { id: "cred-1" }, ORIGIN)).rejects.toThrow("expired");

        verifyAuthentication.mockResolvedValue({
            verified: true,
            authenticationInfo: { newCounter: 2 },
        });
        const start2 = await service.startAuthentication("alice", ORIGIN);
        await expect(service.finishAuthentication(start2.flowId, { id: "cred-1" }, ORIGIN)).rejects.toThrow("Passkey verification failed.");
        expect(credentials.findByCredentialId("cred-1")?.counter).toBe(2);

        const start3 = await service.startAuthentication("alice", ORIGIN);
        await expect(service.finishAuthentication(start3.flowId, { id: "unknown" }, ORIGIN)).rejects.toThrow("Passkey not recognized.");
        await expect(service.finishAuthentication(start3.flowId, { id: "unknown" }, ORIGIN)).rejects.toThrow("expired");
        db.close();
    });
});
