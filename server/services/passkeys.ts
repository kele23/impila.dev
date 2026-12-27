import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
    type AuthenticationResponseJSON,
    type PublicKeyCredentialCreationOptionsJSON,
    type PublicKeyCredentialRequestOptionsJSON,
    type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type {
    RecoveryCodeRepository,
    UserRepository,
    UserRow,
    WebAuthnCredentialRepository,
    WebAuthnCredentialRow,
} from "../db/repositories";
import { log } from "../log";
import { verifyPassword } from "../password-hash";

export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const PASSKEY_STEP_UP_TTL_MS = 5 * 60 * 1000;
export const RECOVERY_CODE_COUNT = 8;
export const RECOVERY_CODE_LENGTH = 12;
export const MAX_PASSKEYS_PER_USER = 20;
export const INVALID_RECOVERY_CODE_MESSAGE = "Invalid username or recovery code.";

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_CHALLENGES = 5000;
const MAX_STEP_UPS = 5000;
const DEFAULT_RP_NAME = "impila";

export interface PasskeyConfig {
    origin: string;
    rpID: string;
    rpName: string;
}

export interface PasskeyInfo {
    id: number;
    label: string;
    createdAt: string;
    lastUsedAt: string | null;
}

export interface PasskeyStatus {
    passkeys: PasskeyInfo[];
    passwordLoginEnabled: boolean;
    hasPassword: boolean;
    recoveryCodesRemaining: number;
}

export interface RegistrationStartResult {
    flowId: string;
    options: PublicKeyCredentialCreationOptionsJSON;
}

export interface RegistrationFinishResult {
    credential: PasskeyInfo;
    recoveryCodes: string[] | null;
    firstPasskey: boolean;
    user: UserRow;
}

export interface AuthenticationStartResult {
    flowId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
}

export interface StepUpResult {
    stepUpToken: string;
    expiresAt: string;
}

export interface SensitiveActionInput {
    currentPassword?: unknown;
    stepUpToken?: unknown;
    recoveryBypass?: boolean;
}

export interface RegistrationInput extends SensitiveActionInput {
    label?: unknown;
}

interface ChallengeEntry {
    type: "registration" | "authentication" | "step-up";
    challenge: string;
    expiresAt: number;
    userId?: number;
    label?: string;
}

interface StepUpEntry {
    userId: number;
    expiresAt: number;
}

const originsByEnv = (raw: string | undefined): string[] => {
    if (!raw) {
        return [];
    }
    return raw
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
        .map((value) => {
            try {
                return normalizeOrigin(value);
            } catch {
                throw new Error("IMPILA_WEBAUTHN_ORIGINS contains an invalid origin.");
            }
        });
};

function normalizeOrigin(value: string): string {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Unsupported origin protocol");
    }
    return url.origin;
}

/**
 * Resolve the Relying Party for the current browser origin. Allowed origins come
 * from IMPILA_WEBAUTHN_ORIGINS when set; otherwise the same-origin WebSocket
 * session origin is used. IMPILA_WEBAUTHN_RP_ID defaults to the origin hostname.
 */
export function resolvePasskeyConfig(requestOrigin: string | undefined, env: NodeJS.ProcessEnv = process.env): PasskeyConfig {
    const allowedOrigins = originsByEnv(env.IMPILA_WEBAUTHN_ORIGINS);
    let origin: string;
    if (requestOrigin) {
        try {
            origin = normalizeOrigin(requestOrigin);
        } catch {
            throw new Error("Invalid request origin for passkeys.");
        }
    } else if (allowedOrigins.length > 0) {
        origin = allowedOrigins[0];
    } else {
        throw new Error("Unable to determine the origin for passkeys.");
    }
    if (allowedOrigins.length > 0 && !allowedOrigins.includes(origin)) {
        throw new Error("This origin is not allowed for passkeys.");
    }
    const hostname = new URL(origin).hostname;
    const configuredRpID = env.IMPILA_WEBAUTHN_RP_ID?.trim();
    const rpID = configuredRpID || hostname;
    if (hostname !== rpID && !hostname.endsWith("." + rpID)) {
        throw new Error("The passkey RP ID is not valid for this origin.");
    }
    return {
        origin,
        rpID,
        rpName: env.IMPILA_WEBAUTHN_RP_NAME?.trim() || DEFAULT_RP_NAME,
    };
}

