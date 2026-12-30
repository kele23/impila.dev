import { describe, expect, it, vi } from "vitest";
import { StepUpService } from "../services/step-up";
import { agentHandlers, handleClientMessage, topHandlers } from "./dispatch";
import { STEP_UP_EVENTS, requiresStepUp } from "./step-up";

const usersById = new Map<number, Record<string, unknown>>([
    [1, { id: 1, username: "admin", role: "admin", active: 1, auth_version: 0, password: "hash", password_login_enabled: 1 }],
    [2, { id: 2, username: "bob", role: "user", active: 1, auth_version: 0, password: "hash", password_login_enabled: 1 }],
]);

function makeSession(userID?: number) {
    const stepUp = new StepUpService(
        { findByIdActive: (id: number) => usersById.get(id) ?? null } as never,
        { countByUser: (id: number) => (id === 1 ? 1 : 0) } as never,
    );
    const settings = { get: vi.fn(async () => false) };
    const runtime = {
        authz: {
            requireUser(userId?: number) {
                if (!userId) {
                    throw new Error("You are not logged in.");
                }
                const user = usersById.get(userId);
                if (!user) {
                    throw new Error("You are not logged in.");
                }
                return user;
            },
            requireAdmin(userId?: number) {
                const user = this.requireUser(userId);
                if (user.role !== "admin") {
                    throw new Error("Administrator access required");
                }
                return user;
            },
            requireStackAccess() {},
            requireStackCreate() {},
            requireInstanceAccess() {},
            canAccessInstance() {
                return true;
            },
            canViewStack() {
                return true;
            },
            getStackTags() {
                return [];
            },
            findActiveUser(userId?: number) {
                return userId ? usersById.get(userId) : undefined;
            },
            isAdmin(userId?: number) {
                return usersById.get(userId ?? 0)?.role === "admin";
            },
        },
        stepUp,
        settings,
        accessControl: { clearStackTags() {}, setStackTagsInternal() {} },
        sendStackList: vi.fn(async () => undefined),
        peerManager: { hasPeer: () => false, call: vi.fn(), broadcast: vi.fn() },
        registerTerminalStack() {},
        getTerminalStack() {
            return undefined;
        },
    };
    class FakeSession {
        id = "session-1";
        endpoint = "";
        userID = userID;
        runtime = runtime;
        acks: Array<{ id: number; args: unknown[] }> = [];
        pongs = 0;
        events: unknown[] = [];
        agentEvents: unknown[] = [];
        closed?: { code?: number; reason?: string };
        isConnected() {
            return true;
        }
        sendAck(id: number, args: unknown[]) {
            this.acks.push({ id, args });
        }
        sendPong() {
            this.pongs += 1;
        }
        sendEvent(...args: unknown[]) {
            this.events.push(args);
        }
        sendAgentEvent(...args: unknown[]) {
            this.agentEvents.push(args);
        }
        close(code?: number, reason?: string) {
            this.closed = { code, reason };
        }
    }
    const session = new FakeSession();
    return { session, stepUp, settings, runtime };
}

