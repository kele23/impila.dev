import { reactive } from "vue";
import { jwtDecode } from "jwt-decode";
import { connection, connectSocket, emitTopAck, initSocket, onEvent, resetSocket } from "../lib/socket";
import { logoutSession } from "../lib/sessions";
import { clearStepUpGrant } from "../lib/step-up";
import type { BaseRes, LoginByTokenRes, LoginRes, SessionUser, UserRole } from "../lib/types";
import { getCurrentUser, readInviteTokenFromLocation } from "../lib/users";
import { resetNodes } from "./nodes";
import { resetStacks } from "./stacks";

interface JwtPayload {
    username?: string;
}

export interface SessionState {
    loggedIn: boolean;
    token: string | null;
    username: string | null;
    role: UserRole | null;
    inviteToken: string | null;
    needsSetup: boolean;
    allowLoginDialog: boolean;
    remember: boolean;
    processing: boolean;
    error: string | null;
    errorI18n: boolean;
}

export const session = reactive<SessionState>({
    loggedIn: false,
    token: null,
    username: null,
    role: null,
    inviteToken: readInviteTokenFromLocation(),
    needsSetup: false,
    allowLoginDialog: false,
    remember: localStorage.remember !== "0",
    processing: false,
    error: null,
    errorI18n: false,
});

const AUTO_LOGIN_TOKEN = "autoLogin";
const CONNECTION_ERROR_MSG = "Cannot connect to the socket server.";

let autoLoginTimer: ReturnType<typeof setTimeout> | null = null;
let initialized = false;

function storage(): Storage {
    return session.remember ? localStorage : sessionStorage;
}

function removeToken(): void {
    localStorage.removeItem("token");
    sessionStorage.removeItem("token");
}

function clearAutoLoginTimer(): void {
    if (autoLoginTimer !== null) {
        clearTimeout(autoLoginTimer);
        autoLoginTimer = null;
    }
}

function setError(msg: string | null, i18n = false): void {
    session.error = msg;
    session.errorI18n = i18n;
}

function readUsername(token: string): string | null {
    try {
        const payload = jwtDecode<JwtPayload>(token);
        return payload.username ?? null;
    } catch {
        return null;
    }
}

export function setRemember(value: boolean): void {
    session.remember = value;
    localStorage.remember = value ? "1" : "0";
}

export function clearError(): void {
    setError(null);
}

function applyLoggedIn(token: string, username: string | null, role: UserRole | null = null): void {
    clearAutoLoginTimer();
    session.loggedIn = true;
    session.token = token;
    session.username = username;
    session.role = role;
    session.needsSetup = false;
    session.allowLoginDialog = false;
    setError(null);
}

/** Re-read the current user (role included) for sessions that had no login reply, e.g. autoLogin. */
export async function refreshCurrentUser(): Promise<void> {
    if (!connection.connected || !session.loggedIn) {
        return;
    }
    const res = await getCurrentUser();
    if (res.ok && res.user) {
        session.username = res.user.username;
        session.role = res.user.role;
    }
}

/** Finish a login whose RPC already returned a JWT and user (passkey or recovery code). */
export function completeLogin(token: string, user?: SessionUser | null): void {
    storage().token = token;
    applyLoggedIn(token, user?.username ?? readUsername(token), user?.role ?? null);
}

/** Replace the stored JWT after an action bumps auth_version (first passkey, passkey removal). */
export function updateSessionToken(token: string): void {
    storage().token = token;
    session.token = token;
}

