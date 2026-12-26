import { reactive } from "vue";
import type { BaseRes } from "./types";

type Listener = (...args: unknown[]) => void;

export interface ConnectionState {
    connected: boolean;
    connecting: boolean;
    firstConnect: boolean;
    connectCount: number;
    error: string | null;
}

export const connection = reactive<ConnectionState>({
    connected: false,
    connecting: true,
    firstConnect: true,
    connectCount: 0,
    error: null,
});

const eventListeners = new Map<string, Set<Listener>>();
const agentListeners = new Map<string, Set<Listener>>();

let client: ClientSocket | null = null;
let ws: WebSocket | null = null;
let shouldConnect = false;
let nextId = 1;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsAbort: AbortController | null = null;

const pending = new Map<number, (args: unknown[]) => void>();

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 5000];

function addListener(registry: Map<string, Set<Listener>>, event: string, cb: Listener): () => void {
    let listeners = registry.get(event);
    if (!listeners) {
        listeners = new Set();
        registry.set(event, listeners);
    }
    listeners.add(cb);
    return () => {
        listeners?.delete(cb);
    };
}

function dispatch(registry: Map<string, Set<Listener>>, event: string, args: unknown[]): void {
    const listeners = registry.get(event);
    if (!listeners) {
        return;
    }
    for (const listener of Array.from(listeners)) {
        try {
            listener(...args);
        } catch (e) {
            console.error("Socket listener failed for event", event, e);
        }
    }
}

function getStorage(): Storage | null {
    return typeof localStorage !== "undefined" ? localStorage : null;
}

function isDevMode(): boolean {
    return Boolean(import.meta.env.DEV) || getStorage()?.dev === "dev";
}

/**
 * Accept http/https/ws/wss overrides for tests, treat the value as a base
 * origin and append /ws unless it already ends with /ws.
 */
function normalizeDevSocketUrl(raw: string): string {
    let url = raw.trim();
    if (url.startsWith("http://")) {
        url = "ws://" + url.slice("http://".length);
    } else if (url.startsWith("https://")) {
        url = "wss://" + url.slice("https://".length);
    } else if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
        const secure = typeof location !== "undefined" && location.protocol === "https:";
        url = (secure ? "wss://" : "ws://") + url;
    }
    url = url.replace(/\/+$/, "");
    if (!url.endsWith("/ws")) {
        url += "/ws";
    }
    return url;
}

/** Resolve the WebSocket endpoint. Same origin /ws in dev and production. */
export function resolveSocketUrl(): string {
    if (isDevMode()) {
        // Dev-only override so parallel verification harnesses can point at their own mock.
        const devSocketUrl = getStorage()?.devSocketUrl;
        if (devSocketUrl) {
            return normalizeDevSocketUrl(devSocketUrl);
        }
    }
    const secure = typeof location !== "undefined" && location.protocol === "https:";
    const host = typeof location !== "undefined" ? location.host : "localhost";
    return (secure ? "wss:" : "ws:") + "//" + host + "/ws";
}

function clearReconnectTimer(): void {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function detachSocketListeners(): void {
    wsAbort?.abort();
    wsAbort = null;
}

function sendFrame(frame: Record<string, unknown>): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        return false;
    }
    try {
        ws.send(JSON.stringify(frame));
        return true;
    } catch {
        return false;
    }
}

/**
 * Register an ack resolver. Events whose handler never acks (e.g. successful `terminalInput`) would
 * otherwise keep an entry forever, so stale entries are dropped after a while; the promise just
 * stays unresolved, matching the previous Socket.IO behaviour.
 */
function registerPending(id: number, handler: (ackArgs: unknown[]) => void): void {
    pending.set(id, handler);
    setTimeout(() => {
        if (pending.get(id) === handler) {
            pending.delete(id);
        }
    }, 60_000);
}

/** Pop a trailing callback argument (legacy Socket.IO style) and return it with the remaining args. */
function takeCallback(args: unknown[]): { args: unknown[]; callback: Listener | null } {
    const last = args[args.length - 1];
    if (typeof last === "function") {
        return {
            args: args.slice(0, -1),
            callback: last as Listener,
        };
    }
    return {
        args,
        callback: null,
    };
}

function handleFrame(data: unknown): void {
    if (typeof data !== "string") {
        return;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
    }
    const frame = parsed as Record<string, unknown>;
    const args = Array.isArray(frame.args) ? frame.args : [];

    if (frame.t === "ack") {
        if (typeof frame.id !== "number") {
            return;
        }
        const resolver = pending.get(frame.id);
        if (!resolver) {
            return;
        }
        pending.delete(frame.id);
        resolver(args);
        return;
    }

    if (frame.t === "event") {
        if (typeof frame.event === "string") {
            dispatch(eventListeners, frame.event, args);
        }
        return;
    }

    if (frame.t === "agentEvent") {
        if (typeof frame.event === "string") {
            dispatch(agentListeners, frame.event, args);
        }
    }
}

function scheduleReconnect(): void {
    if (!shouldConnect) {
        return;
    }
    clearReconnectTimer();
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!shouldConnect) {
            return;
        }
        connection.connecting = true;
        dispatch(eventListeners, "reconnect_attempt", []);
        openSocket();
    }, delay);
}

