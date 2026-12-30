import { afterEach, describe, expect, it, vi } from "vitest";
import { isDev } from "../../common/util-common";
import { checkOrigin } from "./origin";
import { handleClientMessage, MAX_FRAME_BYTES } from "./dispatch";
import { StepUpRequiredError } from "../services/step-up";
import type { ClientSession } from "./session";

const snapshotWsMocks = vi.hoisted(() => ({
    deleteStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
    listSnapshotTargets: vi.fn(),
    restoreStackSnapshot: vi.fn(),
    getSnapshotSchedule: vi.fn(),
    upsertSnapshotSchedule: vi.fn(),
    deleteSnapshotSchedule: vi.fn(),
    listSnapshotRuns: vi.fn(),
    listSnapshotStatuses: vi.fn(),
    runStackSnapshot: vi.fn(),
    clearStackBackupState: vi.fn(),
}));

vi.mock("../services/snapshots", () => snapshotWsMocks);
vi.mock("../services/snapshot-jobs", () => snapshotWsMocks);

const stackMoveWsMocks = vi.hoisted(() => {
    class StackMoveError extends Error {
        constructor(message: string) {
            super(message);
            this.name = "StackMoveError";
        }
    }
    return { moveStack: vi.fn(), StackMoveError };
});

const drainWsMocks = vi.hoisted(() => ({
    drainNode: vi.fn(),
}));

const opsWsMocks = vi.hoisted(() => ({
    getOpsConfigPublic: vi.fn(),
    setOpsConfig: vi.fn(),
    listAlertEvents: vi.fn(),
    testAlertChannel: vi.fn(),
    listOpsRuns: vi.fn(),
    getOpsInventory: vi.fn(),
    runOpsPolicyTick: vi.fn(),
    runOpsHygiene: vi.fn(),
}));

const portsWsMocks = vi.hoisted(() => ({
    getOpsPorts: vi.fn(),
    previewMoveStackPorts: vi.fn(),
}));

