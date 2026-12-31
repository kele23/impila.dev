import { afterEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_SUGGEST_MAX_LINE_LENGTH, type TerminalSuggestResponse } from "../../../common/terminal-suggest";
import { log } from "../../log";
import { InteractiveTerminal, MainTerminal, Terminal } from "../../services/terminals";
import type { RpcContext } from "../context";
import { terminalHandlers } from "./terminals";

function makeMain(): MainTerminal {
    return Object.create(MainTerminal.prototype) as MainTerminal;
}

function makeInteractive(acceptsInput = false): InteractiveTerminal {
    const terminal = Object.create(InteractiveTerminal.prototype) as InteractiveTerminal;
    Object.defineProperty(terminal, "acceptsInput", { value: acceptsInput, configurable: true });
    return terminal;
}

function makePlain(acceptsInput: boolean): Terminal {
    const terminal = Object.create(Terminal.prototype) as Terminal;
    Object.defineProperty(terminal, "acceptsInput", { value: acceptsInput, configurable: true });
    return terminal;
}

const OK_RESPONSE: TerminalSuggestResponse = {
    ok: true,
    suggestions: [{ value: "web", label: "web", kind: "service" }],
    start: 0,
    end: 3,
    fallback: false,
    source: "dockge",
};

interface ContextOptions {
    userID?: number;
    role?: "admin" | "user";
    terminal?: unknown;
    terminalContext?: { endpoint: string; stackName: string } | null;
    consoleConfig?: boolean;
    consoleSetting?: boolean;
    peerAuthorized?: boolean;
    allowedStack?: boolean;
    endpoint?: string;
    suggest?: (input: unknown) => Promise<TerminalSuggestResponse>;
}

function makeContext(options: ContextOptions = {}) {
    const role = options.role ?? (options.userID === 1 ? "admin" : "user");
    const user = options.userID ? { id: options.userID, username: "tester", role, active: 1 } : undefined;
    const requireUser = vi.fn((id?: number) => {
        if (!id || !user) {
            throw new Error("You are not logged in.");
        }
        return user;
    });
    const requireAdmin = vi.fn((id?: number) => {
        if (!user || role !== "admin") {
            throw new Error("Administrator access required");
        }
        return user;
    });
    const requireStackAccess = vi.fn((_id?: number, _endpoint?: string, _stack?: string, _mode?: string) => {
        if (role !== "admin" && !options.allowedStack) {
            throw new Error("You do not have permission to manage this stack.");
        }
        return user;
    });
    const findActiveUser = vi.fn((id?: number) => (id && user ? user : undefined));
    const terminalContext =
        options.terminalContext === undefined ? { endpoint: options.endpoint ?? "", stackName: "demo" } : options.terminalContext;
    const getTerminalStack = vi.fn((_name: string) => terminalContext ?? undefined);
    const terminalService = { getTerminal: vi.fn(() => options.terminal) };
    const settings = { get: vi.fn(async (key: string) => (key === "consoleAllow" ? (options.consoleSetting ?? true) : undefined)) };
    const suggest = vi.fn(
        options.suggest ??
            (async () => ({
                ...OK_RESPONSE,
                suggestions: [{ ...OK_RESPONSE.suggestions[0] }],
            })),
    );
    const runtime = {
        config: { enableConsole: options.consoleConfig ?? true },
        settings,
        terminalService,
        authz: { requireUser, requireAdmin, requireStackAccess, findActiveUser },
        getTerminalStack,
        terminalSuggest: { suggest },
    };
    const session = {
        id: "session-1",
        userID: options.userID,
        endpoint: options.endpoint ?? "",
        peerAuthorized: options.peerAuthorized,
    };
    return {
        ctx: { runtime, session } as unknown as RpcContext,
        runtime,
        session,
        suggest,
        requireAdmin,
        requireStackAccess,
        getTerminalStack,
    };
}

async function call(ctx: RpcContext, args: unknown[]): Promise<Record<string, unknown>> {
    const replies: Array<Record<string, unknown>> = [];
    await terminalHandlers.terminalSuggest(ctx, args, (replyArgs: unknown) => {
        replies.push(replyArgs as Record<string, unknown>);
    });
    expect(replies.length).toBe(1);
    return replies[0];
}

