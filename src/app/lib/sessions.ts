import { emitTopAck } from "./socket";
import { withStepUpAwareTimeout } from "./step-up-timeout";
import type { AuthSessionInfo, BaseRes, ListSessionsOptions, RevokeSessionRes, SessionListRes } from "./types";

export const SESSION_REQUEST_TIMEOUT_MS = 15000;
/** Server logout is best-effort during sign-out; never block the UI for long. */
export const LOGOUT_REQUEST_TIMEOUT_MS = 2500;

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave the UI spinning forever. */
function withTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs: number = SESSION_REQUEST_TIMEOUT_MS): Promise<T> {
    return withStepUpAwareTimeout(request, {
        timeoutMs,
        onTimeout: () => timeoutResult<T>("sessions.errors.timeout"),
        onError: () => timeoutResult<T>("sessions.errors.generic"),
    });
}

/** List sessions (own by default; admins may request all users or a specific user). */
export function listSessions(options: ListSessionsOptions = {}): Promise<SessionListRes> {
    const payload: ListSessionsOptions = {};
    if (options.all !== undefined) {
        payload.all = options.all;
    }
    if (options.userId !== undefined) {
        payload.userId = options.userId;
    }
    if (options.includeRevoked !== undefined) {
        payload.includeRevoked = options.includeRevoked;
    }
    return withTimeout(emitTopAck<SessionListRes>("listSessions", payload));
}

/** Revoke one session (self-service; another user's session requires admin + step-up). */
export function revokeSession(id: string): Promise<RevokeSessionRes> {
    return withTimeout(emitTopAck<RevokeSessionRes>("revokeSession", id));
}

/** Revoke the current session on the server before the client drops local auth state. */
export function logoutSession(): Promise<BaseRes> {
    return withTimeout(emitTopAck<BaseRes>("logout"), LOGOUT_REQUEST_TIMEOUT_MS);
}

/** Whether an ISO-ish expiry timestamp is in the past. Invalid dates are not treated as expired. */
export function isSessionExpired(expiresAt: string, now: number = Date.now()): boolean {
    const time = Date.parse(expiresAt);
    return Number.isFinite(time) && time <= now;
}

/** Whether the server marks a session active and its expiry has not passed. */
export function isSessionActive(session: Pick<AuthSessionInfo, "active" | "revokedAt" | "expiresAt">, now: number = Date.now()): boolean {
    return session.active && session.revokedAt === null && !isSessionExpired(session.expiresAt, now);
}

/** Current session first, then newest first; deterministic fallback on id. */
export function sortSessions(sessions: readonly AuthSessionInfo[]): AuthSessionInfo[] {
    return [...sessions].sort((a, b) => {
        if (a.current !== b.current) {
            return a.current ? -1 : 1;
        }
        const createdA = Date.parse(a.createdAt);
        const createdB = Date.parse(b.createdAt);
        const diff = (Number.isFinite(createdB) ? createdB : 0) - (Number.isFinite(createdA) ? createdA : 0);
        if (diff !== 0) {
            return diff;
        }
        return a.id.localeCompare(b.id);
    });
}

/** Active sessions other than the current device, suitable for "revoke other sessions". */
export function revocableOtherSessions(sessions: readonly AuthSessionInfo[], now: number = Date.now()): AuthSessionInfo[] {
    return sessions.filter((session) => !session.current && isSessionActive(session, now));
}