function send(session: unknown, frame: unknown) {
    handleClientMessage(session as never, JSON.stringify(frame));
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function agentArgs(event: string): unknown[] {
    if (event === "deployStack" || event === "saveStack") {
        return ["demo", "services: {}", "", true];
    }
    if (event === "updateStack") {
        return ["demo"];
    }
    if (["writeStackFile", "createStackFile", "renameStackFile", "deleteStackFile"].includes(event)) {
        return ["demo", "compose.yaml", "x"];
    }
    if (event === "interactiveTerminal") {
        return ["demo", "web", "sh"];
    }
    if (event === "restoreStackSnapshot") {
        return ["demo", 1, "demo-restored", undefined];
    }
    if (event === "deleteStackSnapshot") {
        return ["demo", undefined, undefined];
    }
    if (event === "createStackSnapshot") {
        return ["demo", undefined];
    }
    if (event === "setSnapshotSchedule") {
        return ["demo", undefined];
    }
    if (event === "deleteSnapshotSchedule") {
        return ["demo"];
    }
    if (["deleteStack", "downStack", "saveGatewayRoute", "deleteGatewayRoute", "gatewayMoveRoute"].includes(event)) {
        return ["demo", {}];
    }
    return [{}];
}

function frameFor(phase: "top" | "agent", event: string, args: unknown[], grant?: string) {
    if (phase === "top") {
        return { t: "call", id: 1, event, args, ...(grant ? { stepUpGrant: grant } : {}) };
    }
    return { t: "callAgent", id: 1, endpoint: "", event, args, ...(grant ? { stepUpGrant: grant } : {}) };
}

const STEP_UP_ACK = {
    ok: false,
    code: "STEP_UP_REQUIRED",
    stepUpRequired: true,
    stepUpMethods: ["passkey"],
    msg: "stepUp.required",
    msgi18n: true,
};

describe("step-up enforcement catalog", () => {
    it("lists the expected privileged mutating RPCs", () => {
        expect(Object.keys(STEP_UP_EVENTS).sort()).toEqual(
            [
                "consumePeerInvite",
                "createApiToken",
                "createPeerInvite",
                "createStackSnapshot",
                "createTag",
                "createUser",
                "deleteGatewayEndpointRoute",
                "deleteGatewayRoute",
                "deleteSnapshotSchedule",
                "deleteStack",
                "deleteStackFile",
                "deleteStackSnapshot",
                "deleteTag",
                "deployStack",
                "drainNode",
                "downStack",
                "executeGatewayPlacement",
                "createStackFile",
                "interactiveTerminal",
                "mainTerminal",
                "renameStackFile",
                "saveStack",
                "updateStack",
                "writeStackFile",
                "gatewayMoveRoute",
                "moveStack",
                "resetAllSessions",
                "resetUserCredentials",
                "restoreStackSnapshot",
                "revokeApiToken",
                "revokePeer",
                "runOpsTask",
                "runSelfUpdate",
                "saveGatewayEndpointRoute",
                "saveGatewayRoute",
                "saveGatewaySettings",
                "setOpsConfig",
                "setSettings",
                "setSnapshotSchedule",
                "setStackTags",
                "setUserAccess",
                "setUserActive",
                "setUserRole",
                "testAlertChannel",
                "updateLocalNode",
                "updatePeer",
            ].sort(),
        );
    });

    it("rejects every cataloged RPC without a grant and lets it through with one", async () => {
        for (const event of Object.keys(STEP_UP_EVENTS)) {
            const phases: Array<"top" | "agent"> = [];
            if (topHandlers[event]) {
                phases.push("top");
            }
            if (agentHandlers[event]) {
                phases.push("agent");
            }
            expect(phases.length, event).toBeGreaterThan(0);
            for (const phase of phases) {
                const table = phase === "top" ? topHandlers : agentHandlers;
                const original = table[event];
                const spy = vi.fn((...replyArgs: unknown[]) => {
                    const reply = replyArgs[2] as (res: unknown) => void;
                    reply({ ok: true });
                });
                table[event] = spy as never;
                try {
                    const session = makeSession(1);
                    const grant = session.stepUp.issueGrant({ userId: 1, sessionId: "session-1", method: "passkey" });
                    const args = phase === "top" ? [] : agentArgs(event);

                    send(session.session, frameFor(phase, event, args));
                    await flush();
                    expect(session.session.acks, `${phase}:${event}`).toEqual([{ id: 1, args: [STEP_UP_ACK] }]);
                    expect(spy, `${phase}:${event}`).not.toHaveBeenCalled();

                    session.session.acks = [];
                    send(session.session, frameFor(phase, event, args, grant.stepUpToken));
                    await flush();
                    expect(spy, `${phase}:${event}`).toHaveBeenCalledTimes(1);
                    expect(session.session.acks, `${phase}:${event}`).toEqual([{ id: 1, args: [{ ok: true }] }]);
                } finally {
                    table[event] = original;
                }
            }
        }
    });

    it("leaves read-only and self-service RPCs unaffected", async () => {
        const readEvents = [
            "getSettings",
            "getConsoleAuditLog",
            "listUsers",
            "getUserAccess",
            "listApiTokens",
            "peerList",
            "discoveredNodes",
            "pingPeer",
            "getGatewayOverview",
            "getGatewayStatus",
            "getOpsConfig",
            "listAlertEvents",
            "listOpsRuns",
            "getOpsInventory",
            "getOpsPorts",
            "getSelfUpdateStatus",
            "previewGatewayPlacement",
            "previewMoveStackPorts",
            "getSnapshotSchedule",
            "listSnapshotRuns",
            "listSnapshotStatus",
            "listStackSnapshots",
            "getPasskeyStatus",
            "getCurrentUser",
            "getMyAccess",
            "getOAuthConsentRequest",
            "composerize",
        ];
        for (const event of readEvents) {
            expect(requiresStepUp(event), event).toBe(false);
            const phases: Array<"top" | "agent"> = [];
            if (topHandlers[event]) {
                phases.push("top");
            }
            if (agentHandlers[event]) {
                phases.push("agent");
            }
            expect(phases.length, event).toBeGreaterThan(0);
            for (const phase of phases) {
                const table = phase === "top" ? topHandlers : agentHandlers;
                const original = table[event];
                const spy = vi.fn((...replyArgs: unknown[]) => {
                    const reply = replyArgs[2] as (res: unknown) => void;
                    reply({ ok: true });
                });
                table[event] = spy as never;
                try {
                    const session = makeSession(1);
                    const args = phase === "top" ? [] : event === "getOpsConfig" ? [] : ["demo"];
                    send(session.session, frameFor(phase, event, args));
                    await flush();
                    expect(spy, `${phase}:${event}`).toHaveBeenCalledTimes(1);
                    expect(session.session.acks, `${phase}:${event}`).toEqual([{ id: 1, args: [{ ok: true }] }]);
                } finally {
                    table[event] = original;
                }
            }
        }
    });

    it("refuses non-admin accounts even with a valid grant", async () => {
        const original = topHandlers.setSettings;
        const spy = vi.fn((...replyArgs: unknown[]) => {
            const reply = replyArgs[2] as (res: unknown) => void;
            reply({ ok: true });
        });
        topHandlers.setSettings = spy as never;
        try {
            const session = makeSession(2);
            const grant = session.stepUp.issueGrant({ userId: 2, sessionId: "session-1", method: "password" });
            send(session.session, frameFor("top", "setSettings", [{}], grant.stepUpToken));
            await flush();
            expect(session.session.acks).toEqual([{ id: 1, args: [{ ok: false, msg: "Administrator access required", msgi18n: true }] }]);
            expect(spy).not.toHaveBeenCalled();
        } finally {
            topHandlers.setSettings = original;
        }
    });

    it("reports the methods available to the account (password fallback for password-only users)", async () => {
        const original = topHandlers.createApiToken;
        const spy = vi.fn((...replyArgs: unknown[]) => {
            const reply = replyArgs[2] as (res: unknown) => void;
            reply({ ok: true });
        });
        topHandlers.createApiToken = spy as never;
        try {
            const session = makeSession(2);
            send(session.session, frameFor("top", "createApiToken", [{ label: "CI" }]));
            await flush();
            expect(session.session.acks).toEqual([{ id: 1, args: [{ ...STEP_UP_ACK, stepUpMethods: ["password"] }] }]);
            expect(spy).not.toHaveBeenCalled();
            const grant = session.stepUp.issueGrant({ userId: 2, sessionId: "session-1", method: "password" });
            session.session.acks = [];
            send(session.session, frameFor("top", "createApiToken", [{ label: "CI" }], grant.stepUpToken));
            await flush();
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            topHandlers.createApiToken = original;
        }
    });

    it("ignores non-string frame grants and supports the documented disable-auth exception", async () => {
        const original = topHandlers.setSettings;
        const spy = vi.fn((...replyArgs: unknown[]) => {
            const reply = replyArgs[2] as (res: unknown) => void;
            reply({ ok: true });
        });
        topHandlers.setSettings = spy as never;
        try {
            const session = makeSession(1);
            send(session.session, { t: "call", id: 1, event: "setSettings", args: [{}], stepUpGrant: 42 });
            await flush();
            expect(session.session.acks).toEqual([{ id: 1, args: [STEP_UP_ACK] }]);
            expect(spy).not.toHaveBeenCalled();

            session.settings.get.mockResolvedValue(true);
            session.session.acks = [];
            send(session.session, { t: "call", id: 1, event: "setSettings", args: [{}] });
            await flush();
            expect(spy).toHaveBeenCalledTimes(1);
            expect(session.session.acks).toEqual([{ id: 1, args: [{ ok: true }] }]);
        } finally {
            topHandlers.setSettings = original;
        }
    });
});
