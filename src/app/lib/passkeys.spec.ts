import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    completePasswordStepUp,
    finishPasskeyAuthentication,
    finishPasskeyRegistration,
    finishPasskeyStepUp,
    getPasskeyStatus,
    loginWithRecoveryCode,
    PASSKEY_REQUEST_TIMEOUT_MS,
    removePasskey,
    startPasskeyAuthentication,
    startPasskeyRegistration,
    startPasskeyStepUp,
} from "./passkeys";

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("passkey RPC wrappers", () => {
    it("loads status and forwards trimmed registration inputs", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await getPasskeyStatus();
        expect(emitTopAck).toHaveBeenCalledWith("getPasskeyStatus");

        await startPasskeyRegistration({ currentPassword: "testpass1", label: "  Laptop  " });
        expect(emitTopAck).toHaveBeenCalledWith("startPasskeyRegistration", {
            currentPassword: "testpass1",
            stepUpToken: undefined,
            label: "Laptop",
        });

        await finishPasskeyRegistration("flow-1", { id: "cred-1" } as never);
        expect(emitTopAck).toHaveBeenCalledWith("finishPasskeyRegistration", "flow-1", { id: "cred-1" });

        await startPasskeyStepUp();
        expect(emitTopAck).toHaveBeenCalledWith("startPasskeyStepUp");
        await finishPasskeyStepUp("flow-2", { id: "cred-1" } as never);
        expect(emitTopAck).toHaveBeenCalledWith("finishPasskeyStepUp", "flow-2", { id: "cred-1" });
        await completePasswordStepUp("testpass1");
        expect(emitTopAck).toHaveBeenCalledWith("completePasswordStepUp", { password: "testpass1" });
    });

    it("forwards passkey removal and authentication calls", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await removePasskey({ id: 5, currentPassword: "testpass1", stepUpToken: "step" });
        expect(emitTopAck).toHaveBeenCalledWith("removePasskey", {
            id: 5,
            currentPassword: "testpass1",
            stepUpToken: "step",
        });

        await startPasskeyAuthentication("  alice  ");
        expect(emitTopAck).toHaveBeenCalledWith("startPasskeyAuthentication", "alice");
        await startPasskeyAuthentication("   ");
        expect(emitTopAck).toHaveBeenLastCalledWith("startPasskeyAuthentication", undefined);

        await finishPasskeyAuthentication("flow-3", { id: "cred-1" } as never);
        expect(emitTopAck).toHaveBeenCalledWith("finishPasskeyAuthentication", "flow-3", { id: "cred-1" });

        await loginWithRecoveryCode("  alice ", " abcd-efgh-jklm ");
        expect(emitTopAck).toHaveBeenCalledWith("loginWithRecoveryCode", {
            username: "alice",
            code: "abcd-efgh-jklm",
        });
    });

    it("returns a translated timeout ack when the server never answers", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = getPasskeyStatus();
        await vi.advanceTimersByTimeAsync(PASSKEY_REQUEST_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "passkeys.errors.timeout",
            msgi18n: true,
        });
    });

    it("uses the generic translated error if the RPC promise rejects", async () => {
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(getPasskeyStatus()).resolves.toEqual({
            ok: false,
            msg: "passkeys.errors.generic",
            msgi18n: true,
        });
    });
});