/** Drop the invite query parameter so reloads or logouts do not reopen the invite page. */
export function clearInviteToken(): void {
    session.inviteToken = null;
    if (typeof window === "undefined") {
        return;
    }
    try {
        const url = new URL(window.location.href);
        url.searchParams.delete("invite");
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch {
        // ignore malformed history URLs
    }
}

/** Log in with a stored token (called on every socket connect). */
export async function loginByToken(token: string): Promise<LoginByTokenRes> {
    if (!connection.connected) {
        return {
            ok: false,
            msg: CONNECTION_ERROR_MSG,
            msgi18n: true,
        };
    }
    const res = await emitTopAck<LoginByTokenRes>("loginByToken", token);
    if (res.ok) {
        applyLoggedIn(token, res.user?.username ?? readUsername(token), res.user?.role ?? null);
    } else {
        removeToken();
        clearAutoLoginTimer();
        session.token = null;
        session.loggedIn = false;
        session.username = null;
        session.allowLoginDialog = true;
        // There is no user-facing message for an expired token; the login form is the signal.
        setError(null);
    }
    return res;
}

function handleConnect(): void {
    if (session.needsSetup) {
        return;
    }
    const token = storage().token;
    if (token) {
        if (token !== AUTO_LOGIN_TOKEN) {
            void loginByToken(token);
        } else {
            // The server emits autoLogin right after connect when auth is disabled.
            clearAutoLoginTimer();
            autoLoginTimer = setTimeout(() => {
                autoLoginTimer = null;
                if (!session.loggedIn && !session.needsSetup) {
                    removeToken();
                    session.token = null;
                    session.allowLoginDialog = true;
                }
            }, 5000);
        }
    } else if (!session.loggedIn) {
        session.allowLoginDialog = true;
    }
}

/** Log in with username/password. `remember` selects localStorage vs sessionStorage. */
export async function login(username: string, password: string, remember: boolean): Promise<LoginRes> {
    if (!connection.connected) {
        setError(CONNECTION_ERROR_MSG, true);
        return {
            ok: false,
            msg: CONNECTION_ERROR_MSG,
            msgi18n: true,
        };
    }
    session.processing = true;
    setError(null);
    setRemember(remember);
    const res = await emitTopAck<LoginRes>("login", {
        username,
        password,
        token: "",
    });
    session.processing = false;
    if (res.tokenRequired) {
        setError("auth.twoFactorUnsupported", true);
        return res;
    }
    if (res.ok && res.token) {
        storage().token = res.token;
        applyLoggedIn(res.token, res.user?.username ?? readUsername(res.token) ?? username, res.user?.role ?? null);
    } else if (!res.ok) {
        if (res.msg) {
            setError(res.msg, res.msgi18n === true);
        } else {
            setError("authIncorrectCreds", true);
        }
    }
    return res;
}

/** Log out: best-effort server revocation, then clear state and reconnect unauthenticated. */
export async function logout(): Promise<void> {
    if (connection.connected && session.loggedIn && session.token && session.token !== AUTO_LOGIN_TOKEN) {
        try {
            await logoutSession();
        } catch {
            // Best effort: a server-side failure must not block the local sign-out.
        }
    }
    clearStepUpGrant();
    removeToken();
    clearAutoLoginTimer();
    session.loggedIn = false;
    session.token = null;
    session.username = null;
    session.role = null;
    session.processing = false;
    session.allowLoginDialog = true;
    setError(null);
    resetStacks();
    resetNodes();
    resetSocket();
}

/** First-run setup; on success the user is logged in with the new credentials. */
export async function setup(username: string, password: string, remember = false): Promise<BaseRes> {
    if (!connection.connected) {
        setError(CONNECTION_ERROR_MSG, true);
        return {
            ok: false,
            msg: CONNECTION_ERROR_MSG,
            msgi18n: true,
        };
    }
    session.processing = true;
    setError(null);
    const res = await emitTopAck<BaseRes>("setup", username, password);
    if (!res.ok) {
        session.processing = false;
        if (res.msg) {
            setError(res.msg, res.msgi18n === true);
        }
        return res;
    }
    session.needsSetup = false;
    const loginRes = await login(username, password, remember);
    session.processing = false;
    return loginRes;
}

/** Wire auth pushes and start the socket connection. Call after the other stores register listeners. */
export function initSession(): void {
    if (initialized) {
        return;
    }
    initialized = true;

    onEvent("connect", () => {
        handleConnect();
    });
    onEvent("connect_error", () => {
        if (!session.loggedIn && !session.needsSetup) {
            session.allowLoginDialog = true;
        }
    });
    onEvent("autoLogin", () => {
        clearAutoLoginTimer();
        storage().token = AUTO_LOGIN_TOKEN;
        applyLoggedIn(AUTO_LOGIN_TOKEN, null);
        void refreshCurrentUser();
    });
    onEvent("setup", () => {
        clearAutoLoginTimer();
        removeToken();
        session.needsSetup = true;
        session.loggedIn = false;
        session.token = null;
        session.username = null;
        session.role = null;
        session.allowLoginDialog = false;
        setError(null);
    });

    initSocket();
    connectSocket();

    // If the backend is unreachable for a long time, still render the login screen.
    setTimeout(() => {
        if (!connection.connected && !session.loggedIn && !session.needsSetup && !session.allowLoginDialog) {
            session.allowLoginDialog = true;
        }
    }, 3000);
}
