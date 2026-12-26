import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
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

let socket: Socket | null = null;
const eventListeners = new Map<string, Set<Listener>>();
const agentListeners = new Map<string, Set<Listener>>();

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

/** Resolve the backend URL, preserving the dev (:5001) behavior of the legacy mixin. */
export function resolveSocketUrl(): string {
    const isDev = import.meta.env.DEV || localStorage.dev === "dev";
    if (isDev) {
        // Dev-only override so parallel verification harnesses can point at their own mock.
        const devSocketUrl = localStorage.devSocketUrl;
        if (devSocketUrl) {
            return devSocketUrl;
        }
        return location.protocol + "//" + location.hostname + ":5001";
    }
    return location.protocol + "//" + location.host;
}

/** Create the singleton socket (without connecting) and wire the single internal dispatcher. */
export function initSocket(): Socket {
    if (socket) {
        return socket;
    }

    const instance = io(resolveSocketUrl(), {
        autoConnect: false,
    });
    socket = instance;

    // One socket-level "agent" handler feeds every agent event listener. Never register it twice.
    instance.onAny((eventName: string, ...args: unknown[]) => {
        if (eventName === "agent") {
            const [ agentEvent, ...agentArgs ] = args;
            if (typeof agentEvent === "string") {
                dispatch(agentListeners, agentEvent, agentArgs);
            }
            return;
        }
        dispatch(eventListeners, eventName, args);
    });

    instance.on("connect", () => {
        connection.connected = true;
        connection.connecting = false;
        connection.firstConnect = false;
        connection.connectCount += 1;
        connection.error = null;
        dispatch(eventListeners, "connect", []);
    });

    instance.on("disconnect", () => {
        connection.connected = false;
        dispatch(eventListeners, "disconnect", []);
    });

    instance.on("connect_error", (err: Error) => {
        connection.connected = false;
        connection.connecting = false;
        connection.firstConnect = false;
        connection.error = err.message;
        dispatch(eventListeners, "connect_error", [ err ]);
    });

    instance.io.on("reconnect_attempt", () => {
        connection.connecting = true;
        dispatch(eventListeners, "reconnect_attempt", []);
    });

    return instance;
}

export function getSocket(): Socket {
    return socket ?? initSocket();
}

/** Start the initial connection. Call after listeners are registered. */
export function connectSocket(): void {
    const instance = getSocket();
    if (!instance.connected) {
        instance.connect();
    }
}

/** Disconnect and reconnect so the next handshake is unauthenticated (used by logout). */
export function resetSocket(): void {
    const instance = getSocket();
    instance.disconnect();
    connection.connected = false;
    connection.connecting = true;
    connection.error = null;
    instance.connect();
}

/** Listen to a top-level server push or a connection lifecycle event ("connect", "disconnect", ...). */
export function onEvent(event: string, cb: Listener): () => void {
    return addListener(eventListeners, event, cb);
}

/** Listen to an agent-wrapped server push ("stackList", "terminalWrite", ...). */
export function onAgentEvent(event: string, cb: Listener): () => void {
    return addListener(agentListeners, event, cb);
}

/** Raw top-level emit (no ack handling). */
export function emitTop(event: string, ...args: unknown[]): void {
    getSocket().emit(event, ...args);
}

/** Top-level emit with an ack, resolved as a promise. */
export function emitTopAck<T extends BaseRes = BaseRes>(event: string, ...args: unknown[]): Promise<T> {
    return new Promise<T>((resolve) => {
        getSocket().emit(event, ...args, (res: T) => {
            resolve(res);
        });
    });
}

/**
 * Agent wrapper matching the backend contract: agent(endpoint, event, ...args, callback).
 * Pass the callback as the last argument when an ack is needed.
 */
export function agent(endpoint: string, event: string, ...args: unknown[]): void {
    getSocket().emit("agent", endpoint, event, ...args);
}

/** Agent emit with an ack, resolved as a promise. */
export function agentAck<T extends BaseRes = BaseRes>(endpoint: string, event: string, ...args: unknown[]): Promise<T> {
    return new Promise<T>((resolve) => {
        getSocket().emit("agent", endpoint, event, ...args, (res: T) => {
            resolve(res);
        });
    });
}
