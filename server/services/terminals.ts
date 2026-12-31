import * as os from "node:os";
import * as path from "node:path";
import * as pty from "@homebridge/node-pty-prebuilt-multiarch";
import { sync as commandExistsSync } from "command-exists";
import { LimitQueue } from "../utils/limit-queue";
import { log } from "../log";
import { PROGRESS_TERMINAL_ROWS, TERMINAL_COLS, TERMINAL_ROWS } from "../../common/util-common";

function normalizeTerminalPath(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Transport-neutral view of a connected client for terminal streaming.
 * A WS session implements this and maps callbacks to agentEvent pushes.
 */
export interface TerminalSink {
    id: string;
    endpoint: string;
    isConnected(): boolean;
    onTerminalWrite(terminalName: string, data: string): void;
    onTerminalExit(terminalName: string, exitCode: number): void;
}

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
    protected _ptyProcess?: pty.IPty;
    protected buffer: LimitQueue<string> = new LimitQueue(100);
    protected _name: string;

    protected file: string;
    protected args: string | string[];
    protected cwd: string;
    protected callback?: (exitCode: number) => void;

    protected _rows: number = TERMINAL_ROWS;
    protected _cols: number = TERMINAL_COLS;

    public enableKeepAlive: boolean = false;
    protected keepAliveInterval?: ReturnType<typeof setInterval>;
    protected kickDisconnectedClientsInterval?: ReturnType<typeof setInterval>;

    /**
     * True for terminals that back a user-facing stack operation: keystrokes
     * from the terminal view are forwarded to the PTY, so Ctrl-C is a real
     * SIGINT for docker compose and its build workers.
     */
    public acceptsInput: boolean = false;

    protected _interrupted: boolean = false;
    protected readonly _startedAt: number = Date.now();
    protected forceKillTimeout?: ReturnType<typeof setTimeout>;
    protected disposed: boolean = false;

    /** How long a SIGINT gets before the PTY is killed outright. */
    protected static readonly INTERRUPT_GRACE_MS = 10 * 1000;

    protected sinkList: Record<string, TerminalSink> = {};

    constructor(
        protected service: TerminalService,
        name: string,
        file: string,
        args: string | string[],
        cwd: string,
    ) {
        this._name = name;
        this.file = file;
        this.args = args;
        this.cwd = cwd;
        service.register(this);
    }

    get rows() {
        return this._rows;
    }

    set rows(rows: number) {
        this._rows = rows;
        try {
            this._ptyProcess?.resize(this.cols, this.rows);
        } catch (e) {
            if (e instanceof Error) {
                log.debug("Terminal", "Failed to resize terminal: " + e.message);
            }
        }
    }

    get cols() {
        return this._cols;
    }

    set cols(cols: number) {
        this._cols = cols;
        log.debug("Terminal", `Terminal cols: ${this._cols}`);
        try {
            this._ptyProcess?.resize(this.cols, this.rows);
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

    /** Working directory the terminal process was started in. */
    get workingDirectory(): string {
        return this.cwd;
    }

    /** Human readable command line, shown above the terminal in the UI. */
    get commandLine(): string {
        const args = Array.isArray(this.args) ? this.args : [this.args];
        return [this.file, ...args].join(" ");
    }

    /** Forward keystrokes to the PTY (only meaningful for acceptsInput terminals). */
    public write(input: string) {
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
    public interrupt(): boolean {
        if (!this._ptyProcess) {
            return false;
        }

        this._interrupted = true;
        this._ptyProcess.write("\x03");

        clearTimeout(this.forceKillTimeout);
        this.forceKillTimeout = setTimeout(() => {
            log.debug("Terminal", `Terminal ${this.name} ignored SIGINT, killing it`);
            this.killPty("SIGKILL");
        }, Terminal.INTERRUPT_GRACE_MS);

        return true;
    }

    public start() {
        if (this._ptyProcess) {
            return;
        }

        this.kickDisconnectedClientsInterval = setInterval(() => {
            for (const sinkID in this.sinkList) {
                const sink = this.sinkList[sinkID];
                if (!sink.isConnected()) {
                    log.debug("Terminal", "Kicking disconnected client " + sink.id + " from terminal " + this.name);
                    this.leave(sink);
                }
            }
        }, 60 * 1000);

        if (this.enableKeepAlive) {
            log.debug("Terminal", "Keep alive enabled for terminal " + this.name);

            // Close if there are no clients
            this.keepAliveInterval = setInterval(() => {
                const numClients = Object.keys(this.sinkList).length;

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
                // NOT this terminal's id.
                name: "xterm-256color",
                cwd: this.cwd,
                cols: TERMINAL_COLS,
                rows: this.rows,
            });

            // On Data
            this._ptyProcess.onData((data) => {
                this.buffer.pushItem(data);

                for (const sinkID in this.sinkList) {
                    const sink = this.sinkList[sinkID];
                    sink.onTerminalWrite(this.name, data);
                }
            });

            // On Exit
            this._ptyProcess.onExit(this.exit);
        } catch (error) {
            if (error instanceof Error) {
                clearInterval(this.keepAliveInterval);
                clearInterval(this.kickDisconnectedClientsInterval);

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
    protected exit = (res: { exitCode: number; signal?: number | undefined }) => {
        if (this.disposed) {
            return;
        }

        for (const sinkID in this.sinkList) {
            const sink = this.sinkList[sinkID];
            sink.onTerminalExit(this.name, res.exitCode);
        }

        // Remove all clients
        this.sinkList = {};

        this.service.unregister(this);
        log.debug("Terminal", "Terminal " + this.name + " exited with code " + res.exitCode);

        clearInterval(this.keepAliveInterval);
        clearInterval(this.kickDisconnectedClientsInterval);
        clearTimeout(this.forceKillTimeout);

        if (this.callback) {
            this.callback(res.exitCode);
        }
    };

    public onExit(callback: (exitCode: number) => void) {
        this.callback = callback;
    }

    public join(sink: TerminalSink) {
        this.sinkList[sink.id] = sink;
    }

    public leave(sink: TerminalSink) {
        delete this.sinkList[sink.id];
    }

    public leaveById(sinkId: string) {
        delete this.sinkList[sinkId];
    }

    /** Number of connected clients currently attached to this PTY. */
    public get connectedClientCount(): number {
        let count = 0;
        for (const sink of Object.values(this.sinkList ?? {})) {
            if (sink.isConnected()) {
                count += 1;
            }
        }
        return count;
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
    getBuffer(): string {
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

    /** Tear the terminal down for process shutdown / dev reload. */
    public dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        clearInterval(this.keepAliveInterval);
        clearInterval(this.kickDisconnectedClientsInterval);
        clearTimeout(this.forceKillTimeout);
        this.callback = undefined;
        this.sinkList = {};
        this.service.unregister(this);
        this.killPty("SIGKILL");
        this._ptyProcess = undefined;
    }

    /**
     * Kill the PTY leader and its process group. Ctrl-C on a tty already
     * reaches the foreground group; a hard kill must target the whole group
     * (docker compose plus build/logs children) or orphaned children survive.
     */
    protected killPty(signal: NodeJS.Signals) {
        const ptyProcess = this._ptyProcess;
        if (!ptyProcess) {
            return;
        }
        try {
            if (process.platform !== "win32") {
                // node-pty forks the child as a session/process-group leader.
                process.kill(-ptyProcess.pid, signal);
                return;
            }
        } catch {
            // fall through to node-pty's own kill (process already gone, etc.)
        }
        try {
            ptyProcess.kill(signal);
        } catch (e) {
            if (e instanceof Error) {
                log.debug("Terminal", "Failed to kill terminal: " + e.message);
            }
        }
    }

    /** Hard-stop the PTY (used by bounded non-interactive callers). */
    public forceKill() {
        this._interrupted = true;
        this.killPty("SIGKILL");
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
 * User interactive terminal that uses bash or powershell.
 */
export class MainTerminal extends InteractiveTerminal {
    /**
     * Best-effort command reconstruction for the audit trail.
     */
    public auditSink?: (line: string) => void;

    protected lineBuffer: string = "";

    constructor(service: TerminalService, name: string) {
        let shell;

        // Throw an error if console is not enabled
        if (!service.enableConsole) {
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
        super(service, name, shell, [], service.stacksDir);
    }

    public write(input: string) {
        super.write(input);
        this.feedAuditBuffer(input);
    }

    /**
     * Accumulate printable characters until Enter; flush the line to the
     * audit sink. Backspace/Delete shrink the buffer, Ctrl-C discards it,
     * Tab and escape sequences (arrows etc.) are ignored.
     */
    protected feedAuditBuffer(input: string) {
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
                // Completion inserts come back as PTY output, not input.
            } else if (code >= 32) {
                this.lineBuffer += ch;
            }
        }

        if (this.lineBuffer.length > 4000) {
            this.lineBuffer = this.lineBuffer.slice(-4000);
        }
    }
}

/**
 * Process-wide terminal registry. A single instance lives on the Nitro
 * runtime and is disposed on shutdown/dev reload.
 */
export class TerminalService {
    private terminalMap: Map<string, Terminal> = new Map();

    constructor(
        readonly stacksDir: string,
        readonly enableConsole: boolean,
    ) {}

    register(terminal: Terminal) {
        this.terminalMap.set(terminal.name, terminal);
    }

    unregister(terminal: Terminal) {
        if (this.terminalMap.get(terminal.name) === terminal) {
            this.terminalMap.delete(terminal.name);
        }
    }

    /** Get a running and non-exited terminal */
    getTerminal(name: string): Terminal | undefined {
        return this.terminalMap.get(name);
    }

    /**
     * True while any active terminal (compose operation, container shell or log
     * viewer) runs inside the given stack directory. Auto-sleep uses this to
     * avoid stopping a stack a user is currently interacting with.
     */
    hasActiveTerminalForPath(dir: string): boolean {
        const target = normalizeTerminalPath(dir);
        for (const terminal of this.terminalMap.values()) {
            if (normalizeTerminalPath(terminal.workingDirectory) === target) {
                return true;
            }
        }
        return false;
    }

    getOrCreateTerminal(name: string, file: string, args: string | string[], cwd: string): Terminal {
        // Since exited terminals are removed from the map, it is safe to get
        // the terminal from the map.
        let terminal = this.getTerminal(name);
        if (!terminal) {
            terminal = new Terminal(this, name, file, args, cwd);
        }
        return terminal;
    }

    exec(sink: TerminalSink | undefined, terminalName: string, file: string, args: string | string[], cwd: string): Promise<number> {
        return new Promise((resolve, reject) => {
            if (this.terminalMap.has(terminalName)) {
                // An Error (not a bare string): callbackError only reports
                // Error instances, otherwise the client waits forever.
                reject(new Error("Another operation is already running, please try again later."));
                return;
            }

            const terminal = new Terminal(this, terminalName, file, args, cwd);
            terminal.rows = PROGRESS_TERMINAL_ROWS;
            // Stack operations are user-facing: the terminal view may send
            // keystrokes (Ctrl-C in particular) straight to docker compose.
            terminal.acceptsInput = true;

            if (sink) {
                terminal.join(sink);
            }

            terminal.onExit((exitCode: number) => {
                if (terminal.interrupted) {
                    reject(new TerminalInterruptedError());
                } else {
                    resolve(exitCode);
                }
            });
            terminal.start();
        });
    }

    getTerminalCount() {
        return this.terminalMap.size;
    }

    leaveAllSink(sinkId: string) {
        for (const terminal of this.terminalMap.values()) {
            terminal.leaveById(sinkId);
        }
    }

    /** Kill all PTYs and clear timers (shutdown + dev reload). */
    disposeAll() {
        for (const terminal of Array.from(this.terminalMap.values())) {
            terminal.dispose();
        }
        this.terminalMap.clear();
    }
}