function openSocket(): void {
    if (typeof WebSocket === "undefined") {
        return;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
    }
    clearReconnectTimer();
    detachSocketListeners();

    const current = new WebSocket(resolveSocketUrl());
    ws = current;
    const abort = new AbortController();
    wsAbort = abort;
    const signal = abort.signal;

    current.addEventListener(
        "open",
        () => {
            if (ws !== current) {
                return;
            }
            connection.connected = true;
            connection.connecting = false;
            connection.firstConnect = false;
            connection.connectCount += 1;
            connection.error = null;
            reconnectAttempts = 0;
            dispatch(eventListeners, "connect", []);
        },
        { signal },
    );

    current.addEventListener(
        "message",
        (event) => {
            if (ws !== current) {
                return;
            }
            handleFrame(event.data);
        },
        { signal },
    );

    current.addEventListener(
        "error",
        () => {
            if (ws !== current) {
                return;
            }
            connection.connected = false;
            connection.connecting = false;
            connection.firstConnect = false;
            const error = new Error("Unable to connect to the WebSocket server");
            connection.error = error.message;
            dispatch(eventListeners, "connect_error", [error]);
        },
        { signal },
    );

    current.addEventListener(
        "close",
        () => {
            if (ws !== current) {
                return;
            }
            ws = null;
            detachSocketListeners();
            connection.connected = false;
            pending.clear();
            dispatch(eventListeners, "disconnect", []);
            if (shouldConnect) {
                scheduleReconnect();
            }
        },
        { signal },
    );
}

/** Create the singleton socket (without connecting) and wire the dispatcher. */
export function initSocket(): ClientSocket {
    if (client) {
        return client;
    }
    client = new ClientSocket();
    return client;
}

export function getSocket(): ClientSocket {
    return client ?? initSocket();
}

/** Start the initial connection. Call after listeners are registered. */
export function connectSocket(): void {
    getSocket();
    shouldConnect = true;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
    }
    clearReconnectTimer();
    openSocket();
}

/** Disconnect and reconnect so the next handshake is unauthenticated (used by logout). */
export function resetSocket(): void {
    getSocket();
    const wasConnected = connection.connected;
    const old = ws;
    ws = null;
    clearReconnectTimer();
    pending.clear();

    if (old) {
        detachSocketListeners();
        try {
            old.close(1000, "reset");
        } catch {
            // ignore
        }
    }

    if (wasConnected) {
        connection.connected = false;
        dispatch(eventListeners, "disconnect", []);
    }

    connection.connecting = true;
    connection.error = null;
    reconnectAttempts = 0;
    shouldConnect = true;
    openSocket();
}

function closeWithoutReconnect(): void {
    shouldConnect = false;
    clearReconnectTimer();
    const wasConnected = connection.connected;
    const old = ws;
    ws = null;
    pending.clear();

    if (old) {
        detachSocketListeners();
        try {
            old.close(1000, "disconnect");
        } catch {
            // ignore
        }
    }

    if (wasConnected) {
        connection.connected = false;
        dispatch(eventListeners, "disconnect", []);
    }
    connection.connecting = false;
}

class ClientSocket {
    get connected(): boolean {
        return connection.connected;
    }

    connect(): void {
        connectSocket();
    }

    disconnect(): void {
        closeWithoutReconnect();
    }

    emit(event: string, ...args: unknown[]): void {
        emitTop(event, ...args);
    }
}

/** Listen to a top-level server push or a connection lifecycle event ("connect", "disconnect", ...). */
export function onEvent(event: string, cb: Listener): () => void {
    return addListener(eventListeners, event, cb);
}

/** Listen to an agent-wrapped server push ("stackList", "terminalWrite", ...). */
export function onAgentEvent(event: string, cb: Listener): () => void {
    return addListener(agentListeners, event, cb);
}

/** Raw top-level emit. An optional trailing callback receives the ack args (legacy Socket.IO style). */
export function emitTop(event: string, ...args: unknown[]): void {
    getSocket();
    const id = nextId++;
    const { args: payload, callback } = takeCallback(args);
    if (callback) {
        registerPending(id, (ackArgs) => callback(...ackArgs));
    }
    sendFrame({
        t: "call",
        id,
        event,
        args: payload,
    });
}

/** Top-level emit with an ack, resolved as a promise. */
export function emitTopAck<T extends BaseRes = BaseRes>(event: string, ...args: unknown[]): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve) => {
        registerPending(id, (ackArgs: unknown[]) => {
            resolve(ackArgs[0] as T);
        });
        sendFrame({
            t: "call",
            id,
            event,
            args,
        });
    });
}

/**
 * Agent wrapper matching the backend contract: agent(endpoint, event, ...args). An optional trailing
 * callback receives the ack args (legacy Socket.IO style); use agentAck for a typed promise.
 */
export function agent(endpoint: string, event: string, ...args: unknown[]): void {
    getSocket();
    const id = nextId++;
    const { args: payload, callback } = takeCallback(args);
    if (callback) {
        registerPending(id, (ackArgs) => callback(...ackArgs));
    }
    sendFrame({
        t: "callAgent",
        id,
        endpoint,
        event,
        args: payload,
    });
}

/** Agent emit with an ack, resolved as a promise. */
export function agentAck<T extends BaseRes = BaseRes>(endpoint: string, event: string, ...args: unknown[]): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve) => {
        registerPending(id, (ackArgs: unknown[]) => {
            resolve(ackArgs[0] as T);
        });
        sendFrame({
            t: "callAgent",
            id,
            endpoint,
            event,
            args,
        });
    });
}
