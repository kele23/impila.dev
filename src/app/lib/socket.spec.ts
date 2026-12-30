import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: { data?: unknown; code?: number }) => void;

class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: MockWebSocket[] = [];

    url: string;
    readyState = MockWebSocket.CONNECTING;
    sent: Array<Record<string, unknown>> = [];
    private listeners = new Map<string, Set<Listener>>();

    constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
    }

    addEventListener(type: string, callback: Listener, options?: { signal?: AbortSignal }) {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(callback);
        options?.signal?.addEventListener("abort", () => set?.delete(callback));
    }

    removeEventListener(type: string, callback: Listener) {
        this.listeners.get(type)?.delete(callback);
    }

    private emit(type: string, event: { data?: unknown; code?: number } = {}) {
        for (const callback of Array.from(this.listeners.get(type) ?? [])) {
            callback(event);
        }
    }

    send(data: string) {
        if (this.readyState !== MockWebSocket.OPEN) {
            throw new Error("socket is not open");
        }
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }

    close(code = 1000) {
        this.readyState = MockWebSocket.CLOSED;
        this.emit("close", { code });
    }

    // Test helpers
    open() {
        this.readyState = MockWebSocket.OPEN;
        this.emit("open");
    }

    message(frame: unknown) {
        this.emit("message", { data: JSON.stringify(frame) });
    }

    fail() {
        this.emit("error", {});
    }

    serverClose(code = 1006) {
        this.readyState = MockWebSocket.CLOSED;
        this.emit("close", { code });
    }
}

function makeStorage(initial: Record<string, string> = {}) {
    const data = { ...initial };
    return {
        get dev() {
            return data.dev;
        },
        set dev(value: string | undefined) {
            if (value === undefined) {
                delete data.dev;
            } else {
                data.dev = value;
            }
        },
        get devSocketUrl() {
            return data.devSocketUrl;
        },
        set devSocketUrl(value: string | undefined) {
            if (value === undefined) {
                delete data.devSocketUrl;
            } else {
                data.devSocketUrl = value;
            }
        },
        getItem(key: string) {
            return data[key] ?? null;
        },
        setItem(key: string, value: string) {
            data[key] = value;
        },
    };
}

let storage: ReturnType<typeof makeStorage>;

beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("location", { protocol: "http:", host: "dockge.local:5000" });
    storage = makeStorage({ dev: "dev" });
    vi.stubGlobal("localStorage", storage);
    vi.useFakeTimers();
    vi.resetModules();
});

afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function loadSocket() {
    return await import("./socket");
}

