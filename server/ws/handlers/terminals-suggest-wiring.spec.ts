import { describe, expect, it, vi } from "vitest";
import { agentHandlers, handleClientMessage, topHandlers } from "../dispatch";
import { requiresStepUp } from "../step-up";
import { requiredPeerScope } from "../../peer/scopes";
import { InteractiveTerminal, MainTerminal, type Terminal } from "../../services/terminals";
import { terminalHandlers } from "./terminals";

function send(session: unknown, frame: unknown) {
    handleClientMessage(session as never, JSON.stringify(frame));
}

async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeSession(userID: number, role: "admin" | "user", terminal: Terminal, stackContext?: { endpoint: string; stackName: string }) {
    const suggest = vi.fn(async () => ({
        ok: true,
        suggestions: [{ value: "web", label: "web", kind: "service" }],
        start: 6,
        end: 6,
        fallback: false,
        source: "dockge",
    }));
    const runtime = {
        authz: {
            requireUser: (id?: number) => {
                if (!id) {
                    throw new Error("You are not logged in.");
                }
                return { id, username: "tester", role, active: 1 };
            },
            requireAdmin: (id?: number) => {
                if (!id) {
                    throw new Error("You are not logged in.");
                }
                if (role !== "admin") {
                    throw new Error("Administrator access required");
                }
                return { id, username: "admin", role: "admin", active: 1 };
            },
            requireStackAccess: () => undefined,
            canAccessInstance: () => true,
            findActiveUser: (id?: number) => (id ? { id, username: "tester", role, active: 1 } : undefined),
            getTerminalStack: () => stackContext,
        },
        getTerminalStack: (name: string) => (stackContext && name === "exec-1" ? stackContext : undefined),
        terminalService: { getTerminal: (name: string) => (name === "exec-1" || name === "console" ? terminal : undefined) },
        terminalSuggest: { suggest },
        settings: { get: vi.fn(async () => true) },
        config: { enableConsole: true },
        registerTerminalStack: () => undefined,
    };
    class FakeSession {
        id = "session-1";
        endpoint = "";
        userID = userID;
        runtime = runtime;
        acks: Array<{ id: number; args: unknown[] }> = [];
        events: unknown[] = [];
        isConnected() {
            return true;
        }
        sendAck(id: number, args: unknown[]) {
            this.acks.push({ id, args });
        }
        sendPong() {}
        sendEvent(...args: unknown[]) {
            this.events.push(args);
        }
        sendAgentEvent() {}
        close() {}
    }
    return { session: new FakeSession(), suggest };
}

function makeInteractive(): InteractiveTerminal {
    return Object.create(InteractiveTerminal.prototype) as InteractiveTerminal;
}

describe("terminalSuggest dispatch wiring", () => {
    it("is registered as both a top-level and an agent-wrapped RPC without step-up", () => {
        expect(topHandlers.terminalSuggest).toBe(terminalHandlers.terminalSuggest);
        expect(agentHandlers.terminalSuggest).toBe(terminalHandlers.terminalSuggest);
        expect(requiresStepUp("terminalSuggest")).toBe(false);
        expect(requiredPeerScope("terminalSuggest")).toBe("admin");
    });

    it("lets a non-admin user with stack access use top-level and agent-wrapped queries", async () => {
        const terminal = makeInteractive();
        const top = makeSession(2, "user", terminal, { endpoint: "", stackName: "demo" });
        send(top.session, { t: "call", id: 1, event: "terminalSuggest", args: ["exec-1", "dc ps ", 6] });
        await flush();
        expect(top.suggest).toHaveBeenCalledOnce();
        expect(top.session.acks[0]).toMatchObject({ id: 1, args: [{ ok: true, fallback: false }] });

        const agent = makeSession(2, "user", terminal, { endpoint: "", stackName: "demo" });
        send(agent.session, {
            t: "callAgent",
            id: 2,
            endpoint: "",
            event: "terminalSuggest",
            args: ["exec-1", "dc ps ", 6],
        });
        await flush();
        expect(agent.suggest).toHaveBeenCalledOnce();
        expect(agent.session.acks[0]).toMatchObject({ id: 2, args: [{ ok: true, fallback: false }] });
    });

    it("returns a uniform fallback for a non-admin MainTerminal query through the agent path", async () => {
        const session = makeSession(2, "user", Object.create(MainTerminal.prototype) as MainTerminal, undefined);
        send(session.session, {
            t: "callAgent",
            id: 3,
            endpoint: "",
            event: "terminalSuggest",
            args: ["console", "dc ps ", 6],
        });
        await flush();
        expect(session.suggest).not.toHaveBeenCalled();
        expect(session.session.acks[0]).toMatchObject({
            id: 3,
            args: [{ ok: true, suggestions: [], start: 6, end: 6, fallback: true, source: "none" }],
        });
    });
});