afterEach(() => {
    vi.useRealTimers();
});

describe("terminalSuggest validation and fallbacks", () => {
    it("requires a logged-in session", async () => {
        const { ctx, suggest } = makeContext({ terminal: makeInteractive(), terminalContext: null });
        expect(await call(ctx, ["term", "dc ps ", 6])).toEqual({ ok: false, msg: "You are not logged in.", msgi18n: true });
        expect(suggest).not.toHaveBeenCalled();
    });

    it("validates input types and cursor values", async () => {
        const { ctx, suggest } = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        expect(await call(ctx, [42, "dc ", 3])).toMatchObject({ ok: false, msg: "Terminal name must be a string." });
        expect(await call(ctx, ["console", 5, 3])).toMatchObject({ ok: false, msg: "Line must be a string." });
        expect(await call(ctx, ["console", "dc ", Number.NaN])).toMatchObject({ ok: false, msg: "Cursor must be a number." });
        expect(await call(ctx, ["console", "dc ", "3"])).toMatchObject({ ok: false, msg: "Cursor must be a number." });
        expect(suggest).not.toHaveBeenCalled();
    });

    it("returns a graceful fallback when the terminal is missing", async () => {
        const { ctx, suggest } = makeContext({ userID: 1, role: "admin", terminal: undefined, terminalContext: null });
        expect(await call(ctx, ["missing", "dc ps ", 99])).toEqual({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(await call(ctx, ["missing", "dc ps ", -4])).toMatchObject({ start: 0, end: 0, fallback: true });
        expect(suggest).not.toHaveBeenCalled();
    });

    it("rejects non-shell terminals after authorization", async () => {
        const { ctx, suggest } = makeContext({
            userID: 1,
            role: "admin",
            terminal: makePlain(true),
            terminalContext: null,
        });
        expect(await call(ctx, ["op", "dc ps ", 6])).toMatchObject({ ok: true, fallback: true, suggestions: [], start: 6, end: 6 });
        expect(suggest).not.toHaveBeenCalled();
        const rejected = makeContext({ userID: 1, role: "admin", terminal: makePlain(false), terminalContext: null });
        expect(await call(rejected.ctx, ["op", "dc ps ", 6])).toMatchObject({ ok: true, fallback: true, suggestions: [] });
        expect(rejected.suggest).not.toHaveBeenCalled();
    });
});

describe("terminalSuggest access control and console", () => {
    it("requires admin for the MainTerminal and enforces console enablement", async () => {
        const nonAdmin = makeContext({ userID: 2, role: "user", terminal: makeMain(), terminalContext: null });
        expect(await call(nonAdmin.ctx, ["console", "dc ", 3])).toEqual({
            ok: true,
            suggestions: [],
            start: 3,
            end: 3,
            fallback: true,
            source: "none",
        });
        expect(nonAdmin.suggest).not.toHaveBeenCalled();

        const envDisabled = makeContext({
            userID: 1,
            role: "admin",
            terminal: makeMain(),
            terminalContext: null,
            consoleConfig: false,
        });
        expect(await call(envDisabled.ctx, ["console", "dc ", 3])).toMatchObject({ ok: false, msg: "Console is not enabled." });
        expect(envDisabled.suggest).not.toHaveBeenCalled();

        const settingDisabled = makeContext({
            userID: 1,
            role: "admin",
            terminal: makeMain(),
            terminalContext: null,
            consoleSetting: false,
        });
        expect(await call(settingDisabled.ctx, ["console", "dc ", 3])).toMatchObject({ ok: false, msg: "Console is not enabled." });
        expect(settingDisabled.suggest).not.toHaveBeenCalled();

        const allowed = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        const response = await call(allowed.ctx, ["console", "dc ps we", 99]);
        expect(response).toMatchObject({ ok: true, fallback: false });
        expect(allowed.suggest).toHaveBeenCalledOnce();
        expect(allowed.suggest.mock.calls[0][0]).toMatchObject({
            terminal: expect.any(Object),
            terminalName: "console",
            line: "dc ps we",
            cursor: 8,
            endpoint: "",
            user: { id: 1, role: "admin" },
        });
    });

    it("enforces the console kill-switch on a peer-authorized console query", async () => {
        const disabled = makeContext({
            peerAuthorized: true,
            terminal: makeMain(),
            terminalContext: null,
            consoleConfig: false,
        });
        expect(await call(disabled.ctx, ["console", "dc ", 3])).toMatchObject({ ok: false, msg: "Console is not enabled." });
        expect(disabled.suggest).not.toHaveBeenCalled();

        const allowed = makeContext({ peerAuthorized: true, terminal: makeMain(), terminalContext: null, endpoint: "node-a" });
        await call(allowed.ctx, ["console", "dc ", 3]);
        expect(allowed.suggest).toHaveBeenCalledOnce();
        expect(allowed.suggest.mock.calls[0][0]).toMatchObject({ user: undefined, endpoint: "node-a" });
    });

    it("requires matching terminal context and stack Manage for non-admin container users, then falls back", async () => {
        const allowed = makeContext({
            userID: 2,
            role: "user",
            terminal: makeInteractive(),
            allowedStack: true,
        });
        expect(await call(allowed.ctx, ["exec-1", "dc ps ", 6])).toMatchObject({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(allowed.requireStackAccess).toHaveBeenCalledWith(2, "", "demo", "manage");
        expect(allowed.suggest).not.toHaveBeenCalled();

        const mismatch = makeContext({
            userID: 2,
            role: "user",
            terminal: makeInteractive(),
            allowedStack: true,
            terminalContext: { endpoint: "node-b", stackName: "demo" },
        });
        expect(await call(mismatch.ctx, ["exec-1", "dc ps ", 6])).toMatchObject({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(mismatch.suggest).not.toHaveBeenCalled();

        const missing = makeContext({
            userID: 2,
            role: "user",
            terminal: makeInteractive(),
            terminalContext: null,
            allowedStack: true,
        });
        expect(await call(missing.ctx, ["exec-1", "dc ps ", 6])).toMatchObject({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });

        const denied = makeContext({ userID: 2, role: "user", terminal: makeInteractive(), allowedStack: false });
        expect(await call(denied.ctx, ["exec-1", "dc ps ", 6])).toMatchObject({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(denied.requireStackAccess).toHaveBeenCalledWith(2, "", "demo", "manage");
        expect(denied.suggest).not.toHaveBeenCalled();
    });

    it("returns the same fallback for missing and unauthorized terminals", async () => {
        const missing = makeContext({ userID: 2, role: "user", terminal: undefined, terminalContext: null, allowedStack: true });
        const main = makeContext({ userID: 2, role: "user", terminal: makeMain(), terminalContext: null, allowedStack: true });
        const mismatch = makeContext({
            userID: 2,
            role: "user",
            terminal: makeInteractive(),
            allowedStack: true,
            terminalContext: { endpoint: "node-b", stackName: "demo" },
        });
        const denied = makeContext({ userID: 2, role: "user", terminal: makeInteractive(), allowedStack: false });
        const responses = await Promise.all([missing, main, mismatch, denied].map((context) => call(context.ctx, ["exec-1", "dc ps ", 6])));
        for (const response of responses) {
            expect(response).toEqual({ ok: true, suggestions: [], start: 6, end: 6, fallback: true, source: "none" });
        }
        expect(missing.suggest).not.toHaveBeenCalled();
        expect(main.suggest).not.toHaveBeenCalled();
        expect(mismatch.suggest).not.toHaveBeenCalled();
        expect(denied.suggest).not.toHaveBeenCalled();
    });

    it("lets admins and peer sessions query the host console without a registered context", async () => {
        const admin = makeContext({
            userID: 1,
            role: "admin",
            terminal: makeMain(),
            terminalContext: null,
        });
        await call(admin.ctx, ["console", "dc ps ", 6]);
        expect(admin.suggest).toHaveBeenCalledOnce();

        const peer = makeContext({ peerAuthorized: true, terminal: makeMain(), terminalContext: null });
        await call(peer.ctx, ["console", "dc ps ", 6]);
        expect(peer.suggest).toHaveBeenCalledOnce();
        expect(peer.suggest.mock.calls[0][0]).toMatchObject({ user: undefined });
    });

    it("treats the MainTerminal as input-capable and falls back for container interactive terminals", async () => {
        const main = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        expect(await call(main.ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: true, fallback: false });
        expect(main.suggest).toHaveBeenCalledOnce();

        const container = makeContext({
            userID: 1,
            role: "admin",
            terminal: makeInteractive(false),
            terminalContext: null,
        });
        expect(await call(container.ctx, ["exec-1", "dc ps ", 6])).toEqual({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(container.suggest).not.toHaveBeenCalled();
    });

    it("falls back when more than one client is connected to the terminal", async () => {
        const terminal = makeMain();
        Object.defineProperty(terminal, "sinkList", {
            value: {
                a: { isConnected: () => true },
                b: { isConnected: () => true },
            },
            configurable: true,
        });
        const shared = makeContext({ userID: 1, role: "admin", terminal, terminalContext: null });
        expect(await call(shared.ctx, ["console", "dc ps ", 6])).toEqual({
            ok: true,
            suggestions: [],
            start: 6,
            end: 6,
            fallback: true,
            source: "none",
        });
        expect(shared.suggest).not.toHaveBeenCalled();

        Object.defineProperty(terminal, "sinkList", {
            value: {
                a: { isConnected: () => true },
                b: { isConnected: () => false },
            },
            configurable: true,
        });
        const solo = makeContext({ userID: 1, role: "admin", terminal, terminalContext: null });
        expect(await call(solo.ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: true, fallback: false });
        expect(solo.suggest).toHaveBeenCalledOnce();
    });
});

describe("terminalSuggest bounds, rate limiting and privacy", () => {
    it("falls back on oversized lines and clamps the fallback cursor", async () => {
        const { ctx, suggest } = makeContext({ userID: 1, role: "admin", terminal: makeInteractive(), terminalContext: null });
        const line = "dc ps " + "x".repeat(TERMINAL_SUGGEST_MAX_LINE_LENGTH);
        expect(await call(ctx, ["exec-1", line, 10])).toMatchObject({ ok: true, fallback: true, suggestions: [], start: 10, end: 10 });
        expect(await call(ctx, ["exec-1", line, line.length])).toMatchObject({
            start: line.length,
            end: line.length,
        });
        expect(suggest).not.toHaveBeenCalled();
    });

    it("rate-limits bursts per session without breaking the next window", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
        const { ctx, suggest } = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        for (let index = 0; index < 40; index += 1) {
            await call(ctx, ["console", "dc ps ", 6]);
        }
        expect(suggest).toHaveBeenCalledTimes(40);
        expect(await call(ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: true, fallback: true, suggestions: [] });
        expect(suggest).toHaveBeenCalledTimes(40);
        vi.advanceTimersByTime(1001);
        expect(await call(ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: true, fallback: false });
        expect(suggest).toHaveBeenCalledTimes(41);
    });

    it("returns a fallback when the suggestion service is unavailable or throws", async () => {
        const missing = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        (missing.runtime as { terminalSuggest?: unknown }).terminalSuggest = undefined;
        expect(await call(missing.ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: true, fallback: true, suggestions: [] });

        const failing = makeContext({
            userID: 1,
            role: "admin",
            terminal: makeMain(),
            terminalContext: null,
            suggest: async () => {
                throw new Error("suggest failed");
            },
        });
        expect(await call(failing.ctx, ["console", "dc ps ", 6])).toMatchObject({ ok: false, msg: "suggest failed" });
    });

    it("does not log the submitted command line", async () => {
        const spies = [vi.spyOn(log, "debug"), vi.spyOn(log, "info"), vi.spyOn(log, "warn"), vi.spyOn(log, "error")];
        const { ctx } = makeContext({ userID: 1, role: "admin", terminal: makeMain(), terminalContext: null });
        await call(ctx, ["console", "dc up PASSWORD=super-secret", 26]);
        for (const spy of spies) {
            for (const callArgs of spy.mock.calls) {
                expect(callArgs.join(" ")).not.toContain("super-secret");
            }
            spy.mockRestore();
        }
    });
});