describe("frontend WebSocket adapter", () => {
    it("resolves same-origin /ws and normalizes devSocketUrl overrides", async () => {
        const { resolveSocketUrl } = await loadSocket();
        expect(resolveSocketUrl()).toBe("ws://dockge.local:5000/ws");

        storage.devSocketUrl = "http://localhost:6000";
        expect(resolveSocketUrl()).toBe("ws://localhost:6000/ws");
        storage.devSocketUrl = "https://mock.example/ws";
        expect(resolveSocketUrl()).toBe("wss://mock.example/ws");
        storage.devSocketUrl = "wss://mock.example/base/";
        expect(resolveSocketUrl()).toBe("wss://mock.example/base/ws");
    });

    it("sends call/callAgent frames, resolves acks and dispatches pushes", async () => {
        const socket = await loadSocket();
        const events: Array<{ event: string; args: unknown[] }> = [];
        const agentEvents: Array<{ event: string; args: unknown[] }> = [];
        socket.onEvent("info", (...args) => events.push({ event: "info", args }));
        socket.onEvent("connect", () => events.push({ event: "connect", args: [] }));
        socket.onAgentEvent("stackList", (...args) => agentEvents.push({ event: "stackList", args }));

        socket.initSocket();
        socket.connectSocket();
        expect(MockWebSocket.instances).toHaveLength(1);
        const ws = MockWebSocket.instances[0];
        expect(ws.url).toBe("ws://dockge.local:5000/ws");
        expect(socket.connection.connected).toBe(false);

        ws.open();
        expect(socket.connection.connected).toBe(true);
        expect(socket.connection.connecting).toBe(false);
        expect(socket.connection.firstConnect).toBe(false);
        expect(socket.connection.connectCount).toBe(1);
        expect(events.some((item) => item.event === "connect")).toBe(true);

        // non-ack emit still gets an id
        socket.emitTop("hello", 1, "two");
        expect(ws.sent[0]).toEqual({ t: "call", id: 1, event: "hello", args: [1, "two"] });

        const ackPromise = socket.emitTopAck("getSettings");
        expect(ws.sent[1]).toMatchObject({ t: "call", event: "getSettings", args: [] });
        const ackId = ws.sent[1].id as number;
        ws.message({ t: "ack", id: ackId, args: [{ ok: true, data: { a: 1 } }] });
        await expect(ackPromise).resolves.toEqual({ ok: true, data: { a: 1 } });

        const agentPromise = socket.agentAck("agent:5001", "getStack", "demo");
        expect(ws.sent[2]).toMatchObject({ t: "callAgent", endpoint: "agent:5001", event: "getStack", args: ["demo"] });
        const agentId = ws.sent[2].id as number;
        ws.message({ t: "ack", id: agentId, args: [{ ok: true, stack: { name: "demo" } }] });
        await expect(agentPromise).resolves.toEqual({ ok: true, stack: { name: "demo" } });

        socket.agent("", "terminalResize", "console", 10, 20);
        expect(ws.sent[3]).toMatchObject({ t: "callAgent", endpoint: "", event: "terminalResize", args: ["console", 10, 20] });

        ws.message({ t: "event", event: "info", args: [{ version: "1.5.0" }] });
        ws.message({ t: "agentEvent", event: "stackList", args: [{ ok: true, stackList: {} }] });
        expect(events.some((item) => item.event === "info")).toBe(true);
        expect(agentEvents).toEqual([{ event: "stackList", args: [{ ok: true, stackList: {} }] }]);

        // malformed frames and unknown acks are ignored without throwing
        ws.message({ t: "ack", id: 999, args: [] });
        ws.message({ t: "pong" });
        ws.message({ t: "event", event: "unknown", args: [] });
        expect(events.some((item) => item.event === "unknown")).toBe(false);
    });

    it("accepts legacy trailing callbacks on emitTop and agent", async () => {
        const socket = await loadSocket();
        socket.initSocket();
        socket.connectSocket();
        const ws = MockWebSocket.instances[0];
        ws.open();
        const results: unknown[] = [];

        socket.emitTop("hello", 1, (res: unknown) => results.push(res));
        expect(ws.sent[0]).toMatchObject({ t: "call", event: "hello", args: [1] });
        ws.message({ t: "ack", id: ws.sent[0].id, args: [{ ok: true }] });

        socket.agent("", "terminalJoin", "console", (res: unknown) => results.push(res));
        expect(ws.sent[1]).toMatchObject({ t: "callAgent", endpoint: "", event: "terminalJoin", args: ["console"] });
        ws.message({ t: "ack", id: ws.sent[1].id, args: [{ ok: true, buffer: "x" }] });

        expect(results).toEqual([{ ok: true }, { ok: true, buffer: "x" }]);
    });

    it("emits lifecycle events, reconnects with backoff and resets on logout", async () => {
        const socket = await loadSocket();
        const seen: string[] = [];
        socket.onEvent("disconnect", () => seen.push("disconnect"));
        socket.onEvent("connect_error", () => seen.push("connect_error"));
        socket.onEvent("reconnect_attempt", () => seen.push("reconnect_attempt"));
        socket.onEvent("connect", () => seen.push("connect"));

        socket.initSocket();
        socket.connectSocket();
        let ws = MockWebSocket.instances[0];
        ws.open();
        expect(seen).toContain("connect");

        ws.fail();
        expect(socket.connection.connected).toBe(false);
        expect(socket.connection.error).toBe("Unable to connect to the WebSocket server");
        expect(seen).toContain("connect_error");

        ws.serverClose(1006);
        expect(seen).toContain("disconnect");
        // first reconnect delay is 500ms and dispatches reconnect_attempt
        vi.advanceTimersByTime(499);
        expect(MockWebSocket.instances).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(MockWebSocket.instances).toHaveLength(2);
        expect(seen).toContain("reconnect_attempt");
        expect(socket.connection.connecting).toBe(true);
        ws = MockWebSocket.instances[1];
        ws.open();
        expect(socket.connection.connectCount).toBe(2);

        // resetSocket closes without reconnect and opens a fresh connection
        const old = ws;
        socket.resetSocket();
        expect(old.readyState).toBe(MockWebSocket.CLOSED);
        expect(MockWebSocket.instances).toHaveLength(3);
        expect(socket.connection.connected).toBe(false);
        expect(socket.connection.connecting).toBe(true);
        const fresh = MockWebSocket.instances[2];
        fresh.open();
        expect(socket.connection.connected).toBe(true);
        expect(socket.connection.connectCount).toBe(3);

        // intentional client disconnect does not reconnect
        const countBefore = MockWebSocket.instances.length;
        socket.getSocket().disconnect();
        expect(socket.connection.connected).toBe(false);
        vi.advanceTimersByTime(6000);
        expect(MockWebSocket.instances).toHaveLength(countBefore);
    });
});

async function flushMicrotasks() {
    for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
    }
}

const STEP_UP_REQUIRED = {
    ok: false,
    code: "STEP_UP_REQUIRED",
    stepUpRequired: true,
    stepUpMethods: ["passkey"],
    msg: "stepUp.required",
    msgi18n: true,
};

