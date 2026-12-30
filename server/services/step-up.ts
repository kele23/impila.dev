import { createHash, randomBytes } from "node:crypto";
import type { UserRepository, WebAuthnCredentialRepository } from "../db/repositories";
import { log } from "../log";
import { verifyPassword } from "../password-hash";

/** How long a successful admin re-authentication stays valid for subsequent actions. */
export const STEP_UP_GRANT_TTL_MS = 5 * 60 * 1000;
export const STEP_UP_TOKEN_BYTES = 32;
export const STEP_UP_REQUIRED_CODE = "STEP_UP_REQUIRED";
export const STEP_UP_REQUIRED_MESSAGE = "stepUp.required";

const MAX_GRANTS = 5000;

export type StepUpMethod = "passkey" | "password";

export interface StepUpGrantResult {
    stepUpToken: string;
    expiresAt: string;
    method: StepUpMethod;
}

export interface IssuedStepUpEntry {
    userId: number;
    sessionId: string;
    authVersion: number;
    method: StepUpMethod;
    expiresAt: number;
}

/** Structured error returned when a protected RPC lacks a fresh re-authentication grant. */
export class StepUpRequiredError extends Error {
    readonly code = STEP_UP_REQUIRED_CODE;
    readonly methods: StepUpMethod[];

    constructor(methods: StepUpMethod[], message: string = STEP_UP_REQUIRED_MESSAGE) {
        super(message);
        this.name = "StepUpRequiredError";
        this.methods = methods;
    }
}

export interface GrantLookupInput {
    token: unknown;
    userId: number;
    sessionId: string;
    event: string;
}

export interface PasswordStepUpInput {
    userId: number;
    sessionId: string;
    password: unknown;
}

/**
 * Short-lived, session-bound re-authentication grants used by elevated RPCs.
 * Grants are issued after a WebAuthn passkey assertion (or current-password
 * verification for password-only accounts), stored as SHA-256 digests, and are
 * bound to the issuing browser session, user and auth_version. They may be
 * reused for multiple actions until expiry, but cannot be replayed from another
 * session or account and are revoked when the socket closes or sessions reset.
 */
export class StepUpService {
    private grants = new Map<string, IssuedStepUpEntry>();

    constructor(
        private users: UserRepository,
        private credentials: WebAuthnCredentialRepository,
        private now: () => Date = () => new Date(),
        private maxGrants: number = MAX_GRANTS,
    ) {}

    private nowMs(): number {
        return this.now().getTime();
    }

    private hashToken(token: string): string {
        return createHash("sha256").update(token, "utf8").digest("hex");
    }

    private prune(now: number): void {
        for (const [key, entry] of this.grants) {
            if (entry.expiresAt <= now) {
                this.grants.delete(key);
            }
        }
        while (this.grants.size > this.maxGrants) {
            const oldest = this.grants.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.grants.delete(oldest);
        }
    }

    /** Methods that can satisfy step-up for the user: passkeys first, password only without passkeys. */
    methodsForUser(userId: number): StepUpMethod[] {
        const user = this.users.findByIdActive(userId);
        if (!user) {
            return [];
        }
        if (this.credentials.countByUser(user.id) > 0) {
            return ["passkey"];
        }
        if (user.password && user.password_login_enabled === 1) {
            return ["password"];
        }
        return [];
    }

    issueGrant(input: { userId: number; sessionId: string; method: StepUpMethod }): StepUpGrantResult {
        const user = this.users.findByIdActive(input.userId);
        if (!user) {
            throw new Error("This account is not available.");
        }
        if (typeof input.sessionId !== "string" || input.sessionId.length === 0) {
            throw new Error("The session is not available.");
        }
        const now = this.nowMs();
        this.prune(now);
        const token = randomBytes(STEP_UP_TOKEN_BYTES).toString("base64url");
        const expiresAt = now + STEP_UP_GRANT_TTL_MS;
        this.grants.set(this.hashToken(token), {
            userId: user.id,
            sessionId: input.sessionId,
            authVersion: user.auth_version,
            method: input.method,
            expiresAt,
        });
        this.prune(now);
        log.info("stepup", `Step-up grant issued for user ${user.id} via ${input.method}`);
        return {
            stepUpToken: token,
            expiresAt: new Date(expiresAt).toISOString(),
            method: input.method,
        };
    }

