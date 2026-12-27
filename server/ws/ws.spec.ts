import { afterEach, describe, expect, it, vi } from "vitest";
import { isDev } from "../../common/util-common";
import { checkOrigin } from "./origin";
import { handleClientMessage, MAX_FRAME_BYTES } from "./dispatch";
import type { ClientSession } from "./session";

class FakeSession {
    id = "session-1";
    endpoint = "";
    userID?: number;
    runtime: unknown = {
        authz: {
            requireUser(userId?: number) {
                if (!userId) {
                    throw new Error("You are not logged in.");
                }
                return { id: userId, username: "user", role: userId === 1 ? "admin" : "user" };
            },
            requireAdmin(userId?: number) {
                if (!userId) {
                    throw new Error("You are not logged in.");
                }
                if (userId !== 1) {
                    throw new Error("Administrator access required");
                }
                return { id: userId, username: "admin", role: "admin" };
            },
            requireStackAccess(_userId?: number) {},
            requireStackCreate(_userId?: number) {},
            canAccessInstance() {
                return true;
            },
            canViewStack() {
                return true;
            },
            getStackTags() {
                return [];
            },
            isAdmin(userId?: number) {
                return userId === 1;
            },
        },
        registerTerminalStack() {},
        getTerminalStack() {
            return undefined;
        },
    };
    closed?: { code?: number; reason?: string };
    acks: Array<{ id: number; args: unknown[] }> = [];
    pongs = 0;
    events: Array<{ event: string; args: unknown[] }> = [];
    agentEvents: Array<{ event: string; args: unknown[] }> = [];

    isConnected() {
        return true;
    }

    sendAck(id: number, args: unknown[]) {
        this.acks.push({ id, args });
    }

    sendPong() {
        this.pongs += 1;
    }

    sendEvent(event: string, ...args: unknown[]) {
        this.events.push({ event, args });
    }

    sendAgentEvent(event: string, ...args: unknown[]) {
        this.agentEvents.push({ event, args });
    }

    close(code?: number, reason?: string) {
        this.closed = { code, reason };
    }
}

function asSession(fake: FakeSession): ClientSession {
    return fake as unknown as ClientSession;
}

