import { DockgeServer } from "./dockge-server";
import * as os from "node:os";
import * as pty from "@homebridge/node-pty-prebuilt-multiarch";
import { LimitQueue } from "./utils/limit-queue";
import { DockgeSocket } from "./util-server";
import {
    PROGRESS_TERMINAL_ROWS,
    TERMINAL_COLS,
    TERMINAL_ROWS
} from "../common/util-common";
import { sync as commandExistsSync } from "command-exists";
import { log } from "./log";

/**
 * Raised when a stack operation is stopped on purpose (SIGINT from the
 * terminal or the Stop button), so callers can report "stopped" instead of
 * the generic "failed, check the output" error.
 */
export class TerminalInterruptedError extends Error {
    constructor(message = "Operation stopped by user.") {
        super(message);
    }
}

/**
 * Terminal for running commands, no user interaction
 */
export class Terminal {
    protected static terminalMap : Map<string, Terminal> = new Map();

    protected _ptyProcess? : pty.IPty;
    protected server : DockgeServer;
    protected buffer : LimitQueue<string> = new LimitQueue(100);
    protected _name : string;

    protected file : string;
    protected args : string | string[];
    protected cwd : string;
    protected callback? : (exitCode : number) => void;

    protected _rows : number = TERMINAL_ROWS;
    protected _cols : number = TERMINAL_COLS;

    public enableKeepAlive : boolean = false;
    protected keepAliveInterval? : NodeJS.Timeout;
    protected kickDisconnectedClientsInterval? : NodeJS.Timeout;

    /**
     * True for terminals that back a user-facing stack operation: keystrokes
     * from the terminal view are forwarded to the PTY, so Ctrl-C is a real
     * SIGINT for docker compose and its build workers.
     */
    public acceptsInput : boolean = false;

    protected _interrupted : boolean = false;
    protected readonly _startedAt : number = Date.now();
    protected forceKillTimeout? : NodeJS.Timeout;

    /** How long a SIGINT gets before the PTY is killed outright. */
    protected static readonly INTERRUPT_GRACE_MS = 10 * 1000;

    protected socketList : Record<string, DockgeSocket> = {};

    constructor(server : DockgeServer, name : string, file : string, args : string | string[], cwd : string) {
        this.server = server;
        this._name = name;
        //this._name = "terminal-" + Date.now() + "-" + getCryptoRandomInt(0, 1000000);
        this.file = file;
        this.args = args;
        this.cwd = cwd;

        Terminal.terminalMap.set(this.name, this);
    }

    get rows() {
        return this._rows;
    }

    set rows(rows : number) {
        this._rows = rows;
        try {
            this.ptyProcess?.resize(this.cols, this.rows);
        } catch (e) {
            if (e instanceof Error) {
                log.debug("Terminal", "Failed to resize terminal: " + e.message);
            }
        }
    }

    get cols() {
        return this._cols;
    }

    set cols(cols : number) {
        this._cols = cols;
        log.debug("Terminal", `Terminal cols: ${this._cols}`); // Added to check if cols is being set when changing terminal size.
        try {
            this.ptyProcess?.resize(this.cols, this.rows);
        } catch (e) {
            if (e instanceof Error) {
                log.debug("Terminal", "Failed to resize terminal: " + e.message);
            }
        }
    }

    get interrupted() {
        return this._interrupted;
    }

    get startedAt() {
        return this._startedAt;
    }

    /** Human readable command line, shown above the terminal in the UI. */
    get commandLine() : string {
        const args = Array.isArray(this.args) ? this.args : [ this.args ];
        return [ this.file, ...args ].join(" ");
    }

    /** Forward keystrokes to the PTY (only meaningful for acceptsInput terminals). */
    public write(input : string) {
        // Ctrl-C typed in a stack terminal means "stop": same outcome as the
        // Stop button, including the SIGKILL escalation if it is ignored.
        if (this.acceptsInput && input.includes("\x03")) {
            this.interrupt();
            return;
        }

        this.ptyProcess?.write(input);
    }

