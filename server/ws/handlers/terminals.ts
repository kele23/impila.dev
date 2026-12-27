import { callbackError, checkLogin, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import { InteractiveTerminal, MainTerminal, Terminal } from "../../services/terminals";
import { log } from "../../log";
import type { Runtime } from "../../runtime";

interface ConsoleState {
    enabled: boolean;
    reason: "ok" | "env-disabled" | "settings-disabled";
}

/**
 * Effective console availability: the deployment-level flag (env/CLI) is
 * the hard master switch; the runtime setting lets the admin turn the
 * privileged host console off from the web UI without restarting.
 */
async function consoleState(runtime: Runtime): Promise<ConsoleState> {
    if (!runtime.config.enableConsole) {
        return {
            enabled: false,
            reason: "env-disabled",
        };
    }
    if ((await runtime.settings.get("consoleAllow")) === false) {
        return {
            enabled: false,
            reason: "settings-disabled",
        };
    }
    return {
        enabled: true,
        reason: "ok",
    };
}

const terminalInput: RpcHandler = async (ctx, args, reply) => {
    const [terminalName, cmd] = args;
    try {
        checkLogin(ctx.session);

        if (typeof terminalName !== "string") {
            throw new Error("Terminal name must be a string.");
        }

        if (typeof cmd !== "string") {
            throw new Error("Command must be a string.");
        }

        const terminal = ctx.runtime.terminalService.getTerminal(terminalName);
        if (terminal instanceof MainTerminal) {
            const state = await consoleState(ctx.runtime);
            if (!state.enabled) {
                throw new ValidationError("Console is not enabled.");
            }
        }
        // Interactive terminals always accept input; stack operation
        // terminals opt in so Ctrl-C reaches docker compose.
        if (terminal && (terminal instanceof InteractiveTerminal || terminal.acceptsInput)) {
            terminal.write(cmd);
        } else {
            throw new Error("Terminal not found or it does not accept input.");
        }
    } catch (e) {
        callbackError(e, reply);
    }
};

const mainTerminal: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);

        const state = await consoleState(ctx.runtime);
        if (!state.enabled) {
            throw new ValidationError("Console is not enabled.");
        }

        // Force one main terminal for now
        const terminalName = "console";

        log.debug("mainTerminal", "Terminal name: " + terminalName);

        let terminal = ctx.runtime.terminalService.getTerminal(terminalName);

        if (!terminal) {
            terminal = new MainTerminal(ctx.runtime.terminalService, terminalName);
            terminal.rows = 50;
            log.debug("mainTerminal", "Terminal created");
        }

        if (terminal instanceof MainTerminal) {
            // Last client to open the console owns the audit sink;
            // the console is a single shared shell by design.
            const actor = { userId: ctx.session.userID };
            terminal.auditSink = (line: string) => {
                void ctx.runtime.consoleAudit.record(actor, ctx.session.endpoint ?? "", "command", { command: line });
            };
        }

        terminal.join(ctx.session);
        terminal.start();

        await ctx.runtime.consoleAudit.record({ userId: ctx.session.userID }, ctx.session.endpoint ?? "", "open-console");

        reply({
            ok: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const checkMainTerminal: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        const state = await consoleState(ctx.runtime);
        reply({
            ok: state.enabled,
            reason: state.reason,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const interactiveTerminal: RpcHandler = async (ctx, args, reply) => {
    const [stackName, serviceName, shell] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string.");
        }

        if (typeof serviceName !== "string") {
            throw new ValidationError("Service name must be a string.");
        }

        if (typeof shell !== "string") {
            throw new ValidationError("Shell must be a string.");
        }

        log.debug("interactiveTerminal", "Stack name: " + stackName);
        log.debug("interactiveTerminal", "Service name: " + serviceName);

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.joinContainerTerminal(ctx.session, serviceName, shell);

        await ctx.runtime.consoleAudit.record({ userId: ctx.session.userID }, ctx.session.endpoint ?? "", "open-exec", {
            stack: stackName,
            service: serviceName,
        });

        reply({
            ok: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const terminalJoin: RpcHandler = async (ctx, args, reply) => {
    const [terminalName] = args;
    try {
        checkLogin(ctx.session);
        if (typeof terminalName !== "string") {
            throw new ValidationError("Terminal name must be a string.");
        }

        const buffer = ctx.runtime.terminalService.getTerminal(terminalName)?.getBuffer() ?? "";

        if (!buffer) {
            log.debug("console", "No buffer found.");
        }

        reply({
            ok: true,
            buffer,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const leaveCombinedTerminal: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        log.debug("leaveCombinedTerminal", "Stack name: " + stackName);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string.");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.leaveCombinedTerminal(ctx.session);

        reply({
            ok: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const terminalResize: RpcHandler = async (ctx, args) => {
    const [terminalName, rows, cols] = args;
    log.info("terminalResize", `Terminal: ${terminalName}`);
    try {
        checkLogin(ctx.session);
        if (typeof terminalName !== "string") {
            throw new Error("Terminal name must be a string.");
        }

        if (typeof rows !== "number") {
            throw new Error("Command must be a number.");
        }
        if (typeof cols !== "number") {
            throw new Error("Command must be a number.");
        }

        const terminal = ctx.runtime.terminalService.getTerminal(terminalName);

        if (terminal instanceof Terminal) {
            terminal.rows = rows;
            terminal.cols = cols;
        } else {
            throw new Error(`${terminalName} Terminal not found.`);
        }
    } catch (e) {
        log.debug("terminalResize", `Error on ${terminalName}: ${e instanceof Error ? e.message : String(e)}`);
    }
};

export const terminalHandlers: Record<string, RpcHandler> = {
    terminalInput,
    mainTerminal,
    checkMainTerminal,
    interactiveTerminal,
    terminalJoin,
    leaveCombinedTerminal,
    terminalResize,
};