export function normalizeRecoveryCode(value: string): string {
    return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(value: string): string {
    return createHash("sha256").update(normalizeRecoveryCode(value), "utf8").digest("hex");
}

function generateRecoveryCode(): string {
    const bytes = randomBytes(RECOVERY_CODE_LENGTH);
    let raw = "";
    for (let i = 0; i < RECOVERY_CODE_LENGTH; i++) {
        raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
    }
    return raw.slice(0, 4) + "-" + raw.slice(4, 8) + "-" + raw.slice(8, 12);
}

function parseTransports(raw: string | null): string[] | undefined {
    if (!raw) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
            return parsed as string[];
        }
    } catch {
        // ignore malformed legacy rows
    }
    return undefined;
}

function toPasskeyInfo(row: WebAuthnCredentialRow): PasskeyInfo {
    return {
        id: row.id,
        label: row.label,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class PasskeyService {
    private challenges = new Map<string, ChallengeEntry>();
    private stepUps = new Map<string, StepUpEntry>();

    constructor(
        private users: UserRepository,
        private credentials: WebAuthnCredentialRepository,
        private recoveryCodes: RecoveryCodeRepository,
        private now: () => Date = () => new Date(),
    ) {}

    private nowMs(): number {
        return this.now().getTime();
    }

    private nowIso(): string {
        return this.now().toISOString();
    }

    private requireActiveUser(userId: number): UserRow {
        const user = this.users.findByIdActive(userId);
        if (!user) {
            throw new Error("This account is not available.");
        }
        return user;
    }

    private prune(now: number): void {
        for (const [flowId, entry] of this.challenges) {
            if (entry.expiresAt <= now) {
                this.challenges.delete(flowId);
            }
        }
        for (const [token, entry] of this.stepUps) {
            if (entry.expiresAt <= now) {
                this.stepUps.delete(token);
            }
        }
        while (this.challenges.size > MAX_CHALLENGES) {
            const oldest = this.challenges.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.challenges.delete(oldest);
        }
        while (this.stepUps.size > MAX_STEP_UPS) {
            const oldest = this.stepUps.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.stepUps.delete(oldest);
        }
    }

    private storeChallenge(entry: ChallengeEntry): string {
        this.prune(this.nowMs());
        const flowId = randomBytes(24).toString("base64url");
        this.challenges.set(flowId, entry);
        return flowId;
    }

    private takeChallenge(flowId: unknown, type: ChallengeEntry["type"]): ChallengeEntry {
        if (typeof flowId !== "string" || flowId.length < 10) {
            throw new Error("The passkey request is invalid. Please try again.");
        }
        const entry = this.challenges.get(flowId);
        this.challenges.delete(flowId);
        if (!entry || entry.type !== type || entry.expiresAt <= this.nowMs()) {
            throw new Error("The passkey request expired. Please try again.");
        }
        return entry;
    }

    private storeStepUp(userId: number): StepUpResult {
        this.prune(this.nowMs());
        const stepUpToken = randomBytes(32).toString("base64url");
        const expiresAt = this.nowMs() + PASSKEY_STEP_UP_TTL_MS;
        this.stepUps.set(stepUpToken, { userId, expiresAt });
        return { stepUpToken, expiresAt: new Date(expiresAt).toISOString() };
    }

    private consumeStepUp(token: unknown, userId: number): void {
        if (typeof token !== "string" || token.length < 10) {
            throw new Error("Re-authenticate with an existing passkey to continue.");
        }
        const entry = this.stepUps.get(token);
        this.stepUps.delete(token);
        if (!entry || entry.userId !== userId || entry.expiresAt <= this.nowMs()) {
            throw new Error("Re-authentication expired. Please try again.");
        }
    }

    private assertSensitiveAuthorization(user: UserRow, input: SensitiveActionInput): void {
        const currentPassword = typeof input.currentPassword === "string" ? input.currentPassword : "";
        if (currentPassword.length > 0) {
            if (!user.password || !verifyPassword(currentPassword, user.password)) {
                throw new Error("Incorrect current password");
            }
            return;
        }
        if (user.password_login_enabled === 1 && user.password) {
            throw new Error("Current password is required to manage passkeys.");
        }
        if (input.recoveryBypass === true) {
            return;
        }
        if (typeof input.stepUpToken === "string" && input.stepUpToken.length > 0) {
            this.consumeStepUp(input.stepUpToken, user.id);
            return;
        }
        if (this.credentials.countByUser(user.id) === 0) {
            return;
        }
        throw new Error("Re-authenticate with an existing passkey to continue.");
    }

    private validateLabel(value: unknown, fallback: string): string {
        if (value === undefined || value === null) {
            return fallback;
        }
        if (typeof value !== "string") {
            throw new Error("Passkey label must be a string.");
        }
        const label = value.trim();
        if (label.length === 0) {
            return fallback;
        }
        if (label.length > 100) {
            throw new Error("Passkey label must be 100 characters or fewer.");
        }
        return label;
    }

    private async verifyAssertion(
        row: WebAuthnCredentialRow,
        response: AuthenticationResponseJSON,
        challenge: string,
        config: PasskeyConfig,
    ): Promise<number> {
        const verification = await verifyAuthenticationResponse({
            response,
            expectedChallenge: challenge,
            expectedOrigin: config.origin,
            expectedRPID: config.rpID,
            requireUserVerification: true,
            credential: {
                id: row.credential_id,
                publicKey: isoBase64URL.toBuffer(row.public_key),
                counter: row.counter,
                transports: parseTransports(row.transports),
            },
        });
        if (!verification.verified) {
            throw new Error("Passkey verification failed.");
        }
        const newCounter = verification.authenticationInfo.newCounter;
        if (row.counter > 0 && newCounter <= row.counter) {
            log.warn("passkey", `Signature counter did not advance for credential ${row.id}`);
            throw new Error("Passkey verification failed.");
        }
        return newCounter;
    }

    private createRecoveryCodes(userId: number): string[] {
        this.recoveryCodes.deleteByUser(userId);
        const codes: string[] = [];
        const hashes: string[] = [];
        for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
            const code = generateRecoveryCode();
            codes.push(code);
            hashes.push(hashRecoveryCode(code));
        }
        this.recoveryCodes.insertMany(userId, hashes, this.nowIso());
        return codes;
    }

    getStatus(userId: number): PasskeyStatus {
        const user = this.requireActiveUser(userId);
        const passkeys = this.credentials.findByUser(user.id).map(toPasskeyInfo);
        return {
            passkeys,
            passwordLoginEnabled: user.password_login_enabled === 1 && user.password !== null,
            hasPassword: user.password !== null,
            recoveryCodesRemaining: this.recoveryCodes.countUnused(user.id),
        };
    }

    async startRegistration(userId: number, input: RegistrationInput, requestOrigin: string | undefined): Promise<RegistrationStartResult> {
        const user = this.requireActiveUser(userId);
        const existing = this.credentials.findByUser(user.id);
        if (existing.length >= MAX_PASSKEYS_PER_USER) {
            throw new Error("You have reached the passkey limit.");
        }
        this.assertSensitiveAuthorization(user, input);
        const config = resolvePasskeyConfig(requestOrigin);
        const label = this.validateLabel(input.label, "Passkey " + (existing.length + 1));
        const options = await generateRegistrationOptions({
            rpName: config.rpName,
            rpID: config.rpID,
            userName: user.username,
            userDisplayName: user.username,
            userID: new TextEncoder().encode(String(user.id)),
            attestationType: "none",
            excludeCredentials: existing.map((row) => ({
                id: row.credential_id,
                transports: parseTransports(row.transports),
            })),
            authenticatorSelection: {
                residentKey: "preferred",
                userVerification: "required",
            },
            timeout: PASSKEY_CHALLENGE_TTL_MS,
        });
        const flowId = this.storeChallenge({
            type: "registration",
            challenge: options.challenge,
            expiresAt: this.nowMs() + PASSKEY_CHALLENGE_TTL_MS,
            userId: user.id,
            label,
        });
        return { flowId, options };
    }

    async finishRegistration(
        flowId: unknown,
        rawResponse: unknown,
        requestOrigin: string | undefined,
        expectedUserId?: number,
    ): Promise<RegistrationFinishResult> {
        if (!isRecord(rawResponse)) {
            throw new Error("Invalid passkey response.");
        }
        const entry = this.takeChallenge(flowId, "registration");
        if (expectedUserId !== undefined && entry.userId !== expectedUserId) {
            throw new Error("The passkey request is invalid. Please try again.");
        }
        const user = this.requireActiveUser(entry.userId as number);
        const config = resolvePasskeyConfig(requestOrigin);
        const verification = await verifyRegistrationResponse({
            response: rawResponse as unknown as RegistrationResponseJSON,
            expectedChallenge: entry.challenge,
            expectedOrigin: config.origin,
            expectedRPID: config.rpID,
            requireUserVerification: true,
        });
        if (!verification.verified || !verification.registrationInfo) {
            throw new Error("Passkey registration could not be verified.");
        }
        const info = verification.registrationInfo;
        const credential = info.credential;
        if (this.credentials.findByCredentialId(credential.id)) {
            throw new Error("This passkey is already registered.");
        }
        const transports = credential.transports ?? (rawResponse as { response?: { transports?: string[] } }).response?.transports;
        const firstPasskey = this.credentials.countByUser(user.id) === 0;
        const row = this.credentials.insert({
            userId: user.id,
            credentialId: credential.id,
            publicKey: isoBase64URL.fromBuffer(credential.publicKey),
            counter: credential.counter,
            transports: transports ? JSON.stringify(transports) : null,
            aaguid: info.aaguid ?? null,
            label: entry.label ?? "Passkey",
            createdAt: this.nowIso(),
        });
        let recoveryCodes: string[] | null = null;
        if (firstPasskey) {
            this.users.setPasswordLoginEnabled(user.id, false);
            this.users.bumpAuthVersion(user.id);
            recoveryCodes = this.createRecoveryCodes(user.id);
        }
        const freshUser = this.users.findById(user.id) as UserRow;
        return {
            credential: toPasskeyInfo(row),
            recoveryCodes,
            firstPasskey,
            user: freshUser,
        };
    }

    async startAuthentication(username: string | undefined, requestOrigin: string | undefined): Promise<AuthenticationStartResult> {
        const config = resolvePasskeyConfig(requestOrigin);
        const trimmed = typeof username === "string" ? username.trim() : "";
        let allowCredentials: { id: string; transports?: string[] }[] | undefined;
        if (trimmed.length > 0) {
            const user = this.users.findByUsernameActive(trimmed);
            const rows = user ? this.credentials.findByUser(user.id) : [];
            if (!user || rows.length === 0) {
                throw new Error("No passkeys are registered for this account.");
            }
            allowCredentials = rows.map((row) => ({
                id: row.credential_id,
                transports: parseTransports(row.transports),
            }));
        }
        const options = await generateAuthenticationOptions({
            rpID: config.rpID,
            allowCredentials,
            userVerification: "required",
            timeout: PASSKEY_CHALLENGE_TTL_MS,
        });
        const flowId = this.storeChallenge({
            type: "authentication",
            challenge: options.challenge,
            expiresAt: this.nowMs() + PASSKEY_CHALLENGE_TTL_MS,
        });
        return { flowId, options };
    }

    async finishAuthentication(flowId: unknown, rawResponse: unknown, requestOrigin: string | undefined): Promise<UserRow> {
        if (!isRecord(rawResponse) || typeof rawResponse.id !== "string") {
            throw new Error("Invalid passkey response.");
        }
        const entry = this.takeChallenge(flowId, "authentication");
        const config = resolvePasskeyConfig(requestOrigin);
        const row = this.credentials.findByCredentialId(rawResponse.id);
        if (!row) {
            throw new Error("Passkey not recognized.");
        }
        const user = this.users.findByIdActive(row.user_id);
        if (!user) {
            throw new Error("This account is not available.");
        }
        const newCounter = await this.verifyAssertion(row, rawResponse as unknown as AuthenticationResponseJSON, entry.challenge, config);
        this.credentials.updateUsage(row.id, newCounter, this.nowIso());
        return user;
    }

    async startStepUp(userId: number, requestOrigin: string | undefined): Promise<AuthenticationStartResult> {
        const user = this.requireActiveUser(userId);
        const rows = this.credentials.findByUser(user.id);
        if (rows.length === 0) {
            throw new Error("No passkeys are registered for this account.");
        }
        const config = resolvePasskeyConfig(requestOrigin);
        const options = await generateAuthenticationOptions({
            rpID: config.rpID,
            allowCredentials: rows.map((row) => ({
                id: row.credential_id,
                transports: parseTransports(row.transports),
            })),
            userVerification: "required",
            timeout: PASSKEY_CHALLENGE_TTL_MS,
        });
        const flowId = this.storeChallenge({
            type: "step-up",
            challenge: options.challenge,
            expiresAt: this.nowMs() + PASSKEY_CHALLENGE_TTL_MS,
            userId: user.id,
        });
        return { flowId, options };
    }

    async finishStepUp(
        flowId: unknown,
        rawResponse: unknown,
        requestOrigin: string | undefined,
        expectedUserId?: number,
    ): Promise<StepUpResult> {
        if (!isRecord(rawResponse) || typeof rawResponse.id !== "string") {
            throw new Error("Invalid passkey response.");
        }
        const entry = this.takeChallenge(flowId, "step-up");
        if (expectedUserId !== undefined && entry.userId !== expectedUserId) {
            throw new Error("The passkey request is invalid. Please try again.");
        }
        const user = this.requireActiveUser(entry.userId as number);
        const config = resolvePasskeyConfig(requestOrigin);
        const row = this.credentials.findByCredentialId(rawResponse.id);
        if (!row || row.user_id !== user.id) {
            throw new Error("Passkey not recognized.");
        }
        const newCounter = await this.verifyAssertion(row, rawResponse as unknown as AuthenticationResponseJSON, entry.challenge, config);
        this.credentials.updateUsage(row.id, newCounter, this.nowIso());
        return this.storeStepUp(user.id);
    }

    removePasskey(userId: number, credentialId: unknown, input: SensitiveActionInput): { user: UserRow; remaining: number } {
        const user = this.requireActiveUser(userId);
        if (typeof credentialId !== "number" || !Number.isInteger(credentialId) || credentialId <= 0) {
            throw new Error("Invalid passkey id");
        }
        const row = this.credentials.findById(credentialId);
        if (!row || row.user_id !== user.id) {
            throw new Error("Passkey not found.");
        }
        this.assertSensitiveAuthorization(user, input);
        this.credentials.deleteByIdForUser(row.id, user.id);
        const remaining = this.credentials.countByUser(user.id);
        if (remaining === 0) {
            this.recoveryCodes.deleteByUser(user.id);
            if (user.password) {
                this.users.setPasswordLoginEnabled(user.id, true);
            }
        }
        this.users.bumpAuthVersion(user.id);
        return { user: this.users.findById(user.id) as UserRow, remaining };
    }

    loginWithRecoveryCode(username: unknown, code: unknown): UserRow {
        if (typeof username !== "string" || typeof code !== "string") {
            throw new Error(INVALID_RECOVERY_CODE_MESSAGE);
        }
        const user = this.users.findByUsernameActive(username.trim());
        if (!user) {
            throw new Error(INVALID_RECOVERY_CODE_MESSAGE);
        }
        const normalized = normalizeRecoveryCode(code);
        if (normalized.length < 8) {
            throw new Error(INVALID_RECOVERY_CODE_MESSAGE);
        }
        const computed = Buffer.from(hashRecoveryCode(normalized), "hex");
        const rows = this.recoveryCodes.listUnusedByUser(user.id);
        let matchedId: number | null = null;
        for (const row of rows) {
            const stored = Buffer.from(row.code_hash, "hex");
            if (stored.length === computed.length && timingSafeEqual(stored, computed)) {
                matchedId = row.id;
                break;
            }
        }
        if (matchedId === null) {
            throw new Error(INVALID_RECOVERY_CODE_MESSAGE);
        }
        if (!this.recoveryCodes.markUsed(matchedId, this.nowIso())) {
            throw new Error(INVALID_RECOVERY_CODE_MESSAGE);
        }
        this.users.bumpAuthVersion(user.id);
        return this.users.findById(user.id) as UserRow;
    }
}