    /**
     * Ask the running command to stop. Ctrl-C goes through the tty, so it
     * reaches the whole foreground process group (docker compose plus its
     * build workers), which killing the pty leader alone would miss. If the
     * command ignores SIGINT, the PTY is killed after a grace period.
     * @returns true when a running PTY was signalled.
     */
    public interrupt() : boolean {
        if (!this._ptyProcess) {
            return false;
        }

        this._interrupted = true;
        this._ptyProcess.write("\x03");

        clearTimeout(this.forceKillTimeout);
        this.forceKillTimeout = setTimeout(() => {
            log.debug("Terminal", `Terminal ${this.name} ignored SIGINT, killing it`);
            try {
                this._ptyProcess?.kill("SIGKILL");
            } catch (e) {
                if (e instanceof Error) {
                    log.debug("Terminal", "Failed to kill terminal: " + e.message);
                }
            }
        }, Terminal.INTERRUPT_GRACE_MS);

        return true;
    }

    public start() {
        if (this._ptyProcess) {
            return;
        }

        this.kickDisconnectedClientsInterval = setInterval(() => {
            for (const socketID in this.socketList) {
                const socket = this.socketList[socketID];
                if (!socket.connected) {
                    log.debug("Terminal", "Kicking disconnected client " + socket.id + " from terminal " + this.name);
                    this.leave(socket);
                }
            }
        }, 60 * 1000);

        if (this.enableKeepAlive) {
            log.debug("Terminal", "Keep alive enabled for terminal " + this.name);

            // Close if there is no clients
            this.keepAliveInterval = setInterval(() => {
                const numClients = Object.keys(this.socketList).length;

                if (numClients === 0) {
                    log.debug("Terminal", "Terminal " + this.name + " has no client, closing...");
                    this.close();
                } else {
                    log.debug("Terminal", "Terminal " + this.name + " has " + numClients + " client(s)");
                }
            }, 60 * 1000);
        } else {
            log.debug("Terminal", "Keep alive disabled for terminal " + this.name);
        }

        try {
            this._ptyProcess = pty.spawn(this.file, this.args, {
                // node-pty's `name` option is the TERM environment variable value,
                // NOT this terminal's id. Using the internal name here (e.g. "console",
                // "container-exec-...") points bash/readline/TUIs at a terminfo entry
                // that does not exist, breaking redraw, colors and completion.
                name: "xterm-256color",
                cwd: this.cwd,
                cols: TERMINAL_COLS,
                rows: this.rows,
            });

            // On Data
            this._ptyProcess.onData((data) => {
                this.buffer.pushItem(data);

                for (const socketID in this.socketList) {
                    const socket = this.socketList[socketID];
                    socket.emitAgent("terminalWrite", this.name, data);
                }
            });

            // On Exit
            this._ptyProcess.onExit(this.exit);
        } catch (error) {
            if (error instanceof Error) {
                clearInterval(this.keepAliveInterval);

                log.error("Terminal", "Failed to start terminal: " + error.message);
                const exitCode = Number(error.message.split(" ").pop());
                this.exit({
                    exitCode,
                });
            }
        }
    }

    /**
     * Exit event handler
     * @param res
     */
    protected exit = (res : {exitCode: number, signal?: number | undefined}) => {
        for (const socketID in this.socketList) {
            const socket = this.socketList[socketID];
            socket.emitAgent("terminalExit", this.name, res.exitCode);
        }

        // Remove all clients
        this.socketList = {};

        Terminal.terminalMap.delete(this.name);
        log.debug("Terminal", "Terminal " + this.name + " exited with code " + res.exitCode);

        clearInterval(this.keepAliveInterval);
        clearInterval(this.kickDisconnectedClientsInterval);
        clearTimeout(this.forceKillTimeout);

        if (this.callback) {
            this.callback(res.exitCode);
        }
    };

    public onExit(callback : (exitCode : number) => void) {
        this.callback = callback;
    }

    public join(socket : DockgeSocket) {
        this.socketList[socket.id] = socket;
    }

    public leave(socket : DockgeSocket) {
        delete this.socketList[socket.id];
    }

    public get ptyProcess() {
        return this._ptyProcess;
    }

    public get name() {
        return this._name;
    }

    /**
     * Get the terminal output string
     */
    getBuffer() : string {
        if (this.buffer.length === 0) {
            return "";
        }
        return this.buffer.join("");
    }

    close() {
        clearInterval(this.keepAliveInterval);
        // Send Ctrl+C to the terminal
        this.ptyProcess?.write("\x03");
    }

