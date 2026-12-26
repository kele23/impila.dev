import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiTokenListRes, ApiTokenMeta } from "./types";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    API_TOKEN_LABEL_MAX_LENGTH,
    API_TOKEN_REQUEST_TIMEOUT_MS,
    createApiToken,
    expiryDaysForOption,
    isTokenExpired,
    listApiTokens,
    normalizeTokenLabel,
    revokeApiToken,
    scopesForPreset,
    validateTokenLabel,
} from "./api-tokens";

const meta: ApiTokenMeta = {
    id: 1,
    label: "Home automation",
    prefix: "imp_abc123",
    scopes: ["read"],
    expiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    revokedAt: null,
};

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("api-tokens RPC wrappers", () => {
    it("lists tokens through the top-level listApiTokens event", async () => {
        const response: ApiTokenListRes = { ok: true, tokens: [meta] };
        emitTopAck.mockResolvedValue(response);

        await expect(listApiTokens()).resolves.toBe(response);
        expect(emitTopAck).toHaveBeenCalledTimes(1);
        expect(emitTopAck).toHaveBeenCalledWith("listApiTokens");
    });

    it("trims the label and sends the create payload as a single object argument", async () => {
        emitTopAck.mockResolvedValue({ ok: true, token: "imp_secret", meta });

        const result = await createApiToken({
            label: "  Home automation  ",
            scopes: ["read", "write"],
            expiresInDays: 90,
        });

        expect(result.token).toBe("imp_secret");
        expect(emitTopAck).toHaveBeenCalledWith("createApiToken", {
            label: "Home automation",
            scopes: ["read", "write"],
            expiresInDays: 90,
        });
    });

    it("sends expiresInDays null for a never-expiring token", async () => {
        emitTopAck.mockResolvedValue({ ok: true, token: "secret", meta });

        await createApiToken({
            label: "CI",
            scopes: scopesForPreset("read"),
            expiresInDays: expiryDaysForOption("never"),
        });

        expect(emitTopAck).toHaveBeenCalledWith("createApiToken", {
            label: "CI",
            scopes: ["read"],
            expiresInDays: null,
        });
    });

    it("revokes by id", async () => {
        emitTopAck.mockResolvedValue({ ok: true });

        await expect(revokeApiToken(7)).resolves.toEqual({ ok: true });
        expect(emitTopAck).toHaveBeenCalledWith("revokeApiToken", 7);
    });

    it("returns a translated timeout ack when the server never answers", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));

        const pending = listApiTokens();
        await vi.advanceTimersByTimeAsync(API_TOKEN_REQUEST_TIMEOUT_MS);

        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "apiTokens.errors.timeout",
            msgi18n: true,
        });
    });

    it("uses the generic translated error if the RPC promise rejects", async () => {
        emitTopAck.mockRejectedValue(new Error("boom"));

        await expect(revokeApiToken(1)).resolves.toEqual({
            ok: false,
            msg: "apiTokens.errors.generic",
            msgi18n: true,
        });
    });
});

describe("token helpers", () => {
    it("expands scope presets to the canonical hierarchy without sharing arrays", () => {
        expect(scopesForPreset("read")).toEqual(["read"]);
        expect(scopesForPreset("write")).toEqual(["read", "write"]);
        expect(scopesForPreset("admin")).toEqual(["read", "write", "admin"]);
        expect(scopesForPreset("unknown")).toEqual(["read"]);

        const read = scopesForPreset("read");
        read.push("write");
        expect(scopesForPreset("read")).toEqual(["read"]);
    });

    it("maps expiry options to days and defaults to 90", () => {
        expect(expiryDaysForOption("30")).toBe(30);
        expect(expiryDaysForOption("90")).toBe(90);
        expect(expiryDaysForOption("365")).toBe(365);
        expect(expiryDaysForOption("never")).toBeNull();
        expect(expiryDaysForOption("weird")).toBe(90);
    });

    it("validates required labels up to 100 characters after trimming", () => {
        expect(normalizeTokenLabel("  hello  ")).toBe("hello");
        expect(validateTokenLabel("")).toBe("required");
        expect(validateTokenLabel("   ")).toBe("required");
        expect(validateTokenLabel("a".repeat(API_TOKEN_LABEL_MAX_LENGTH))).toBeNull();
        expect(validateTokenLabel("a".repeat(API_TOKEN_LABEL_MAX_LENGTH + 1))).toBe("tooLong");
        expect(validateTokenLabel("  " + "a".repeat(API_TOKEN_LABEL_MAX_LENGTH) + "  ")).toBeNull();
    });

    it("detects expired timestamps and ignores missing or invalid dates", () => {
        const now = Date.parse("2026-01-02T00:00:00.000Z");
        expect(isTokenExpired(null, now)).toBe(false);
        expect(isTokenExpired("not-a-date", now)).toBe(false);
        expect(isTokenExpired("2026-01-01T00:00:00.000Z", now)).toBe(true);
        expect(isTokenExpired("2026-01-03T00:00:00.000Z", now)).toBe(false);
    });
});