function send(fake: FakeSession, frame: unknown) {
    handleClientMessage(asSession(fake), typeof frame === "string" ? frame : JSON.stringify(frame));
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("WS envelope handling", () => {
    it("answers ping with pong and accepts repeated frames", () => {
        const session = new FakeSession();
        send(session, { t: "ping" });
        send(session, { t: "ping" });
        expect(session.pongs).toBe(2);
        expect(session.closed).toBeUndefined();
        expect(session.acks).toEqual([]);
    });

    it("closes 1003 for malformed JSON, binary frames and non-object frames", () => {
        for (const input of ["{bad", new Uint8Array([1, 2, 3]), "[]", "null"]) {
            const session = new FakeSession();
            handleClientMessage(asSession(session), input);
            expect(session.closed?.code).toBe(1003);
        }
    });

    it("closes 1009 for frames above 16 MiB", () => {
        const session = new FakeSession();
        handleClientMessage(asSession(session), "x".repeat(MAX_FRAME_BYTES + 1));
        expect(session.closed?.code).toBe(1009);
        expect(MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
    });

    it("ignores unknown events and malformed call frames without ack", async () => {
        const session = new FakeSession();
        send(session, { t: "call", id: 1, event: "totallyUnknown", args: [] });
        send(session, { t: "wat", id: 2 });
        send(session, { t: "call", id: 3, args: [] });
        send(session, { t: "callAgent", id: 4, event: "x", args: [] });
        send(session, { t: "callAgent", id: 5, endpoint: 42, event: "x", args: [] });
        await flush();
        expect(session.acks).toEqual([]);
        expect(session.closed).toBeUndefined();
    });

    it("dispatches top-level handlers and maps callback errors", async () => {
        const session = new FakeSession();
        send(session, { t: "call", id: 7, event: "getSettings", args: [] });
        await flush();
        expect(session.acks).toEqual([{ id: 7, args: [{ ok: false, msg: "You are not logged in.", msgi18n: true }] }]);
        send(session, { t: "call", id: 8, event: "composerize", args: ["docker run nginx"] });
        await flush();
        expect(session.acks).toEqual([
            { id: 7, args: [{ ok: false, msg: "You are not logged in.", msgi18n: true }] },
            { id: 8, args: [{ ok: false, msg: "You are not logged in.", msgi18n: true }] },
        ]);
    });

    it("rejects admin-only top-level events for non-admin users", async () => {
        const session = new FakeSession();
        session.userID = 2;
        send(session, { t: "call", id: 14, event: "getSettings", args: [] });
        await flush();
        expect(session.acks).toEqual([{ id: 14, args: [{ ok: false, msg: "Administrator access required", msgi18n: true }] }]);
    });

    it("drops unauthenticated callAgent requests without ack", async () => {
        const session = new FakeSession();
        const broadcast = vi.fn();
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { broadcast, call, hasPeer: () => true },
        };
        send(session, { t: "callAgent", id: 9, endpoint: "", event: "getStack", args: ["demo"] });
        send(session, { t: "callAgent", id: 10, endpoint: "##ALL_DOCKGE_ENDPOINTS##", event: "requestStackList", args: [] });
        await flush();
        expect(session.acks).toEqual([]);
        expect(broadcast).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
    });

    it("proxies remote callAgent requests and forwards the remote ack", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const call = vi.fn((_endpoint: string, _event: string, _args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
            onReply([{ ok: true, msg: "remote" }]);
        });
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { hasPeer: (nodeId: string) => nodeId === "agent:5001", call, broadcast: vi.fn() },
        };
        send(session, { t: "callAgent", id: 11, endpoint: "agent:5001", event: "requestStackList", args: [] });
        await flush();
        expect(call).toHaveBeenCalledTimes(1);
        expect(call.mock.calls[0][0]).toBe("agent:5001");
        expect(call.mock.calls[0][1]).toBe("requestStackList");
        expect(call.mock.calls[0][2]).toEqual([]);
        expect(session.acks).toEqual([{ id: 11, args: [{ ok: true, msg: "remote" }] }]);
    });

    it("forwards ALL_ENDPOINTS to the peer broadcast and does not ack", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const broadcast = vi.fn();
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { broadcast, call, hasPeer: () => true },
        };
        send(session, { t: "callAgent", id: 12, endpoint: "##ALL_DOCKGE_ENDPOINTS##", event: "requestStackList", args: [] });
        await flush();
        expect(broadcast).toHaveBeenCalledWith("requestStackList", []);
        expect(call).not.toHaveBeenCalled();
        expect(session.acks).toEqual([]);
    });

    it("replies an error for callAgent targeting an unknown node", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { hasPeer: () => false, call, broadcast: vi.fn() },
        };
        send(session, { t: "callAgent", id: 14, endpoint: "missing-node", event: "getStack", args: ["demo"] });
        await flush();
        expect(call).not.toHaveBeenCalled();
        expect(session.acks).toEqual([{ id: 14, args: [{ ok: false, msg: "Unknown node: missing-node" }] }]);
    });

    it("ignores login-gated peer RPCs without a session", async () => {
        const session = new FakeSession();
        send(session, { t: "call", id: 15, event: "peerList", args: [] });
        await flush();
        expect(session.acks).toEqual([{ id: 15, args: [{ ok: false, msg: "You are not logged in.", msgi18n: true }] }]);
    });

    it("dispatches local callAgent events against the runtime", async () => {
        const session = new FakeSession();
        session.userID = 1;
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            stackService: {
                getStack: vi.fn(async () => ({ getOperation: () => null })),
            },
        };
        send(session, { t: "callAgent", id: 13, endpoint: "", event: "getStackOperation", args: ["demo"] });
        await flush();
        expect(session.acks).toEqual([{ id: 13, args: [{ ok: true, operation: null }] }]);
    });

    it("dispatches local file callAgent events against the runtime", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const read = vi.fn(async () => ({ content: "services: {}", size: 12, mtimeMs: 123 }));
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            fileService: { read },
        };
        send(session, { t: "callAgent", id: 17, endpoint: "", event: "readStackFile", args: ["demo", "compose.yaml"] });
        await flush();
        expect(read).toHaveBeenCalledWith("demo", "compose.yaml");
        expect(session.acks).toEqual([{ id: 17, args: [{ ok: true, content: "services: {}", size: 12, mtimeMs: 123 }] }]);
    });

    it("proxies remote file callAgent requests to the peer tunnel", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { hasPeer: (nodeId: string) => nodeId === "node-b", call, broadcast: vi.fn() },
        };
        send(session, { t: "callAgent", id: 18, endpoint: "node-b", event: "listStackDir", args: ["demo", ""] });
        await flush();
        expect(call).toHaveBeenCalledWith("node-b", "listStackDir", ["demo", ""], expect.any(Function));
        expect(session.acks).toEqual([]);
    });

    it("denies remote callAgent requests when the user has no instance grant for the peer", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const call = vi.fn();
        const broadcast = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            authz: {
                requireUser: () => ({ id: 2, username: "bob", role: "user" }),
                requireAdmin: () => {
                    throw new Error("Administrator access required");
                },
                canAccessInstance: (_user: unknown, endpoint: string) => endpoint === "",
                requireStackAccess: () => undefined,
                requireStackCreate: () => undefined,
                canViewStack: () => true,
                getStackTags: () => [],
            },
            peerManager: { hasPeer: () => true, call, broadcast },
        };
        send(session, { t: "callAgent", id: 16, endpoint: "node-b", event: "requestStackList", args: [] });
        await flush();
        expect(call).not.toHaveBeenCalled();
        expect(broadcast).not.toHaveBeenCalled();
        expect(session.acks).toEqual([{ id: 16, args: [{ ok: false, msg: "You do not have access to this instance.", msgi18n: true }] }]);
    });

    it("strips creation tags before proxying stack creation to a remote instance", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { hasPeer: (nodeId: string) => nodeId === "agent:5001", call, broadcast: vi.fn() },
        };
        send(session, {
            t: "callAgent",
            id: 15,
            endpoint: "agent:5001",
            event: "saveStack",
            args: ["demo", "services: {}", "", true, ["media"]],
        });
        await flush();
        expect(call).toHaveBeenCalledTimes(1);
        const forwarded = call.mock.calls[0];
        expect(forwarded[0]).toBe("agent:5001");
        expect(forwarded[1]).toBe("saveStack");
        expect(forwarded[2][4]).toBeNull();
    });

    it("authorizes terminal input through the registered stack context", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const write = vi.fn();
        const contexts: Record<string, string> = {
            "compose--allowed": "allowed",
            "compose--denied": "denied",
        };
        session.runtime = {
            authz: {
                requireUser: () => ({ id: 2, username: "bob", role: "user" }),
                requireAdmin: () => {
                    throw new Error("Administrator access required");
                },
                requireStackAccess: (_userId: number, _endpoint: string, stack: string) => {
                    if (stack !== "allowed") {
                        throw new Error("You do not have access to this stack.");
                    }
                    return { id: 2, username: "bob", role: "user" };
                },
                requireStackCreate: () => undefined,
                canAccessInstance: () => true,
                canViewStack: () => true,
                getStackTags: () => [],
            },
            registerTerminalStack: () => undefined,
            getTerminalStack: (name: string) => (contexts[name] ? { endpoint: "", stackName: contexts[name] } : undefined),
            terminalService: { getTerminal: () => ({ acceptsInput: true, write }) },
        };
        send(session, { t: "callAgent", id: 20, endpoint: "", event: "terminalInput", args: ["compose--allowed", "ls"] });
        await flush();
        expect(write).toHaveBeenCalledWith("ls");
        expect(session.acks).toEqual([]);

        send(session, { t: "callAgent", id: 21, endpoint: "", event: "terminalInput", args: ["compose--denied", "ls"] });
        await flush();
        expect(write).toHaveBeenCalledTimes(1);
        expect(session.acks).toEqual([
            {
                id: 21,
                args: [{ ok: false, msg: "You do not have access to this stack.", msgi18n: true }],
            },
        ]);
    });
});

describe("origin check", () => {
    it.skipIf(isDev)("rejects mismatching or invalid origins and allows matching/missing ones", () => {
        vi.stubEnv("UPTIME_KUMA_WS_ORIGIN_CHECK", "");
        const mismatch = checkOrigin(
            new Request("http://127.0.0.1:5000/ws", {
                headers: {
                    host: "127.0.0.1:5000",
                    origin: "http://evil.example",
                },
            }),
        );
        expect(mismatch).toEqual({ ok: false, status: 403 });

        const invalid = checkOrigin(
            new Request("http://127.0.0.1:5000/ws", {
                headers: {
                    host: "127.0.0.1:5000",
                    origin: "not a url",
                },
            }),
        );
        expect(invalid).toEqual({ ok: false, status: 403 });

        const matching = checkOrigin(
            new Request("http://127.0.0.1:5000/ws", {
                headers: {
                    host: "127.0.0.1:5000",
                    origin: "http://127.0.0.1:5000",
                },
            }),
        );
        expect(matching).toEqual({ ok: true });

        const missing = checkOrigin(
            new Request("http://127.0.0.1:5000/ws", {
                headers: {
                    host: "127.0.0.1:5000",
                },
            }),
        );
        expect(missing).toEqual({ ok: true });
    });
});