    /**
     * Get a running and non-exited terminal
     * @param name
     */
    public static getTerminal(name : string) : Terminal | undefined {
        return Terminal.terminalMap.get(name);
    }

    public static getOrCreateTerminal(server : DockgeServer, name : string, file : string, args : string | string[], cwd : string) : Terminal {
        // Since exited terminal will be removed from the map, it is safe to get the terminal from the map
        let terminal = Terminal.getTerminal(name);
        if (!terminal) {
            terminal = new Terminal(server, name, file, args, cwd);
        }
        return terminal;
    }

    public static exec(server : DockgeServer, socket : DockgeSocket | undefined, terminalName : string, file : string, args : string | string[], cwd : string) : Promise<number> {
        return new Promise((resolve, reject) => {
            // check if terminal exists
            if (Terminal.terminalMap.has(terminalName)) {
                // An Error (not a bare string): callbackError only reports
                // Error instances, otherwise the client waits forever.
                reject(new Error("Another operation is already running, please try again later."));
                return;
            }

            let terminal = new Terminal(server, terminalName, file, args, cwd);
            terminal.rows = PROGRESS_TERMINAL_ROWS;
            // Stack operations are user-facing: the terminal view may send
            // keystrokes (Ctrl-C in particular) straight to docker compose.
            terminal.acceptsInput = true;

            if (socket) {
                terminal.join(socket);
            }

            terminal.onExit((exitCode : number) => {
                if (terminal.interrupted) {
                    reject(new TerminalInterruptedError());
                } else {
                    resolve(exitCode);
                }
            });
            terminal.start();
        });
    }

    public static getTerminalCount() {
        return Terminal.terminalMap.size;
    }
}

/**
 * Interactive terminal
 * Mainly used for container exec
 */
export class InteractiveTerminal extends Terminal {
    resetCWD() {
        const cwd = process.cwd();
        this.ptyProcess?.write(`cd "${cwd}"\r`);
    }
}

/**
 * User interactive terminal that use bash or powershell with limited commands such as docker, ls, cd, dir
 */
export class MainTerminal extends InteractiveTerminal {
    /**
     * Best-effort command reconstruction for the audit trail.
     *
     * Raw pass-through means we receive keystrokes, so mid-line editing with
     * arrows, Ctrl-R or Tab-inserted text cannot be reproduced perfectly —
     * the sink is documented as best-effort, never a forensic source.
     */
    public auditSink? : (line : string) => void;

    protected lineBuffer : string = "";

    constructor(server : DockgeServer, name : string) {
        let shell;

        // Throw an error if console is not enabled
        if (!server.config.enableConsole) {
            throw new Error("Console is not enabled.");
        }

        if (os.platform() === "win32") {
            if (commandExistsSync("pwsh.exe")) {
                shell = "pwsh.exe";
            } else {
                shell = "powershell.exe";
            }
        } else {
            shell = "bash";
        }
        super(server, name, shell, [], server.stacksDir);
    }

    public write(input : string) {
        super.write(input);
        this.feedAuditBuffer(input);
    }

    /**
     * Accumulate printable characters until Enter; flush the line to the
     * audit sink. Backspace/Delete shrink the buffer, Ctrl-C discards it,
     * Tab and escape sequences (arrows etc.) are ignored.
     */
    protected feedAuditBuffer(input : string) {
        for (const ch of input) {
            const code = ch.codePointAt(0) ?? 0;

            if (ch === "\r" || ch === "\n") {
                const line = this.lineBuffer.trim();
                this.lineBuffer = "";
                if (line.length > 0 && this.auditSink) {
                    this.auditSink(line);
                }
            } else if (ch === "\u007F" || ch === "\b") {
                this.lineBuffer = this.lineBuffer.slice(0, -1);
            } else if (ch === "\u0003" || ch === "\u0015") {
                // Ctrl-C / Ctrl-U
                this.lineBuffer = "";
            } else if (ch === "\t") {
                // Completion inserts come back as PTY output, not input;
                // the inserted text simply is not captured here (best-effort).
            } else if (code >= 32) {
                this.lineBuffer += ch;
            }
        }

        if (this.lineBuffer.length > 4000) {
            this.lineBuffer = this.lineBuffer.slice(-4000);
        }
    }
}
