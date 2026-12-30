import fs, { promises as fsAsync } from "node:fs";
import * as path from "node:path";
import yaml from "yaml";
import { log } from "../log";
import { ValidationError } from "../util";
import {
    acceptedComposeFileNames,
    COMBINED_TERMINAL_COLS,
    COMBINED_TERMINAL_ROWS,
    CREATED_FILE,
    CREATED_STACK,
    EXITED,
    getCombinedTerminalName,
    getComposeTerminalName,
    getContainerExecTerminalName,
    RUNNING,
    TERMINAL_ROWS,
    UNKNOWN,
} from "../../common/util-common";
import { InteractiveTerminal, TerminalService, type TerminalSink } from "./terminals";
import type { SettingsService } from "./settings";
import { runCommand } from "./commands";
import { getComposeCommandArgs } from "../../common/compose-command";
import { isCanonicalComposeFile, isCanonicalRootFile, isStackEnvFile } from "../../common/stack-file-policy";
import { detectOwnComposeProject } from "./self-stack";
import { assertStackMutable, assertStackNameNotReserved, readManagedStackMarker } from "./managed-stack";
import { getActiveLogRotationConfig, getLogRotationComposeFiles } from "./log-rotation-override";

async function fileExists(file: string): Promise<boolean> {
    try {
        await fsAsync.access(file, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
}

export class Stack {
    name: string;
    _status: number = UNKNOWN;
    _composeYAML?: string;
    _composeENV?: string;
    _configFilePath?: string;
    _composeFileName: string = "compose.yaml";

    constructor(
        protected service: StackService,
        name: string,
        composeYAML?: string,
        composeENV?: string,
        skipFSOperations = false,
    ) {
        this.name = name;
        this._composeYAML = composeYAML;
        this._composeENV = composeENV;

        if (!skipFSOperations) {
            // Check if compose file name is different from compose.yaml
            for (const filename of acceptedComposeFileNames) {
                if (fs.existsSync(path.join(this.path, filename))) {
                    this._composeFileName = filename;
                    break;
                }
            }
        }
    }

    async toJSON(endpoint: string): Promise<object> {
        // Since we have multiple agents now, embed primary hostname in the stack object too.
        let primaryHostname = await this.service.settings.get("primaryHostname");
        if (!primaryHostname) {
            if (!endpoint) {
                primaryHostname = "localhost";
            } else {
                // Use the endpoint as the primary hostname
                try {
                    primaryHostname = new URL("https://" + endpoint).hostname;
                } catch {
                    // Just in case if the endpoint is in an incorrect format
                    primaryHostname = "localhost";
                }
            }
        }

        const obj = this.toSimpleJSON(endpoint);
        return {
            ...obj,
            composeYAML: this.composeYAML,
            composeENV: this.composeENV,
            primaryHostname,
        };
    }

    toSimpleJSON(endpoint: string): object {
        return {
            name: this.name,
            status: this._status,
            tags: [],
            isManagedByDockge: this.isManagedByDockge,
            managedKind: this.managedKind,
            composeFileName: this._composeFileName,
            endpoint,
            // Running compose operation, if any. Lets the UI show (and stop)
            // it even after a reload, when the client that started it is gone.
            operation: this.getOperation(endpoint) ?? null,
        };
    }

    /** Get the status of the stack from `docker compose ps --format json`. */
    async ps(): Promise<object> {
        const res = await runCommand("docker", this.getComposeOptions("ps", "--format", "json"), {
            cwd: this.path,
        });
        if (res.error || res.code !== 0 || !res.stdout) {
            return {};
        }
        try {
            return JSON.parse(res.stdout);
        } catch {
            return {};
        }
    }

    get isManagedByDockge(): boolean {
        try {
            return fs.existsSync(this.path) && fs.statSync(this.path).isDirectory();
        } catch {
            return false;
        }
    }

    /** Managed kind marker (e.g. "gateway"), or null for normal stacks. */
    get managedKind(): string | null {
        return readManagedStackMarker(this.path)?.kind ?? null;
    }

    get status(): number {
        return this._status;
    }

    validate() {
        // Check name, allows [a-z][0-9] _ - only
        if (!this.name.match(/^[a-z0-9_-]+$/)) {
            throw new ValidationError("Stack name can only contain [a-z][0-9] _ - only");
        }

        // Check YAML format
        yaml.parse(this.composeYAML);

        const lines = this.composeENV.split("\n");

        // Check if the .env is able to pass docker-compose
        // Prevent "setenv: The parameter is incorrect"
        // It only happens when there is one line and it doesn't contain "="
        if (lines.length === 1 && !lines[0].includes("=") && lines[0].length > 0) {
            throw new ValidationError("Invalid .env format");
        }
    }

    get composeYAML(): string {
        if (this._composeYAML === undefined) {
            try {
                this._composeYAML = fs.readFileSync(path.join(this.path, this._composeFileName), "utf-8");
            } catch {
                this._composeYAML = "";
            }
        }
        return this._composeYAML;
    }

    get composeENV(): string {
        if (this._composeENV === undefined) {
            try {
                this._composeENV = fs.readFileSync(path.join(this.path, ".env"), "utf-8");
            } catch {
                this._composeENV = "";
            }
        }
        return this._composeENV;
    }

    get path(): string {
        return path.join(this.service.stacksDir, this.name);
    }

    get fullPath(): string {
        const dir = this.path;

        // Compose up via node-pty
        let fullPathDir;

        // if dir is relative, make it absolute
        if (!path.isAbsolute(dir)) {
            fullPathDir = path.join(process.cwd(), dir);
        } else {
            fullPathDir = dir;
        }
        return fullPathDir;
    }

    /** Managed stacks are reconciled by Impila and reject user mutations. */
    private assertMutable(action: string) {
        assertStackMutable(this.path, action);
    }

    /** Save the stack to the disk. */
    async save(isAdd: boolean) {
        this.validate();

        const dir = this.path;

        // Check if the name is used if isAdd
        if (isAdd) {
            assertStackNameNotReserved(this.name);
            if (await fileExists(dir)) {
                throw new ValidationError("Stack name already exists");
            }

            // Create the stack folder
            await fsAsync.mkdir(dir);
        } else {
            if (!(await fileExists(dir))) {
                throw new ValidationError("Stack not found");
            }
            this.assertMutable("modified");
        }

        // Write or overwrite the compose.yaml
        fs.writeFileSync(path.join(dir, this._composeFileName), this.composeYAML);
        if (process.env.PUID && process.env.PGID) {
            const uid = Number(process.env.PUID);
            const gid = Number(process.env.PGID);
            fs.lchownSync(dir, uid, gid);
            fs.chownSync(path.join(dir, this._composeFileName), uid, gid);
        }
    }

    async deploy(sink: TerminalSink, build = false): Promise<number> {
        this.assertMutable("started");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const upOptions = ["-d"];
        if (build) {
            // Rebuild images for services that declare a build section before
            // starting them (docker compose up --build).
            upOptions.push("--build");
        }
        upOptions.push("--remove-orphans");
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getComposeOptions("up", ...upOptions),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error("Failed to deploy, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async delete(sink: TerminalSink): Promise<number> {
        this.assertMutable("deleted");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getComposeOptions("down", "--remove-orphans"),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error("Failed to delete, please check the terminal output for more information.");
        }

        // Remove the stack folder
        await fsAsync.rm(this.path, {
            recursive: true,
            force: true,
        });

        return exitCode;
    }

    async updateStatus() {
        const statusList = await this.service.getStatusList();
        const status = statusList.get(this.name);

        if (status) {
            this._status = status;
        } else {
            this._status = UNKNOWN;
        }
    }

    static async composeFileExists(stacksDir: string, filename: string): Promise<boolean> {
        const filenamePath = path.join(stacksDir, filename);
        // Check if any compose file exists
        for (const composeFileName of acceptedComposeFileNames) {
            const composeFile = path.join(filenamePath, composeFileName);
            if (await fileExists(composeFile)) {
                return true;
            }
        }
        return false;
    }

    getComposeOptions(command: string, ...extraOptions: string[]) {
        // --env-file ../global.env --env-file ./.env, in that order.
        const options = getComposeCommandArgs(
            command,
            extraOptions,
            {
                globalEnv: fs.existsSync(path.join(this.service.stacksDir, "global.env")),
                stackEnv: fs.existsSync(path.join(this.path, ".env")),
            },
            getLogRotationComposeFiles(this.path, this._composeFileName, getActiveLogRotationConfig()),
        );
        return options;
    }

    /**
     * Compose options for read-only inspection paths (for example Ops
     * compliance status): same env files, never writes, regenerates or deletes
     * a generated log rotation override and leaves Compose's default file
     * discovery untouched.
     */
    getComposeOptionsReadOnly(command: string, ...extraOptions: string[]) {
        return getComposeCommandArgs(command, extraOptions, {
            globalEnv: fs.existsSync(path.join(this.service.stacksDir, "global.env")),
            stackEnv: fs.existsSync(path.join(this.path, ".env")),
        });
    }

    /**
     * Per-service compose actions historically never passed env files. Keep
     * that exact argv when no log rotation override exists, and reuse the full
     * compose options (env files + generated logging override) when one does.
     */
    private getServiceComposeOptions(command: string, ...extraOptions: string[]) {
        if (getLogRotationComposeFiles(this.path, this._composeFileName, getActiveLogRotationConfig()) === undefined) {
            return ["compose", command, ...extraOptions];
        }
        return this.getComposeOptions(command, ...extraOptions);
    }

    async start(sink: TerminalSink) {
        this.assertMutable("started");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getComposeOptions("up", "-d", "--remove-orphans"),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error("Failed to start, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async stop(sink: TerminalSink): Promise<number> {
        this.assertMutable("stopped");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(sink, terminalName, "docker", this.getComposeOptions("stop"), this.path);
        if (exitCode !== 0) {
            throw new Error("Failed to stop, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async restart(sink: TerminalSink): Promise<number> {
        this.assertMutable("restarted");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getComposeOptions("restart"),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error("Failed to restart, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async down(sink: TerminalSink): Promise<number> {
        this.assertMutable("stopped");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(sink, terminalName, "docker", this.getComposeOptions("down"), this.path);
        if (exitCode !== 0) {
            throw new Error("Failed to down, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async update(sink: TerminalSink) {
        this.assertMutable("updated");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        let exitCode = await this.service.terminalService.exec(sink, terminalName, "docker", this.getComposeOptions("pull"), this.path);
        if (exitCode !== 0) {
            throw new Error("Failed to pull, please check the terminal output for more information.");
        }

        // If the stack is not running, we don't need to restart it
        await this.updateStatus();
        log.debug("update", "Status: " + this.status);
        if (this.status !== RUNNING) {
            return exitCode;
        }

        exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getComposeOptions("up", "-d", "--remove-orphans"),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error("Failed to restart, please check the terminal output for more information.");
        }
        return exitCode;
    }

    async joinCombinedTerminal(sink: TerminalSink) {
        const terminalName = getCombinedTerminalName(sink.endpoint, this.name);
        const terminal = this.service.terminalService.getOrCreateTerminal(
            terminalName,
            "docker",
            this.getComposeOptions("logs", "-f", "--tail", "100"),
            this.path,
        );
        terminal.enableKeepAlive = true;
        terminal.rows = COMBINED_TERMINAL_ROWS;
        terminal.cols = COMBINED_TERMINAL_COLS;
        terminal.join(sink);
        terminal.start();
    }

    async leaveCombinedTerminal(sink: TerminalSink) {
        const terminalName = getCombinedTerminalName(sink.endpoint, this.name);
        const terminal = this.service.terminalService.getTerminal(terminalName);
        if (terminal) {
            terminal.leave(sink);
        }
    }

    /**
     * The compose operation currently running for this stack, if any. The
     * terminal lives in the process-wide registry, so it is still found from a
     * fresh Stack instance (page reload) or from another client.
     */
    getOperation(endpoint: string): { command: string; startedAt: number } | undefined {
        const terminal = this.service.terminalService.getTerminal(getComposeTerminalName(endpoint, this.name));
        if (!terminal) {
            return undefined;
        }
        return {
            command: terminal.commandLine,
            startedAt: terminal.startedAt,
        };
    }

    /** Re-attach a client to the running compose operation, if any. */
    joinOperationTerminal(sink: TerminalSink) {
        this.service.terminalService.getTerminal(getComposeTerminalName(sink.endpoint, this.name))?.join(sink);
    }

    /**
     * Stop the running compose operation (SIGINT, then SIGKILL after a grace
     * period). Returns false when nothing is running.
     */
    interruptOperation(endpoint: string): boolean {
        const terminal = this.service.terminalService.getTerminal(getComposeTerminalName(endpoint, this.name));
        if (!terminal) {
            return false;
        }
        return terminal.interrupt();
    }

    async joinContainerTerminal(sink: TerminalSink, serviceName: string, shell: string = "sh", index: number = 0) {
        this.assertMutable("accessed");
        const terminalName = getContainerExecTerminalName(sink.endpoint, this.name, serviceName, index);
        let terminal = this.service.terminalService.getTerminal(terminalName);

        if (!terminal) {
            terminal = new InteractiveTerminal(
                this.service.terminalService,
                terminalName,
                "docker",
                this.getComposeOptions("exec", serviceName, shell),
                this.path,
            );
            terminal.rows = TERMINAL_ROWS;
            log.debug("joinContainerTerminal", "Terminal created");
        }

        terminal.join(sink);
        terminal.start();
    }

    async getServiceStatusList() {
        const statusList = new Map<string, Array<object>>();

        try {
            const res = await runCommand("docker", this.getComposeOptions("ps", "--format", "json"), {
                cwd: this.path,
            });

            if (res.error || res.code !== 0 || !res.stdout) {
                return statusList;
            }

            const lines = res.stdout.split("\n");

            const addLine = (obj: { Service: string; State: string; Name: string; Health: string }) => {
                if (!statusList.has(obj.Service)) {
                    statusList.set(obj.Service, []);
                }
                statusList.get(obj.Service)?.push({
                    status: obj.Health || obj.State,
                    name: obj.Name,
                });
            };

            for (const line of lines) {
                try {
                    const obj = JSON.parse(line);
                    if (Array.isArray(obj)) {
                        obj.forEach(addLine);
                    } else {
                        addLine(obj);
                    }
                } catch {
                    // ignore non-JSON lines
                }
            }

            return statusList;
        } catch (e) {
            log.error("getServiceStatusList", e);
            return statusList;
        }
    }

    async startService(sink: TerminalSink, serviceName: string) {
        this.assertMutable("changed");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getServiceComposeOptions("up", "-d", serviceName),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error(`Failed to start service ${serviceName}, please check logs for more information.`);
        }

        return exitCode;
    }

    async stopService(sink: TerminalSink, serviceName: string): Promise<number> {
        this.assertMutable("changed");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getServiceComposeOptions("stop", serviceName),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error(`Failed to stop service ${serviceName}, please check logs for more information.`);
        }

        return exitCode;
    }

    async restartService(sink: TerminalSink, serviceName: string): Promise<number> {
        this.assertMutable("changed");
        const terminalName = getComposeTerminalName(sink.endpoint, this.name);
        const exitCode = await this.service.terminalService.exec(
            sink,
            terminalName,
            "docker",
            this.getServiceComposeOptions("restart", serviceName),
            this.path,
        );
        if (exitCode !== 0) {
            throw new Error(`Failed to restart service ${serviceName}, please check logs for more information.`);
        }

        return exitCode;
    }
}

export class StackService {
    protected managedStackList: Map<string, Stack> = new Map();
    private ownComposeProject?: Promise<string | undefined>;

    constructor(
        readonly stacksDir: string,
        readonly terminalService: TerminalService,
        readonly settings: SettingsService,
    ) {}

    static async composeFileExists(stacksDir: string, filename: string): Promise<boolean> {
        return Stack.composeFileExists(stacksDir, filename);
    }

    /** Compose project that runs this Impila instance, detected once and cached. */
    private getOwnComposeProject(): Promise<string | undefined> {
        if (!this.ownComposeProject) {
            this.ownComposeProject = detectOwnComposeProject().catch(() => undefined);
        }
        return this.ownComposeProject;
    }

    /** Get the stack object from a stack name, optionally without FS checks. */
    async getStack(stackName: string, skipFSOperations = false): Promise<Stack> {
        const dir = path.join(this.stacksDir, stackName);

        if (!skipFSOperations) {
            if (!(await fileExists(dir)) || !(await fsAsync.stat(dir)).isDirectory()) {
                // Maybe it is a stack managed by docker compose directly
                const stackList = await this.getStackList(true);
                const stack = stackList.get(stackName);

                if (stack) {
                    return stack;
                }

                // Really not found
                throw new ValidationError("Stack not found");
            }
        }

        const stack = skipFSOperations ? new Stack(this, stackName, undefined, undefined, true) : new Stack(this, stackName);

        stack._status = UNKNOWN;
        stack._configFilePath = path.resolve(dir);
        return stack;
    }

    async getStackList(useCacheForManaged = false): Promise<Map<string, Stack>> {
        const stacksDir = this.stacksDir;
        const ownComposeProject = await this.getOwnComposeProject();
        let stackList: Map<string, Stack>;

        // Use cached stack list?
        if (useCacheForManaged && this.managedStackList.size > 0) {
            stackList = this.managedStackList;
        } else {
            stackList = new Map<string, Stack>();

            // Scan the stacks directory, and get the stack list
            let filenameList: string[] = [];
            try {
                filenameList = await fsAsync.readdir(stacksDir);
            } catch (e) {
                if (e instanceof Error) {
                    log.warn("getStackList", `Failed to read stacks dir: ${e.message}`);
                }
            }

            for (const filename of filenameList) {
                if (filename === ownComposeProject) {
                    continue;
                }
                try {
                    // Check if it is a directory
                    const stat = await fsAsync.stat(path.join(stacksDir, filename));
                    if (!stat.isDirectory()) {
                        continue;
                    }
                    // If no compose file exists, skip it
                    if (!(await Stack.composeFileExists(stacksDir, filename))) {
                        continue;
                    }
                    const stack = await this.getStack(filename);
                    stack._status = CREATED_FILE;
                    stackList.set(filename, stack);
                } catch (e) {
                    if (e instanceof Error) {
                        log.warn("getStackList", `Failed to get stack ${filename}, error: ${e.message}`);
                    }
                }
            }

            // Cache by copying
            this.managedStackList = new Map(stackList);
        }

        // Get status from docker compose ls. Without Docker (or without a
        // reachable daemon) managed stacks still stay visible as CREATED_FILE.
        const res = await runCommand("docker", ["compose", "ls", "--all", "--format", "json"]);

        if (res.error || res.code !== 0 || !res.stdout) {
            log.debug("getStackList", "docker compose ls unavailable: " + (res.error?.message ?? res.stderr.trim()));
            return stackList;
        }

        let composeList: Array<{ Name: string; Status: string; ConfigFiles?: string }>;
        try {
            composeList = JSON.parse(res.stdout);
        } catch (e) {
            if (e instanceof Error) {
                log.warn("getStackList", "Failed to parse docker compose ls output: " + e.message);
            }
            return stackList;
        }

        for (const composeStack of composeList) {
            let stack = stackList.get(composeStack.Name);

            // This stack probably is not managed by Dockge, but we still want to show it
            if (!stack) {
                // Never list the Impila instance itself. The legacy "dockge" name stays
                // skipped for instances that were renamed but still use that project name.
                if (composeStack.Name === ownComposeProject || composeStack.Name === "dockge") {
                    continue;
                }
                stack = new Stack(this, composeStack.Name);
                stackList.set(composeStack.Name, stack);
            }

            stack._status = StackService.statusConvert(composeStack.Status);
            stack._configFilePath = composeStack.ConfigFiles;
        }

        return stackList;
    }

    /**
     * Get the status list, it will be used to update the status of the stacks.
     * Not all status will be returned, only stacks known to `docker compose`.
     */
    async getStatusList(): Promise<Map<string, number>> {
        const statusList = new Map<string, number>();

        const res = await runCommand("docker", ["compose", "ls", "--all", "--format", "json"]);

        if (res.error || res.code !== 0 || !res.stdout) {
            return statusList;
        }

        try {
            const composeList = JSON.parse(res.stdout) as Array<{ Name: string; Status: string }>;
            for (const composeStack of composeList) {
                statusList.set(composeStack.Name, StackService.statusConvert(composeStack.Status));
            }
        } catch (e) {
            if (e instanceof Error) {
                log.warn("getStatusList", "Failed to parse docker compose ls output: " + e.message);
            }
        }

        return statusList;
    }

    /** Convert the status string from `docker compose ls` to the status number. */
    static statusConvert(status: string): number {
        if (status.startsWith("created")) {
            return CREATED_STACK;
        } else if (status.includes("exited")) {
            // If one of the service is exited, we consider the stack is exited
            return EXITED;
        } else if (status.startsWith("running")) {
            // If there is no exited services, there should be only running services
            return RUNNING;
        } else {
            return UNKNOWN;
        }
    }

    /** Validate compose/env content as a stack save would. */
    validateCanonicalWrite(stackName: string, rel: string, content: string): boolean {
        if (!isCanonicalRootFile(rel)) {
            return false;
        }
        const stack = new Stack(
            this,
            stackName,
            isCanonicalComposeFile(rel) ? content : undefined,
            isStackEnvFile(rel) ? content : undefined,
            false,
        );
        try {
            stack.validate();
        } catch (error) {
            // The file API contract reports content validation failures as
            // code "validation"; yaml's parser errors carry their own code
            // (e.g. BAD_INDENT), which would leak through the generic mapping.
            if (error instanceof ValidationError) {
                throw error;
            }
            if (error instanceof Error) {
                throw new ValidationError(error.message);
            }
            throw error;
        }
        return true;
    }
}
