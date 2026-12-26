import { reactive } from "vue";
import { jwtDecode } from "jwt-decode";
import { connection, connectSocket, emitTopAck, initSocket, onEvent, resetSocket } from "../lib/socket";
import type { BaseRes, LoginByTokenRes, LoginRes } from "../lib/types";
import { resetAgents } from "./agents";
import { resetStacks } from "./stacks";

interface JwtPayload {
    username?: string;
}

export interface SessionState {
    loggedIn: boolean;
    token: string | null;
    username: string | null;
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

function applyLoggedIn(token: string, username: string | null): void {
    clearAutoLoginTimer();
    session.loggedIn = true;
    session.token = token;
    session.username = username;
    session.needsSetup = false;
    session.allowLoginDialog = false;
    setError(null);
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
        applyLoggedIn(token, readUsername(token));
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
        applyLoggedIn(res.token, readUsername(res.token) ?? username);
    } else if (!res.ok) {
        if (res.msg) {
            setError(res.msg, res.msgi18n === true);
        } else {
            setError("authIncorrectCreds", true);
        }
    }
    return res;
}

/** Log out: clear the token, reset app state and force an unauthenticated reconnect. */
export function logout(): void {
    removeToken();
    clearAutoLoginTimer();
    session.loggedIn = false;
    session.token = null;
    session.username = null;
    session.processing = false;
    session.allowLoginDialog = true;
    setError(null);
    resetStacks();
    resetAgents();
    // There is no backend logout handler: a fresh socket handshake drops the old auth state.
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
    });
    onEvent("setup", () => {
        clearAutoLoginTimer();
        removeToken();
        session.needsSetup = true;
        session.loggedIn = false;
        session.token = null;
        session.username = null;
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