    /**
     * Validate a grant for an action without consuming it. Returns the grant entry
     * or throws StepUpRequiredError with the methods the user can use to re-auth.
     */
    requireGrant(input: GrantLookupInput): IssuedStepUpEntry {
        const entry = this.lookupValidGrant(input);
        if (!entry) {
            log.warn("stepup", `Step-up required for ${input.event} by user ${input.userId}`);
            throw new StepUpRequiredError(this.methodsForUser(input.userId));
        }
        log.info("stepup", `Step-up grant used for ${input.event} by user ${input.userId} via ${entry.method}`);
        return entry;
    }

    /**
     * Validate and consume a one-time grant (used for sensitive passkey management
     * operations, which keep their previous single-use semantics).
     */
    consumeGrant(input: GrantLookupInput): IssuedStepUpEntry | null {
        const entry = this.lookupValidGrant(input);
        if (!entry) {
            return null;
        }
        const key = typeof input.token === "string" ? this.hashToken(input.token) : "";
        if (key) {
            this.grants.delete(key);
        }
        log.info("stepup", `Step-up grant consumed for ${input.event} by user ${input.userId} via ${entry.method}`);
        return entry;
    }

    private lookupValidGrant(input: GrantLookupInput): IssuedStepUpEntry | null {
        const now = this.nowMs();
        this.prune(now);
        if (typeof input.token !== "string" || input.token.length < 20 || input.token.length > 512) {
            return null;
        }
        const key = this.hashToken(input.token);
        const entry = this.grants.get(key);
        if (!entry) {
            return null;
        }
        if (entry.expiresAt <= now) {
            this.grants.delete(key);
            return null;
        }
        if (entry.userId !== input.userId || entry.sessionId !== input.sessionId) {
            log.warn("stepup", `Step-up grant rejected for ${input.event}: session/user mismatch`);
            return null;
        }
        const user = this.users.findByIdActive(input.userId);
        if (!user) {
            this.grants.delete(key);
            return null;
        }
        // Grants are bound to the auth_version at issue time: password resets,
        // credential changes and session resets invalidate them immediately.
        if (entry.authVersion !== user.auth_version) {
            this.grants.delete(key);
            return null;
        }
        return entry;
    }

    /**
     * Password fallback for accounts without passkeys. Accounts with at least one
     * passkey must use a passkey assertion instead.
     */
    completePasswordStepUp(input: PasswordStepUpInput): StepUpGrantResult {
        const methods = this.methodsForUser(input.userId);
        if (!methods.includes("password")) {
            log.warn("stepup", `Password step-up rejected for user ${input.userId}`);
            throw new Error("Use a passkey to confirm your identity.");
        }
        const user = this.users.findByIdActive(input.userId);
        if (!user || !user.password) {
            throw new Error("This account is not available.");
        }
        if (typeof input.password !== "string" || !verifyPassword(input.password, user.password)) {
            log.warn("stepup", `Password step-up failed for user ${input.userId}`);
            throw new Error("Incorrect current password");
        }
        return this.issueGrant({ userId: user.id, sessionId: input.sessionId, method: "password" });
    }

    revokeSession(sessionId: string): void {
        for (const [key, entry] of this.grants) {
            if (entry.sessionId === sessionId) {
                this.grants.delete(key);
            }
        }
    }

    revokeUser(userId: number): void {
        for (const [key, entry] of this.grants) {
            if (entry.userId === userId) {
                this.grants.delete(key);
            }
        }
    }

    revokeAll(): void {
        this.grants.clear();
    }

    get size(): number {
        return this.grants.size;
    }
}
