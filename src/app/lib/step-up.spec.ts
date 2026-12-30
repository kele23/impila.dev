import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../lang/en.json";

const { startPasskeyStepUp, finishPasskeyStepUp, completePasswordStepUp, startAuthentication, browserSupportsWebAuthn } = vi.hoisted(
    () => ({
        startPasskeyStepUp: vi.fn(),
        finishPasskeyStepUp: vi.fn(),
        completePasswordStepUp: vi.fn(),
        startAuthentication: vi.fn(),
        browserSupportsWebAuthn: vi.fn(),
    }),
);

vi.mock("./passkeys", () => ({ startPasskeyStepUp, finishPasskeyStepUp, completePasswordStepUp }));
vi.mock("@simplewebauthn/browser", () => ({ browserSupportsWebAuthn, startAuthentication }));

import {
    clearStepUpGrant,
    getStepUpGrant,
    performPasskeyStepUp,
    performPasswordStepUp,
    promptStepUp,
    resetStepUpStateForTests,
    resolveStepUp,
    setStepUpPromptHandler,
    STEP_UP_DEFAULT_TTL_MS,
    STEP_UP_EXPIRY_SKEW_MS,
    storeStepUpGrant,
} from "./step-up";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const TOKEN = "step-up-token-abcdefghijklmnopqrstuvwxyz";

beforeEach(() => {
    resetStepUpStateForTests();
    startPasskeyStepUp.mockReset();
    finishPasskeyStepUp.mockReset();
    completePasswordStepUp.mockReset();
    startAuthentication.mockReset();
    browserSupportsWebAuthn.mockReset();
    browserSupportsWebAuthn.mockReturnValue(true);
});

afterEach(() => {
    resetStepUpStateForTests();
});

describe("step-up grant cache", () => {
    it("stores a grant and reuses it until it nears expiry", () => {
        const stored = storeStepUpGrant({ stepUpToken: TOKEN, expiresAt: new Date(NOW + 60_000).toISOString(), method: "passkey" }, NOW);
        expect(stored).toEqual({ token: TOKEN, expiresAtMs: NOW + 60_000, method: "passkey" });
        expect(getStepUpGrant(NOW)).toBe(TOKEN);
        expect(getStepUpGrant(NOW + 58_999)).toBe(TOKEN);
        expect(getStepUpGrant(NOW + 60_000 - STEP_UP_EXPIRY_SKEW_MS)).toBeNull();
        // Expired entries are dropped from the cache.
        expect(getStepUpGrant(NOW + 1)).toBeNull();
    });

    it("falls back to the default TTL and rejects malformed grants", () => {
        const stored = storeStepUpGrant({ stepUpToken: TOKEN, expiresAt: "not a date" }, NOW);
        expect(stored?.expiresAtMs).toBe(NOW + STEP_UP_DEFAULT_TTL_MS);
        expect(storeStepUpGrant({ stepUpToken: "short" }, NOW)).toBeNull();
        clearStepUpGrant();
        expect(getStepUpGrant(NOW)).toBeNull();
        storeStepUpGrant({ stepUpToken: TOKEN, expiresAt: new Date(NOW + 60_000).toISOString() }, NOW);
        clearStepUpGrant();
        expect(getStepUpGrant(NOW)).toBeNull();
    });
});

describe("step-up prompt resolution", () => {
    it("reuses a cached grant without prompting and prompts with available methods otherwise", async () => {
        const prompt = vi.fn(async () => ({
            stepUpToken: TOKEN,
            expiresAt: new Date(NOW + 60_000).toISOString(),
            method: "password" as const,
        }));
        setStepUpPromptHandler(prompt);
        const grant = storeStepUpGrant({ stepUpToken: TOKEN, expiresAt: new Date(NOW + 60_000).toISOString() }, NOW);
        expect(grant).toBeTruthy();
        await expect(resolveStepUp("setSettings", ["passkey"], NOW)).resolves.toEqual({ token: TOKEN, cached: true });
        expect(prompt).not.toHaveBeenCalled();

        clearStepUpGrant();
        await expect(resolveStepUp("setSettings", ["password"], NOW)).resolves.toEqual({ token: TOKEN, cached: false });
        expect(prompt).toHaveBeenCalledWith({ event: "setSettings", methods: ["password"] });
        await expect(resolveStepUp("createUser", ["password"], NOW)).resolves.toEqual({ token: TOKEN, cached: true });
        expect(prompt).toHaveBeenCalledTimes(1);
    });

    it("normalizes methods and shares one prompt across concurrent calls", async () => {
        const deferred: { resolve: ((value: { stepUpToken: string; expiresAt: string }) => void) | null } = { resolve: null };
        const prompt = vi.fn(
            () =>
                new Promise<{ stepUpToken: string; expiresAt: string }>((resolve) => {
                    deferred.resolve = resolve;
                }),
        );
        setStepUpPromptHandler(prompt);
        const first = resolveStepUp("first", undefined, NOW);
        const second = resolveStepUp("second", ["bogus" as never, "password"], NOW);
        await Promise.resolve();
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(prompt).toHaveBeenCalledWith({ event: "first", methods: ["passkey"] });
        const release = deferred.resolve as (value: { stepUpToken: string; expiresAt: string }) => void;
        release({ stepUpToken: TOKEN, expiresAt: new Date(NOW + 60_000).toISOString() });
        const [a, b] = await Promise.all([first, second]);
        expect(a).toEqual({ token: TOKEN, cached: false });
        expect(b).toEqual({ token: TOKEN, cached: false });
    });

    it("preserves an explicit empty methods list for the no-factor guidance state", async () => {
        const prompt = vi.fn(async () => null);
        setStepUpPromptHandler(prompt);
        await expect(resolveStepUp("createUser", [], NOW)).resolves.toBeNull();
        expect(prompt).toHaveBeenCalledWith({ event: "createUser", methods: [] });
        prompt.mockClear();
        await expect(resolveStepUp("createUser", ["bogus" as never], NOW)).resolves.toBeNull();
        expect(prompt).toHaveBeenCalledWith({ event: "createUser", methods: [] });
    });

    it("returns null on cancellation, prompt failure or a missing prompt handler", async () => {
        await expect(promptStepUp({ event: "x", methods: ["passkey"] }, NOW)).resolves.toBeNull();
        setStepUpPromptHandler(async () => null);
        await expect(resolveStepUp("setSettings", ["passkey"], NOW)).resolves.toBeNull();
        setStepUpPromptHandler(async () => {
            throw new Error("boom");
        });
        await expect(resolveStepUp("setSettings", ["passkey"], NOW)).resolves.toBeNull();
    });
});

