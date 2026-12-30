import { describe, expect, it, vi } from "vitest";
import { handleClientMessage } from "./dispatch";
import type { ClientSession } from "./session";

function fakeSession(options: { active: boolean }) {
    const events: string[] = [];
    const acks: unknown[] = [];
    let closed: { code?: number; reason?: string } | undefined;
    const isSessionActive = vi.fn(() => options.active);
    const revokeSession = vi.fn();
    const removeSession = vi.fn();
    const session = {
        id: "sock-1",
        endpoint: "",
        userID: 1,
        authSessionId: "sid-1",
        runtime: {
            auth: { isSessionActive },
            authz: {
                requireUser: () => ({ id: 1, username: "alice", role: "admin" }),
                requireAdmin: () => ({ id: 1, username: "alice", role: "admin" }),
            },
            users: { getSessionUser: (id: number) => ({ id, username: "alice", role: "admin" }) },
            stepUp: { revokeSession },
            removeSession,
        },
        sendEvent(event: string) {
            events.push(event);
        },
        close(code?: number, reason?: string) {
            closed = { code, reason };
        },
        sendAck(id: number, args: unknown[]) {
            acks.push({ id, args });
        },
        sendAgentEvent() {},
    };
    return {
        session: session as unknown as ClientSession,
        events,
        acks,
        get closed() {
            return closed;
        },
        isSessionActive,
        revokeSession,
        removeSession,
    };
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("revoked browser sessions on open sockets", () => {
    it("rejects frames and closes the socket when the server-side session is revoked", async () => {
        const fake = fakeSession({ active: false });
        handleClientMessage(fake.session, JSON.stringify({ t: "call", id: 1, event: "getCurrentUser", args: [] }));
        await flush();
        expect(fake.closed).toEqual({ code: 1000, reason: "session-revoked" });
        expect(fake.events).toContain("refresh");
        expect(fake.revokeSession).toHaveBeenCalledWith("sock-1");
        expect(fake.removeSession).toHaveBeenCalledWith("sock-1");
        expect(fake.acks).toEqual([]);
        expect(fake.isSessionActive).toHaveBeenCalledWith("sid-1", 1);
    });

    it("rejects agent frames from a revoked session as well", async () => {
        const fake = fakeSession({ active: false });
        handleClientMessage(fake.session, JSON.stringify({ t: "callAgent", id: 2, endpoint: "", event: "requestStackList", args: [] }));
        await flush();
        expect(fake.closed).toEqual({ code: 1000, reason: "session-revoked" });
        expect(fake.acks).toEqual([]);
    });

    it("allows frames while the session remains active", async () => {
        const fake = fakeSession({ active: true });
        handleClientMessage(fake.session, JSON.stringify({ t: "call", id: 3, event: "getCurrentUser", args: [] }));
        await flush();
        expect(fake.closed).toBeUndefined();
        expect(fake.acks).toEqual([{ id: 3, args: [{ ok: true, user: { id: 1, username: "alice", role: "admin" } }] }]);
    });
});
