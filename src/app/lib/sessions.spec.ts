import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSessionInfo, SessionListRes } from "./types";
import en from "../../lang/en.json";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    LOGOUT_REQUEST_TIMEOUT_MS,
    SESSION_REQUEST_TIMEOUT_MS,
    isSessionActive,
    isSessionExpired,
    listSessions,
    logoutSession,
    revocableOtherSessions,
    revokeSession,
    sortSessions,
} from "./sessions";

function session(overrides: Partial<AuthSessionInfo> = {}): AuthSessionInfo {
    return {
        id: "sid-1",
        userId: 1,
        username: "alice",
        role: "user",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-08T00:00:00.000Z",
        revokedAt: null,
        revokedReason: null,
        active: true,
        current: false,
        ...overrides,
    };
}

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("sessions RPC wrappers", () => {
    it("lists own sessions by default and forwards admin options", async () => {
        const response: SessionListRes = { ok: true, sessions: [session({ current: true })] };
        emitTopAck.mockResolvedValue(response);

        await expect(listSessions()).resolves.toBe(response);
        expect(emitTopAck).toHaveBeenLastCalledWith("listSessions", {});

        await listSessions({ all: true });
        expect(emitTopAck).toHaveBeenLastCalledWith("listSessions", { all: true });

        await listSessions({ userId: 2, includeRevoked: true });
        expect(emitTopAck).toHaveBeenLastCalledWith("listSessions", { userId: 2, includeRevoked: true });
    });

    it("revokes a session by id and logs out through the server", async () => {
        emitTopAck.mockResolvedValue({ ok: true, revoked: true });
        await expect(revokeSession("sid-1")).resolves.toEqual({ ok: true, revoked: true });
        expect(emitTopAck).toHaveBeenCalledWith("revokeSession", "sid-1");

        emitTopAck.mockResolvedValue({ ok: true });
        await expect(logoutSession()).resolves.toEqual({ ok: true });
        expect(emitTopAck).toHaveBeenLastCalledWith("logout");
    });

    it("returns translated timeouts and generic errors instead of hanging", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = listSessions();
        await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({ ok: false, msg: "sessions.errors.timeout", msgi18n: true });

        const signOut = logoutSession();
        await vi.advanceTimersByTimeAsync(LOGOUT_REQUEST_TIMEOUT_MS);
        await expect(signOut).resolves.toEqual({ ok: false, msg: "sessions.errors.timeout", msgi18n: true });

        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(revokeSession("sid-1")).resolves.toEqual({
            ok: false,
            msg: "sessions.errors.generic",
            msgi18n: true,
        });
    });
});

describe("session display helpers", () => {
    it("detects expired timestamps and combines the server active flag", () => {
        const now = Date.parse("2026-01-02T00:00:00.000Z");
        expect(isSessionExpired("not-a-date", now)).toBe(false);
        expect(isSessionExpired("2026-01-01T00:00:00.000Z", now)).toBe(true);
        expect(isSessionExpired("2026-01-03T00:00:00.000Z", now)).toBe(false);
        expect(isSessionActive(session({ expiresAt: "2026-01-03T00:00:00.000Z" }), now)).toBe(true);
        expect(isSessionActive(session({ active: false }), now)).toBe(false);
        expect(isSessionActive(session({ revokedAt: "2026-01-01T00:00:00.000Z" }), now)).toBe(false);
        expect(isSessionActive(session({ expiresAt: "2026-01-01T00:00:00.000Z" }), now)).toBe(false);
    });

    it("sorts the current session first and the newest sessions next", () => {
        const older = session({ id: "a", createdAt: "2026-01-01T00:00:00.000Z" });
        const newer = session({ id: "b", createdAt: "2026-01-03T00:00:00.000Z" });
        const current = session({ id: "c", current: true, createdAt: "2025-12-01T00:00:00.000Z" });
        expect(sortSessions([older, newer, current]).map((item) => item.id)).toEqual(["c", "b", "a"]);
    });

    it("selects only active non-current sessions for bulk revocation", () => {
        const now = Date.parse("2026-01-02T00:00:00.000Z");
        const list = [
            session({ id: "current", current: true }),
            session({ id: "other" }),
            session({ id: "revoked", revokedAt: "2026-01-01T00:00:00.000Z", active: false }),
            session({ id: "expired", expiresAt: "2026-01-01T00:00:00.000Z" }),
        ];
        expect(revocableOtherSessions(list, now).map((item) => item.id)).toEqual(["other"]);
    });
});

function hasI18nKey(key: string): boolean {
    let current: unknown = en;
    for (const part of key.split(".")) {
        if (!current || typeof current !== "object" || !(part in current)) {
            return false;
        }
        current = (current as Record<string, unknown>)[part];
    }
    return typeof current === "string" && current.length > 0;
}

describe("sessions i18n keys", () => {
    it("defines every key used by the sessions UI and helpers", () => {
        const keys = [
            "sessions.menu",
            "sessions.title",
            "sessions.description",
            "sessions.loading",
            "sessions.retry",
            "sessions.empty.title",
            "sessions.empty.description",
            "sessions.current",
            "sessions.revoked",
            "sessions.admin.allUsers",
            "sessions.actions.revoke",
            "sessions.actions.signOut",
            "sessions.actions.revokeAllOthers",
            "sessions.confirm.revokeTitle",
            "sessions.confirm.revokeMessage",
            "sessions.confirm.revokeButton",
            "sessions.confirm.revokeAllTitle",
            "sessions.confirm.revokeAllMessage",
            "sessions.confirm.revokeAllButton",
            "sessions.success.revoked",
            "sessions.success.revokedAll",
            "sessions.meta.created",
            "sessions.meta.lastSeen",
            "sessions.meta.expires",
            "sessions.meta.revoked",
            "sessions.errors.offline",
            "sessions.errors.notConnected",
            "sessions.errors.generic",
            "sessions.errors.timeout",
            "sessions.errors.loadFailed",
            "sessions.errors.revokeFailed",
        ];
        for (const key of keys) {
            expect(hasI18nKey(key), key).toBe(true);
        }
    });
});