vi.mock("../services/stack-move", () => stackMoveWsMocks);
vi.mock("../services/drain", () => drainWsMocks);
vi.mock("../services/port-inventory", () => portsWsMocks);
vi.mock("../services/ops-config", () => opsWsMocks);
vi.mock("../services/ops-alerts", () => opsWsMocks);
vi.mock("../services/ops-runs", () => opsWsMocks);
vi.mock("../services/ops-inventory", () => opsWsMocks);
vi.mock("../services/ops-policies", () => opsWsMocks);
vi.mock("../services/ops-hygiene", () => opsWsMocks);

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
            requireInstanceAccess() {},
            findActiveUser(userId?: number) {
                return userId ? { id: userId, username: "user", role: userId === 1 ? "admin" : "user" } : undefined;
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
        stepUp: {
            requireGrant(input: { token?: unknown }) {
                if (input.token !== "grant") {
                    throw new StepUpRequiredError(["passkey"]);
                }
            },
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

    it("keeps every ops event admin-only and dispatches them for admins", async () => {
        for (const fn of Object.values(opsWsMocks)) {
            fn.mockClear();
        }
        const events = [
            "getOpsConfig",
            "setOpsConfig",
            "listAlertEvents",
            "listOpsRuns",
            "testAlertChannel",
            "runOpsTask",
            "getOpsInventory",
            "getOpsPorts",
        ];
        const nonAdmin = new FakeSession();
        nonAdmin.userID = 2;
        events.forEach((event, index) => {
            const args =
                event === "setOpsConfig"
                    ? [{}]
                    : event === "runOpsTask"
                      ? [{ task: "update-check" }]
                      : event === "listAlertEvents" || event === "listOpsRuns"
                        ? [{}]
                        : [];
            send(nonAdmin, { t: "call", id: 100 + index, event, args });
        });
        await flush();
        expect(nonAdmin.acks).toHaveLength(events.length);
        for (const ack of nonAdmin.acks) {
            expect(ack.args).toEqual([{ ok: false, msg: "Administrator access required", msgi18n: true }]);
        }
        for (const fn of Object.values(opsWsMocks)) {
            expect(fn).not.toHaveBeenCalled();
        }

        const admin = new FakeSession();
        admin.userID = 1;
        const config = { alerts: { webhook: { enabled: false, url: "", secretSet: false } }, policies: {} };
        opsWsMocks.getOpsConfigPublic.mockResolvedValue(config);
        opsWsMocks.listAlertEvents.mockReturnValue([{ id: 1, kind: "backup-failed" }]);
        opsWsMocks.listOpsRuns.mockReturnValue([{ id: 2, kind: "prune" }]);
        opsWsMocks.testAlertChannel.mockResolvedValue({ delivered: true, results: [{ channel: "webhook", ok: true }] });
        opsWsMocks.getOpsInventory.mockResolvedValue([{ nodeId: "local", status: "local" }]);
        opsWsMocks.runOpsHygiene.mockResolvedValue({ id: 3, kind: "prune" });
        opsWsMocks.runOpsPolicyTick.mockResolvedValue(undefined);
        portsWsMocks.getOpsPorts.mockResolvedValue([{ nodeId: "local", status: "local", entries: [], warnings: [] }]);
        send(admin, { t: "call", id: 200, event: "getOpsConfig", args: [] });
        send(admin, { t: "call", id: 201, event: "listAlertEvents", args: [{ limit: 5, kind: "backup-failed" }] });
        send(admin, { t: "call", id: 202, event: "listOpsRuns", args: [{ limit: 10, kind: "prune" }] });
        send(admin, { t: "call", id: 203, event: "testAlertChannel", args: [], stepUpGrant: "grant" });
        send(admin, { t: "call", id: 204, event: "runOpsTask", args: [{ task: "update-check" }], stepUpGrant: "grant" });
        send(admin, { t: "call", id: 205, event: "runOpsTask", args: [{ task: "prune" }], stepUpGrant: "grant" });
        send(admin, { t: "call", id: 206, event: "getOpsInventory", args: [] });
        send(admin, { t: "call", id: 207, event: "getOpsPorts", args: [] });
        await flush();
        expect([...admin.acks].sort((a, b) => a.id - b.id)).toEqual([
            { id: 200, args: [{ ok: true, config }] },
            { id: 201, args: [{ ok: true, events: [{ id: 1, kind: "backup-failed" }] }] },
            { id: 202, args: [{ ok: true, runs: [{ id: 2, kind: "prune" }] }] },
            { id: 203, args: [{ ok: true, delivered: true, results: [{ channel: "webhook", ok: true }] }] },
            { id: 204, args: [{ ok: true, task: "update-check", run: null }] },
            { id: 205, args: [{ ok: true, task: "prune", run: { id: 3, kind: "prune" } }] },
            { id: 206, args: [{ ok: true, inventory: [{ nodeId: "local", status: "local" }] }] },
            {
                id: 207,
                args: [{ ok: true, nodes: [{ nodeId: "local", status: "local", entries: [], warnings: [] }] }],
            },
        ]);
        expect(opsWsMocks.runOpsPolicyTick).toHaveBeenCalledWith(admin.runtime, expect.any(Date), { manual: true });
        expect(opsWsMocks.runOpsHygiene).toHaveBeenCalledWith(admin.runtime, expect.any(Date), { manual: true });
    });

    it("forwards keepSource on moveStack and exposes drainNode only to admins", async () => {
        const session = new FakeSession();
        session.userID = 2;
        send(session, { t: "call", id: 20, event: "drainNode", args: [{ target: "peer-a" }] });
        await flush();
        expect(session.acks).toEqual([{ id: 20, args: [{ ok: false, msg: "Administrator access required", msgi18n: true }] }]);
        expect(drainWsMocks.drainNode).not.toHaveBeenCalled();

        stackMoveWsMocks.moveStack.mockResolvedValue({
            stackName: "web",
            source: "",
            target: "peer-a",
            mode: "v2",
        });
        send(session, {
            t: "call",
            id: 21,
            event: "moveStack",
            args: [{ stackName: "web", source: "", target: "peer-a", keepSource: true }],
            stepUpGrant: "grant",
        });
        await flush();
        expect(stackMoveWsMocks.moveStack).toHaveBeenCalledWith(session.runtime, session, 2, {
            stackName: "web",
            source: "",
            target: "peer-a",
            copyData: undefined,
            keepSource: true,
            portRemap: undefined,
        });
        expect(session.acks.at(-1)).toEqual({
            id: 21,
            args: [{ ok: true, stackName: "web", source: "", target: "peer-a", mode: "v2" }],
        });

        const preview = { supported: true, conflicts: [], sourceWarnings: [], targetWarnings: [] };
        portsWsMocks.previewMoveStackPorts.mockResolvedValue(preview);
        send(session, {
            t: "call",
            id: 23,
            event: "previewMoveStackPorts",
            args: [{ stackName: "web", source: "peer-a", target: "peer-b" }],
        });
        await flush();
        expect(portsWsMocks.previewMoveStackPorts).toHaveBeenCalledWith(session.runtime, 2, {
            stackName: "web",
            source: "peer-a",
            target: "peer-b",
        });
        expect(session.acks.at(-1)).toEqual({ id: 23, args: [{ ok: true, ...preview }] });

        const drain = {
            target: "peer-a",
            dryRun: true,
            stacks: [{ stackName: "web", status: "planned", mode: "v2" }],
            moved: 0,
            failed: 0,
            stopped: false,
        };
        drainWsMocks.drainNode.mockResolvedValue(drain);
        session.userID = 1;
        send(session, { t: "call", id: 22, event: "drainNode", args: [{ target: "peer-a", dryRun: true }], stepUpGrant: "grant" });
        await flush();
        expect(drainWsMocks.drainNode).toHaveBeenCalledWith(session.runtime, session, 1, {
            target: "peer-a",
            dryRun: true,
            keepSource: undefined,
            stackNames: undefined,
        });
        expect(session.acks.at(-1)).toEqual({ id: 22, args: [{ ok: true, ...drain }] });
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

    it("proxies node-local Ops callAgent requests to the peer tunnel", async () => {
        const session = new FakeSession();
        session.userID = 1;
        const call = vi.fn();
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            peerManager: { hasPeer: (nodeId: string) => nodeId === "node-b", call, broadcast: vi.fn() },
        };
        send(session, { t: "callAgent", id: 44, endpoint: "node-b", event: "getOpsConfig", args: [] });
        await flush();
        expect(call).toHaveBeenCalledWith("node-b", "getOpsConfig", [], expect.any(Function));
        expect(session.acks).toEqual([]);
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
            stepUpGrant: "grant",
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

describe("snapshot schedule agent routes", () => {
    it("routes schedule and status events for active non-admin users", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const schedule = { stackName: "demo", target: "local" };
        snapshotWsMocks.getSnapshotSchedule.mockResolvedValue(schedule);
        snapshotWsMocks.listSnapshotStatuses.mockResolvedValue({ demo: { lastRun: null, lastSuccess: null } });
        send(session, { t: "callAgent", id: 30, endpoint: "", event: "getSnapshotSchedule", args: ["demo"] });
        send(session, { t: "callAgent", id: 31, endpoint: "", event: "listSnapshotStatus", args: [] });
        await flush();
        expect(session.acks).toEqual([
            { id: 30, args: [{ ok: true, schedule }] },
            { id: 31, args: [{ ok: true, statuses: { demo: { lastRun: null, lastSuccess: null } } }] },
        ]);
    });

    it("requires instance access for a schedule backup target", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const runtime = session.runtime as {
            authz: {
                requireInstanceAccess: (userId: number, target: string) => void;
                requireStackAccess: (userId: number, endpoint: string, stack: string, mode: string) => void;
            };
        };
        const requireInstanceAccess = vi.fn((_userId: number, target: string) => {
            if (target === "peer-store") {
                throw new Error("You do not have access to this instance.");
            }
        });
        const requireStackAccess = vi.fn();
        runtime.authz.requireInstanceAccess = requireInstanceAccess;
        runtime.authz.requireStackAccess = requireStackAccess;
        send(session, {
            t: "callAgent",
            id: 32,
            endpoint: "",
            event: "setSnapshotSchedule",
            args: ["demo", { frequency: "daily", atTime: "03:00", timezone: "UTC", target: "peer-store" }],
            stepUpGrant: "grant",
        });
        await flush();
        expect(requireStackAccess).toHaveBeenCalledWith(2, "", "demo", "manage");
        expect(requireInstanceAccess).toHaveBeenCalledWith(2, "peer-store");
        expect(session.acks).toEqual([{ id: 32, args: [{ ok: false, msg: "You do not have access to this instance.", msgi18n: true }] }]);
        expect(snapshotWsMocks.upsertSnapshotSchedule).not.toHaveBeenCalled();
    });

    it("clears backup state after deleting a stack", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const del = vi.fn(async () => 0);
        session.runtime = {
            ...(session.runtime as Record<string, unknown>),
            stackService: { getStack: vi.fn(async () => ({ name: "demo", delete: del })) },
            sendStackList: vi.fn(async () => undefined),
        };
        send(session, { t: "callAgent", id: 33, endpoint: "", event: "deleteStack", args: ["demo"], stepUpGrant: "grant" });
        await flush();
        expect(del).toHaveBeenCalledTimes(1);
        expect(snapshotWsMocks.clearStackBackupState).toHaveBeenCalledWith(session.runtime, "demo");
        expect(session.acks).toEqual([{ id: 33, args: [{ ok: true, msg: "Deleted", msgi18n: true }] }]);
    });

    it("checks instance access for object snapshot targets", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const runtime = session.runtime as {
            authz: {
                requireInstanceAccess: (userId: number, target: string) => void;
            };
        };
        const requireInstanceAccess = vi.fn((_userId: number, target: string) => {
            if (target === "peer-store") {
                throw new Error("You do not have access to this instance.");
            }
        });
        runtime.authz.requireInstanceAccess = requireInstanceAccess;
        snapshotWsMocks.runStackSnapshot.mockClear();
        snapshotWsMocks.upsertSnapshotSchedule.mockClear();
        const snapshot = { snapshotId: "20260101-000000-abcd", stackName: "demo" };
        snapshotWsMocks.runStackSnapshot.mockResolvedValue({ snapshot, run: { id: 1 } });
        const schedule = { stackName: "demo", target: "peer-ok" };
        snapshotWsMocks.upsertSnapshotSchedule.mockResolvedValue(schedule);

        send(session, {
            t: "callAgent",
            id: 34,
            endpoint: "",
            event: "createStackSnapshot",
            args: ["demo", { kind: "peer", nodeId: "peer-store" }],
        });
        send(session, {
            t: "callAgent",
            id: 35,
            endpoint: "",
            event: "createStackSnapshot",
            args: ["demo", { kind: "peer", nodeId: "peer-ok" }],
            stepUpGrant: "grant",
        });
        send(session, {
            t: "callAgent",
            id: 36,
            endpoint: "",
            event: "setSnapshotSchedule",
            args: [
                "demo",
                {
                    frequency: "daily",
                    atTime: "03:00",
                    timezone: "UTC",
                    target: { kind: "peer", nodeId: "peer-store" },
                },
            ],
        });
        await flush();
        expect(requireInstanceAccess).toHaveBeenCalledWith(2, "peer-store");
        expect(requireInstanceAccess).toHaveBeenCalledWith(2, "peer-ok");
        expect(snapshotWsMocks.runStackSnapshot).toHaveBeenCalledTimes(1);
        expect(snapshotWsMocks.upsertSnapshotSchedule).not.toHaveBeenCalled();
        expect(session.acks).toHaveLength(3);
        const acksById = new Map(session.acks.map((ack) => [ack.id, ack.args]));
        expect(acksById.get(34)).toEqual([{ ok: false, msg: "You do not have access to this instance.", msgi18n: true }]);
        expect(acksById.get(35)).toEqual([{ ok: true, snapshot }]);
        expect(acksById.get(36)).toEqual([{ ok: false, msg: "You do not have access to this instance.", msgi18n: true }]);
    });

    it("filters snapshot statuses by stack view grants locally and for relays", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const runtime = session.runtime as {
            authz: {
                canViewStack: (user: unknown, endpoint: string, stack: string) => boolean;
            };
            peerManager?: {
                hasPeer: (nodeId: string) => boolean;
                call: ReturnType<typeof vi.fn>;
                broadcast: ReturnType<typeof vi.fn>;
            };
        };
        const canViewStack = vi.fn((_user: unknown, _endpoint: string, stack: string) => stack === "allowed");
        runtime.authz.canViewStack = canViewStack;
        const statuses = {
            allowed: { lastRun: { id: 1 }, lastSuccess: { id: 1 } },
            hidden: { lastRun: { id: 2 }, lastSuccess: null },
        };
        snapshotWsMocks.listSnapshotStatuses.mockResolvedValue(statuses);
        send(session, { t: "callAgent", id: 40, endpoint: "", event: "listSnapshotStatus", args: [] });
        await flush();
        expect(session.acks).toEqual([{ id: 40, args: [{ ok: true, statuses: { allowed: statuses.allowed } }] }]);

        const call = vi.fn((_endpoint: string, _event: string, _args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
            onReply([{ ok: true, statuses }]);
        });
        runtime.peerManager = {
            hasPeer: (nodeId: string) => nodeId === "peer-a",
            call,
            broadcast: vi.fn(),
        };
        send(session, { t: "callAgent", id: 41, endpoint: "peer-a", event: "listSnapshotStatus", args: [] });
        await flush();
        expect(call).toHaveBeenCalledWith("peer-a", "listSnapshotStatus", [], expect.any(Function));
        expect(session.acks[1]).toEqual({ id: 41, args: [{ ok: true, statuses: { allowed: statuses.allowed } }] });
        expect(canViewStack).toHaveBeenCalledWith({ id: 2, username: "user", role: "user" }, "peer-a", "hidden");
    });

    it("filters relayed snapshot targets by instance grants on the origin node", async () => {
        const session = new FakeSession();
        session.userID = 2;
        const runtime = session.runtime as {
            authz: {
                canAccessInstance: (user: unknown, endpoint: string) => boolean;
            };
            peerManager?: {
                hasPeer: (nodeId: string) => boolean;
                call: ReturnType<typeof vi.fn>;
                broadcast: ReturnType<typeof vi.fn>;
            };
        };
        const canAccessInstance = vi.fn((_user: unknown, endpoint: string) => endpoint === "peer-a");
        runtime.authz.canAccessInstance = canAccessInstance;
        const targets = [
            { id: "local", kind: "local", label: "This node", online: true },
            { id: "peer-a", kind: "peer", label: "Peer A", online: true },
            { id: "peer-b", kind: "peer", label: "Peer B", online: true },
        ];
        runtime.peerManager = {
            hasPeer: (nodeId: string) => nodeId === "peer-a",
            call: vi.fn((_endpoint: string, _event: string, _args: unknown[], onReply: (replyArgs: unknown[]) => void) => {
                onReply([{ ok: true, targets }]);
            }),
            broadcast: vi.fn(),
        };
        send(session, { t: "callAgent", id: 42, endpoint: "peer-a", event: "snapshotTargets", args: ["demo"] });
        await flush();
        expect(runtime.peerManager.call).toHaveBeenCalledWith("peer-a", "snapshotTargets", ["demo"], expect.any(Function));
        expect(canAccessInstance).toHaveBeenCalledWith({ id: 2, username: "user", role: "user" }, "peer-b");
        expect(session.acks).toEqual([{ id: 42, args: [{ ok: true, targets: [targets[0], targets[1]] }] }]);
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