describe("step-up retry on ack calls", () => {
    it("retries a top-level call with the grant returned by the interceptor", async () => {
        const socket = await loadSocket();
        socket.initSocket();
        socket.connectSocket();
        const ws = MockWebSocket.instances[0];
        ws.open();
        const acquire = vi.fn(async () => ({ token: "grant-1", cached: false }));
        const invalidate = vi.fn();
        socket.setStepUpHandler({ acquire, invalidate });

        const pending = socket.emitTopAck("createUser", { username: "alice" });
        expect(ws.sent).toHaveLength(1);
        ws.message({ t: "ack", id: ws.sent[0].id, args: [STEP_UP_REQUIRED] });
        await flushMicrotasks();
        expect(ws.sent).toHaveLength(2);
        expect(ws.sent[1]).toMatchObject({
            t: "call",
            event: "createUser",
            args: [{ username: "alice" }],
            stepUpGrant: "grant-1",
        });
        expect(acquire).toHaveBeenCalledWith("createUser", expect.objectContaining({ stepUpRequired: true }));
        ws.message({ t: "ack", id: ws.sent[1].id, args: [{ ok: true, user: { id: 2 } }] });
        await expect(pending).resolves.toEqual({ ok: true, user: { id: 2 } });
        expect(invalidate).not.toHaveBeenCalled();
    });

    it("retries agent calls and reports cancellation once", async () => {
        const socket = await loadSocket();
        socket.initSocket();
        socket.connectSocket();
        const ws = MockWebSocket.instances[0];
        ws.open();
        const acquire = vi.fn().mockResolvedValueOnce({ token: "grant-1", cached: false }).mockResolvedValueOnce(null);
        const invalidate = vi.fn();
        socket.setStepUpHandler({ acquire, invalidate });

        const first = socket.agentAck("node-a", "saveGatewaySettings", { tls: true });
        expect(ws.sent[0]).toMatchObject({ t: "callAgent", endpoint: "node-a", event: "saveGatewaySettings" });
        ws.message({ t: "ack", id: ws.sent[0].id, args: [STEP_UP_REQUIRED] });
        await flushMicrotasks();
        expect(ws.sent[1]).toMatchObject({ t: "callAgent", endpoint: "node-a", event: "saveGatewaySettings", stepUpGrant: "grant-1" });
        ws.message({ t: "ack", id: ws.sent[1].id, args: [{ ok: true }] });
        await expect(first).resolves.toEqual({ ok: true });

        const cancelled = socket.emitTopAck("createUser", { username: "bob" });
        ws.message({ t: "ack", id: ws.sent[2].id, args: [STEP_UP_REQUIRED] });
        await flushMicrotasks();
        expect(ws.sent).toHaveLength(3);
        await expect(cancelled).resolves.toEqual({
            ...STEP_UP_REQUIRED,
            code: "STEP_UP_CANCELLED",
            stepUpRequired: false,
            msg: "stepUp.cancelled",
            msgi18n: true,
        });
    });

    it("invalidates a rejected cached grant and prompts again once", async () => {
        const socket = await loadSocket();
        socket.initSocket();
        socket.connectSocket();
        const ws = MockWebSocket.instances[0];
        ws.open();
        const acquire = vi
            .fn()
            .mockResolvedValueOnce({ token: "stale-grant", cached: true })
            .mockResolvedValueOnce({ token: "fresh-grant", cached: false });
        const invalidate = vi.fn();
        socket.setStepUpHandler({ acquire, invalidate });

        const pending = socket.emitTopAck("setSettings", { settings: {} });
        ws.message({ t: "ack", id: ws.sent[0].id, args: [STEP_UP_REQUIRED] });
        await flushMicrotasks();
        expect(ws.sent[1]).toMatchObject({ event: "setSettings", stepUpGrant: "stale-grant" });
        ws.message({ t: "ack", id: ws.sent[1].id, args: [STEP_UP_REQUIRED] });
        await flushMicrotasks();
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(acquire).toHaveBeenCalledTimes(2);
        expect(ws.sent[2]).toMatchObject({ event: "setSettings", stepUpGrant: "fresh-grant" });
        ws.message({ t: "ack", id: ws.sent[2].id, args: [{ ok: true }] });
        await expect(pending).resolves.toEqual({ ok: true });
    });

    it("does not intercept step-up acquisition calls or calls without an interceptor", async () => {
        const socket = await loadSocket();
        socket.initSocket();
        socket.connectSocket();
        const ws = MockWebSocket.instances[0];
        ws.open();
        const acquire = vi.fn(async () => ({ token: "grant-1", cached: false }));
        socket.setStepUpHandler({ acquire, invalidate: vi.fn() });

        const pending = socket.emitTopAck("startPasskeyStepUp");
        ws.message({ t: "ack", id: ws.sent[0].id, args: [STEP_UP_REQUIRED] });
        await expect(pending).resolves.toEqual(STEP_UP_REQUIRED);
        expect(ws.sent).toHaveLength(1);
        expect(acquire).not.toHaveBeenCalled();

        socket.setStepUpHandler(null);
        const unprotected = socket.emitTopAck("createUser", { username: "carol" });
        ws.message({ t: "ack", id: ws.sent[1].id, args: [STEP_UP_REQUIRED] });
        await expect(unprotected).resolves.toEqual(STEP_UP_REQUIRED);
        expect(ws.sent).toHaveLength(2);
    });
});
