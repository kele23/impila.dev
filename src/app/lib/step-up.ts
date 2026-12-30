import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { completePasswordStepUp as completePasswordStepUpRpc, finishPasskeyStepUp, startPasskeyStepUp } from "./passkeys";
import { beginStepUpActivity, endStepUpActivity, resetStepUpActivityForTests } from "./step-up-activity";
import type { PasskeyStepUpFinishRes, StepUpMethod } from "./types";

export const STEP_UP_DEFAULT_TTL_MS = 5 * 60 * 1000;
/** Do not reuse a cached grant that is about to expire. */
export const STEP_UP_EXPIRY_SKEW_MS = 1000;

export interface StepUpPromptRequest {
    event: string;
    methods: StepUpMethod[];
}

export interface StepUpPromptResult {
    stepUpToken: string;
    expiresAt?: string;
    method?: StepUpMethod;
}

export type StepUpPromptHandler = (request: StepUpPromptRequest) => Promise<StepUpPromptResult | null>;

export interface CachedStepUpGrant {
    token: string;
    expiresAtMs: number;
    method?: StepUpMethod;
}

let cachedGrant: CachedStepUpGrant | null = null;
let promptHandler: StepUpPromptHandler | null = null;
let pendingPrompt: Promise<CachedStepUpGrant | null> | null = null;

export function setStepUpPromptHandler(handler: StepUpPromptHandler | null): void {
    promptHandler = handler;
}

export function clearStepUpGrant(): void {
    cachedGrant = null;
}

/** Store a grant from the server and return its cache entry (null for malformed input). */
export function storeStepUpGrant(input: StepUpPromptResult, now: number = Date.now()): CachedStepUpGrant | null {
    if (typeof input.stepUpToken !== "string" || input.stepUpToken.length < 20) {
        return null;
    }
    let expiresAtMs = now + STEP_UP_DEFAULT_TTL_MS;
    if (typeof input.expiresAt === "string") {
        const parsed = Date.parse(input.expiresAt);
        if (Number.isFinite(parsed)) {
            expiresAtMs = parsed;
        }
    }
    const method = input.method === "passkey" || input.method === "password" ? input.method : undefined;
    cachedGrant = { token: input.stepUpToken, expiresAtMs, method };
    return cachedGrant;
}

/** Return a still-valid cached grant token, dropping expired entries. */
export function getStepUpGrant(now: number = Date.now()): string | null {
    if (!cachedGrant) {
        return null;
    }
    if (cachedGrant.expiresAtMs <= now + STEP_UP_EXPIRY_SKEW_MS) {
        cachedGrant = null;
        return null;
    }
    return cachedGrant.token;
}

export function getCachedStepUpGrant(now: number = Date.now()): CachedStepUpGrant | null {
    if (!getStepUpGrant(now)) {
        return null;
    }
    return cachedGrant;
}

function normalizeMethods(methods: StepUpMethod[] | undefined): StepUpMethod[] {
    // Preserve an explicit empty list so the modal can explain that the account has
    // no usable factor; only a missing field falls back to the passkey flow.
    if (methods === undefined) {
        return ["passkey"];
    }
    return methods.filter((method): method is StepUpMethod => method === "passkey" || method === "password");
}

/** Open the step-up prompt (deduplicated for concurrent protected calls). */
export async function promptStepUp(request: StepUpPromptRequest, now: number = Date.now()): Promise<CachedStepUpGrant | null> {
    if (pendingPrompt) {
        return pendingPrompt;
    }
    if (!promptHandler) {
        return null;
    }
    const handler = promptHandler;
    beginStepUpActivity();
    const prompt = (async () => {
        try {
            const result = await handler({ event: request.event, methods: normalizeMethods(request.methods) });
            if (!result) {
                return null;
            }
            return storeStepUpGrant(result, now);
        } catch {
            return null;
        } finally {
            endStepUpActivity();
        }
    })();
    pendingPrompt = prompt;
    void prompt.finally(() => {
        if (pendingPrompt === prompt) {
            pendingPrompt = null;
        }
    });
    return prompt;
}

/** Resolve the grant for a protected call: reuse a fresh cached grant or prompt once. */
export async function resolveStepUp(
    event: string,
    methods: StepUpMethod[] | undefined,
    now: number = Date.now(),
): Promise<{ token: string; cached: boolean } | null> {
    const existing = getStepUpGrant(now);
    if (existing) {
        return { token: existing, cached: true };
    }
    const grant = await promptStepUp({ event, methods: normalizeMethods(methods) }, now);
    if (!grant) {
        return null;
    }
    return { token: grant.token, cached: false };
}

/** Run the WebAuthn step-up assertion and cache the resulting grant. */
export async function performPasskeyStepUp(): Promise<PasskeyStepUpFinishRes> {
    if (!browserSupportsWebAuthn()) {
        return { ok: false, msg: "stepUp.unsupported", msgi18n: true };
    }
    const start = await startPasskeyStepUp();
    if (!start.ok || !start.flowId || !start.options) {
        return { ok: false, msg: start.msg ?? "stepUp.passkeyFailed", msgi18n: start.msg ? start.msgi18n === true : true };
    }
    let assertion;
    try {
        assertion = await startAuthentication({ optionsJSON: start.options });
    } catch (error) {
        const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
        return { ok: false, msg: name === "NotAllowedError" ? "stepUp.passkeyCancelled" : "stepUp.passkeyFailed", msgi18n: true };
    }
    const finish = await finishPasskeyStepUp(start.flowId, assertion);
    if (!finish.ok || !finish.stepUpToken) {
        return { ok: false, msg: finish.msg ?? "stepUp.passkeyFailed", msgi18n: finish.msg ? finish.msgi18n === true : true };
    }
    storeStepUpGrant({ stepUpToken: finish.stepUpToken, expiresAt: finish.expiresAt, method: finish.method ?? "passkey" });
    return finish;
}

/** Verify the current password for password-only accounts and cache the grant. */
export async function performPasswordStepUp(password: string): Promise<PasskeyStepUpFinishRes> {
    const res = await completePasswordStepUpRpc(password);
    if (!res.ok || !res.stepUpToken) {
        return res;
    }
    storeStepUpGrant({ stepUpToken: res.stepUpToken, expiresAt: res.expiresAt, method: res.method ?? "password" });
    return res;
}

/** Test helper: reset module state. */
export function resetStepUpStateForTests(): void {
    cachedGrant = null;
    promptHandler = null;
    pendingPrompt = null;
    resetStepUpActivityForTests();
}
