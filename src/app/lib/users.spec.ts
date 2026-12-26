import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    buildInviteUrl,
    createUser,
    getCurrentUser,
    getInviteInfo,
    listUsers,
    readInviteTokenFromLocation,
    redeemInvite,
    resetUserCredentials,
    setUserActive,
    setUserRole,
    USER_REQUEST_TIMEOUT_MS,
} from "./users";

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("users RPC wrappers", () => {
    it("lists users and current user through top-level events", async () => {
        emitTopAck.mockResolvedValue({ ok: true, users: [] });
        await expect(listUsers()).resolves.toEqual({ ok: true, users: [] });
        expect(emitTopAck).toHaveBeenCalledWith("listUsers");

        emitTopAck.mockResolvedValue({ ok: true, user: { id: 1, username: "admin", role: "admin" } });
        await expect(getCurrentUser()).resolves.toMatchObject({ ok: true });
        expect(emitTopAck).toHaveBeenCalledWith("getCurrentUser");
    });

    it("trims the username and sends role and expiry when creating a user", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await createUser({ username: "  alice  ", role: "user", expiresInHours: 48 });
        expect(emitTopAck).toHaveBeenCalledWith("createUser", {
            username: "alice",
            role: "user",
            expiresInHours: 48,
        });
    });

    it("sends admin actions with positional arguments", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await setUserRole(5, "admin");
        expect(emitTopAck).toHaveBeenCalledWith("setUserRole", 5, "admin");
        await setUserActive(5, false);
        expect(emitTopAck).toHaveBeenCalledWith("setUserActive", 5, false);
        await resetUserCredentials(5, 72);
        expect(emitTopAck).toHaveBeenCalledWith("resetUserCredentials", 5, 72);
    });

    it("reads and redeems invites by token", async () => {
        emitTopAck.mockResolvedValue({ ok: true, username: "alice", expiresAt: "2026-01-02T00:00:00.000Z" });
        await getInviteInfo("token-123");
        expect(emitTopAck).toHaveBeenCalledWith("getInviteInfo", "token-123");

        emitTopAck.mockResolvedValue({ ok: true, username: "alice" });
        await redeemInvite("token-123", "testpass1");
        expect(emitTopAck).toHaveBeenCalledWith("redeemInvite", "token-123", "testpass1");
    });

    it("returns a translated timeout ack when the server never answers", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = listUsers();
        await vi.advanceTimersByTimeAsync(USER_REQUEST_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "users.errors.timeout",
            msgi18n: true,
        });
    });

    it("uses the generic translated error if the RPC promise rejects", async () => {
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(getCurrentUser()).resolves.toEqual({
            ok: false,
            msg: "users.errors.generic",
            msgi18n: true,
        });
    });
});

describe("invite URL helpers", () => {
    it("reads the invite query parameter and builds an absolute share link", () => {
        const originalWindow = (globalThis as { window?: unknown }).window;
        try {
            (globalThis as { window?: unknown }).window = {
                location: { origin: "http://localhost:5001", search: "?invite=abc123" },
            };
            expect(readInviteTokenFromLocation()).toBe("abc123");
            expect(buildInviteUrl("a b")).toBe("http://localhost:5001/?invite=a%20b");

            (globalThis as { window?: unknown }).window = {
                location: { origin: "http://localhost:5001", search: "?foo=1" },
            };
            expect(readInviteTokenFromLocation()).toBeNull();
        } finally {
            (globalThis as { window?: unknown }).window = originalWindow;
        }
    });
});
