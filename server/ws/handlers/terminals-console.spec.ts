import { describe, expect, it, vi } from "vitest";
import { terminalHandlers } from "./terminals";
import type { RpcContext } from "../context";
import { MainTerminal } from "../../services/terminals";

function makeTerminal() {
    const terminal = Object.create(MainTerminal.prototype) as MainTerminal;
    const write = vi.fn();
    (terminal as unknown as { write: ReturnType<typeof vi.fn> }).write = write;
    return { terminal, write };
}

function makeContext(consoleAllowed: boolean, terminal: MainTerminal) {
    const runtime = {
        config: { enableConsole: true },
        settings: { get: vi.fn(async (key: string) => (key === "consoleAllow" ? consoleAllowed : undefined)) },
        terminalService: { getTerminal: vi.fn(() => terminal) },
    };
    const session = { userID: 1, endpoint: "" };
    return { runtime, ctx: { runtime, session } as unknown as RpcContext };
}

describe("console kill-switch", () => {
    it("stops accepting input on an already-open console when the runtime setting disables it", async () => {
        const { terminal, write } = makeTerminal();
        const { runtime, ctx } = makeContext(false, terminal);
        const replies: unknown[] = [];
        await terminalHandlers.terminalInput(ctx, ["console", "docker ps\n"], (...args: unknown[]) => replies.push(args[0]));
        expect(replies[0]).toMatchObject({ ok: false, msg: "Console is not enabled." });
        expect(write).not.toHaveBeenCalled();
        expect(runtime.settings.get).toHaveBeenCalledWith("consoleAllow");
    });

    it("still accepts input when the console is enabled", async () => {
        const { terminal, write } = makeTerminal();
        const { ctx } = makeContext(true, terminal);
        const replies: unknown[] = [];
        await terminalHandlers.terminalInput(ctx, ["console", "ls\n"], (...args: unknown[]) => replies.push(args[0]));
        expect(replies[0]).toBeUndefined();
        expect(write).toHaveBeenCalledWith("ls\n");
    });
});
