import { describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { MOVE_PROGRESS_EVENT } from "./snapshot-types";
import { emitMoveProgress, peerSupportsMoveV2 } from "./move-v2";

function peerRow(nodeId: string, capabilities: string): PeerRow {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id: 1,
        node_id: nodeId,
        name: "Node " + nodeId,
        url: null,
        addresses: "[]",
        ed_public_key: "ed",
        x_public_key: "x",
        scopes: JSON.stringify(["read", "write", "admin"]),
        remote_version: null,
        remote_name: null,
        pairing_sas: null,
        last_seen_at: null,
        capabilities,
        gateway_data: null,
        created_at: now,
        updated_at: now,
    };
}

function makeRuntime() {
    const rows = new Map<string, PeerRow>();
    const sessions = new Map<string, { userID?: number; endpoint: string; sendAgentEvent: ReturnType<typeof vi.fn> }>();
    const users = new Map<number, { id: number; role: string }>();
    const canView = vi.fn((_user: { id: number }, _endpoint: string, _stack: string) => true);
    const runtime = {
        peers: { get: (nodeId: string) => rows.get(nodeId) },
        sessions,
        authz: {
            findActiveUser: (userId: number | undefined) => (userId === undefined ? undefined : users.get(userId)),
            canViewStack: canView,
        },
    };
    return { runtime: runtime as unknown as Runtime, rows, sessions, users, canView };
}

describe("peerSupportsMoveV2", () => {
    it("returns true only when the stored peer capabilities include move-v2", () => {
        const harness = makeRuntime();
        harness.rows.set("node-a", peerRow("node-a", JSON.stringify(["snapshot-store", "move-v2"])));
        harness.rows.set("node-b", peerRow("node-b", JSON.stringify(["snapshot-store"])));
        harness.rows.set("node-c", peerRow("node-c", "[]"));
        harness.rows.set("node-d", peerRow("node-d", "not json"));
        harness.rows.set("node-e", peerRow("node-e", JSON.stringify(["MOVE-V2"])));
        expect(peerSupportsMoveV2(harness.runtime, "node-a")).toBe(true);
        expect(peerSupportsMoveV2(harness.runtime, "node-b")).toBe(false);
        expect(peerSupportsMoveV2(harness.runtime, "node-c")).toBe(false);
        expect(peerSupportsMoveV2(harness.runtime, "node-d")).toBe(false);
        expect(peerSupportsMoveV2(harness.runtime, "node-e")).toBe(false);
        expect(peerSupportsMoveV2(harness.runtime, "missing")).toBe(false);
    });
});

describe("emitMoveProgress", () => {
    it("emits moveProgress only to sessions whose active user can view the stack", () => {
        const harness = makeRuntime();
        harness.users.set(1, { id: 1, role: "admin" });
        harness.users.set(2, { id: 2, role: "user" });
        const allowed = vi.fn();
        const denied = vi.fn();
        const anonymous = vi.fn();
        const inactive = vi.fn();
        // The allowed browser session is bound to a peer endpoint, but move v2 only
        // moves local stacks, so visibility is checked and reported for endpoint "".
        harness.sessions.set("s1", { userID: 1, endpoint: "node-peer", sendAgentEvent: allowed });
        harness.sessions.set("s2", { userID: 2, endpoint: "node-a", sendAgentEvent: denied });
        harness.sessions.set("s3", { userID: undefined, endpoint: "", sendAgentEvent: anonymous });
        harness.sessions.set("s4", { userID: 99, endpoint: "", sendAgentEvent: inactive });
        harness.canView.mockImplementation((user: { id: number }, endpoint: string, stackName: string) => {
            return user.id === 1 && endpoint === "" && stackName === "web";
        });

        emitMoveProgress(harness.runtime, "web", "capturing");
        expect(harness.canView).toHaveBeenCalledWith({ id: 1, role: "admin" }, "", "web");
        expect(allowed).toHaveBeenCalledTimes(1);
        expect(allowed).toHaveBeenCalledWith(MOVE_PROGRESS_EVENT, {
            ok: true,
            endpoint: "",
            progress: { stackName: "web", phase: "capturing" },
        });
        expect(denied).not.toHaveBeenCalled();
        expect(anonymous).not.toHaveBeenCalled();
        expect(inactive).not.toHaveBeenCalled();

        emitMoveProgress(harness.runtime, "web", "failed", "boom");
        expect(allowed).toHaveBeenLastCalledWith(MOVE_PROGRESS_EVENT, {
            ok: true,
            endpoint: "",
            progress: { stackName: "web", phase: "failed", message: "boom" },
        });
    });

    it("swallows view-check and emit failures", () => {
        const harness = makeRuntime();
        harness.users.set(1, { id: 1, role: "admin" });
        harness.users.set(2, { id: 2, role: "user" });
        const throwing = vi.fn(() => {
            throw new Error("socket closed");
        });
        const after = vi.fn();
        harness.sessions.set("s1", { userID: 1, endpoint: "", sendAgentEvent: throwing });
        harness.sessions.set("s2", { userID: 2, endpoint: "", sendAgentEvent: after });
        harness.canView.mockImplementation((user: { id: number }) => {
            if (user.id === 2) {
                throw new Error("broken authz");
            }
            return true;
        });
        expect(() => emitMoveProgress(harness.runtime, "web", "done")).not.toThrow();
        expect(throwing).toHaveBeenCalledTimes(1);
        expect(after).not.toHaveBeenCalled();
    });
});
