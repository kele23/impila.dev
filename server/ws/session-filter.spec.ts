import { describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { ClientSession, type WsPeerLike } from "./session";

function makeSession(authz: Record<string, unknown>, userID?: number) {
    const sent: string[] = [];
    const peer: WsPeerLike = {
        id: "session-1",
        send(data) {
            sent.push(String(data));
            return true;
        },
        close() {
            return true;
        },
    };
    const runtime = {
        authz,
        peerManager: {},
    } as unknown as Runtime;
    const session = new ClientSession(runtime, peer, { endpoint: "" });
    session.userID = userID;
    return { session, sent };
}

function frames(sent: string[]) {
    return sent.map((raw) => JSON.parse(raw) as { event: string; args: unknown[] });
}

describe("ClientSession stackList filtering", () => {
    it("filters stack lists per user, injects primary tags and preserves the endpoint", () => {
        const user = { id: 7, username: "alice", role: "user" };
        const authz = {
            findActiveUser: vi.fn(() => user),
            canViewStack: vi.fn((_user: unknown, _endpoint: string, name: string) => name === "allowed"),
            getStackTags: vi.fn(() => ["media"]),
        };
        const { session, sent } = makeSession(authz, 7);
        session.sendAgentEvent("stackList", {
            ok: true,
            endpoint: "node-remote",
            stackList: {
                allowed: { name: "allowed", tags: [] },
                denied: { name: "denied", tags: [] },
            },
        });
        const out = frames(sent);
        expect(out).toHaveLength(1);
        expect(out[0].event).toBe("stackList");
        const payload = out[0].args[0] as {
            endpoint: string;
            stackList: Record<string, { tags: string[] }>;
        };
        expect(payload.endpoint).toBe("node-remote");
        expect(Object.keys(payload.stackList)).toEqual(["allowed"]);
        expect(payload.stackList.allowed.tags).toEqual(["media"]);
        expect(authz.canViewStack).toHaveBeenCalledWith(user, "node-remote", "allowed");
        expect(authz.canViewStack).toHaveBeenCalledWith(user, "node-remote", "denied");
    });

    it("drops stack lists for sessions without an active user and leaves other events untouched", () => {
        const authz = {
            findActiveUser: vi.fn(() => undefined),
            canViewStack: vi.fn(() => true),
            getStackTags: vi.fn(() => []),
        };
        const { session, sent } = makeSession(authz, undefined);
        session.sendAgentEvent("stackList", { ok: true, stackList: { allowed: { name: "allowed" } } });
        expect(sent).toHaveLength(0);
        session.sendAgentEvent("terminalWrite", "compose--demo", "hello");
        expect(frames(sent)[0]).toMatchObject({ event: "terminalWrite", args: ["compose--demo", "hello"] });
        expect(authz.canViewStack).not.toHaveBeenCalled();
    });
});