describe("step-up ceremonies", () => {
    it("performs a passkey step-up and caches the grant", async () => {
        startPasskeyStepUp.mockResolvedValue({ ok: true, flowId: "flow-1", options: { challenge: "c" } });
        startAuthentication.mockResolvedValue({ id: "cred-1" });
        const expiresAt = new Date(Date.now() + 60_000).toISOString();
        finishPasskeyStepUp.mockResolvedValue({ ok: true, stepUpToken: TOKEN, expiresAt, method: "passkey" });

        const res = await performPasskeyStepUp();
        expect(res).toMatchObject({ ok: true, stepUpToken: TOKEN, method: "passkey" });
        expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: "c" } });
        expect(finishPasskeyStepUp).toHaveBeenCalledWith("flow-1", { id: "cred-1" });
        expect(getStepUpGrant()).toBe(TOKEN);
    });

    it("maps unsupported browsers, cancelled assertions and server errors", async () => {
        browserSupportsWebAuthn.mockReturnValue(false);
        await expect(performPasskeyStepUp()).resolves.toMatchObject({ ok: false, msg: "stepUp.unsupported", msgi18n: true });
        expect(startPasskeyStepUp).not.toHaveBeenCalled();

        browserSupportsWebAuthn.mockReturnValue(true);
        startPasskeyStepUp.mockResolvedValue({ ok: true, flowId: "flow-1", options: { challenge: "c" } });
        startAuthentication.mockRejectedValue({ name: "NotAllowedError" });
        await expect(performPasskeyStepUp()).resolves.toMatchObject({ ok: false, msg: "stepUp.passkeyCancelled", msgi18n: true });
        startAuthentication.mockRejectedValue(new Error("boom"));
        await expect(performPasskeyStepUp()).resolves.toMatchObject({ ok: false, msg: "stepUp.passkeyFailed", msgi18n: true });

        startAuthentication.mockResolvedValue({ id: "cred-1" });
        finishPasskeyStepUp.mockResolvedValue({ ok: false, msg: "No passkeys are registered for this account." });
        await expect(performPasskeyStepUp()).resolves.toMatchObject({
            ok: false,
            msg: "No passkeys are registered for this account.",
        });
        expect(getStepUpGrant()).toBeNull();

        startPasskeyStepUp.mockResolvedValue({ ok: false, msg: "flow failed", msgi18n: true });
        await expect(performPasskeyStepUp()).resolves.toEqual({ ok: false, msg: "flow failed", msgi18n: true });
    });

    it("performs a password step-up only on success", async () => {
        const expiresAt = new Date(Date.now() + 60_000).toISOString();
        completePasswordStepUp.mockResolvedValue({ ok: true, stepUpToken: TOKEN, expiresAt, method: "password" });
        await expect(performPasswordStepUp("testpass1")).resolves.toMatchObject({ ok: true, method: "password" });
        expect(completePasswordStepUp).toHaveBeenCalledWith("testpass1");
        expect(getStepUpGrant()).toBe(TOKEN);

        clearStepUpGrant();
        completePasswordStepUp.mockResolvedValue({ ok: false, msg: "Incorrect current password", msgi18n: true });
        await expect(performPasswordStepUp("wrong")).resolves.toEqual({ ok: false, msg: "Incorrect current password", msgi18n: true });
        expect(getStepUpGrant()).toBeNull();
    });
});

describe("step-up i18n coverage", () => {
    it("defines every step-up message used by the server, modal and interceptor", () => {
        const keys = [
            "title",
            "description",
            "required",
            "cancelled",
            "passkey",
            "passkeyHint",
            "passkeyCancelled",
            "passkeyFailed",
            "unsupported",
            "passwordLabel",
            "passwordPlaceholder",
            "passwordHint",
            "passwordRequired",
            "submitPassword",
            "cancel",
            "noMethods",
            "offline",
            "failed",
        ];
        const messages = en.stepUp as Record<string, unknown>;
        for (const key of keys) {
            expect(typeof messages[key], key).toBe("string");
            expect(String(messages[key]).length, key).toBeGreaterThan(0);
        }
    });
});
