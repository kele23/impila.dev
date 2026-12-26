import * as fs from "node:fs";
import * as path from "node:path";
import packageJSON from "../package.json";
import type { AppConfig } from "./config";
import { Database } from "./db/database";
import {
    AgentRepository,
    ApiTokenRepository,
    ConsoleAuditRepository,
    McpAuditRepository,
    SettingRepository,
    UserRepository,
} from "./db/repositories";
import { SettingsService } from "./services/settings";
import { AuthService } from "./services/auth";
import { ApiTokenService } from "./services/api-tokens";
import { ConsoleAuditService } from "./services/console-audit";
import { FileService } from "./services/files";
import { StackService } from "./services/stacks";
import { TerminalService } from "./services/terminals";
import { AgentService } from "./services/agents";
import { CheckVersion } from "./services/version";
import { McpAuditService } from "./services/mcp-audit";
import { ClientSession, type WsPeerLike } from "./ws/session";
import { generatePasswordHash } from "./password-hash";
import { genSecret, isDev } from "../common/util-common";
import { log } from "./log";

const ERROR_HANDLERS_KEY = Symbol.for("dockge.error-handlers");

interface GlobalWithErrorHandlers {
    [ERROR_HANDLERS_KEY]?: boolean;
}

function unexpectedErrorHandler(error: unknown) {
    console.trace(error);
    console.error("If you keep encountering errors, please report to https://impila.dev");
}

function installProcessErrorHandlers() {
    const globalObject = globalThis as unknown as GlobalWithErrorHandlers;
    if (globalObject[ERROR_HANDLERS_KEY]) {
        return;
    }
    globalObject[ERROR_HANDLERS_KEY] = true;

    process.addListener("unhandledRejection", unexpectedErrorHandler);
    process.addListener("uncaughtException", unexpectedErrorHandler);
}

/** Read the version from package.json at runtime so nightly tagging works. */
function resolvePackageVersion(): string {
    try {
        const raw = fs.readFileSync(path.resolve("package.json"), "utf8");
        const parsed = JSON.parse(raw) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version) {
            return parsed.version;
        }
    } catch {
        // fall back to the bundled version
    }
    return packageJSON.version;
}

export interface RuntimeOptions {
    silent?: boolean;
}

/**
 * Process-wide application runtime: config, DB, services, connected sessions
 * and background timers. Created once per Nitro server instance (and reset on
 * dev reload through runtime-singleton.ts).
 */
export class Runtime {
    readonly packageVersion = resolvePackageVersion();
    readonly database: Database;
    readonly userRepo: UserRepository;
    readonly agentRepo: AgentRepository;
    readonly settingRepo: SettingRepository;
    readonly auditRepo: ConsoleAuditRepository;
    readonly apiTokenRepo: ApiTokenRepository;
    readonly mcpAuditRepo: McpAuditRepository;
    readonly settings: SettingsService;
    readonly auth: AuthService;
    readonly apiTokens: ApiTokenService;
    readonly consoleAudit: ConsoleAuditService;
    readonly mcpAudit: McpAuditService;
    readonly terminalService: TerminalService;
    readonly stackService: StackService;
    readonly fileService: FileService;
    readonly agentService: AgentService;
    readonly checkVersion: CheckVersion;
    readonly sessions = new Map<string, ClientSession>();

    jwtSecret = "";
    needSetup = false;

    private cronInterval?: ReturnType<typeof setInterval>;
    private devTerminalInterval?: ReturnType<typeof setInterval>;
    private signalHandlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
    private disposed = false;
    private initialized = false;

    constructor(readonly config: AppConfig) {
        this.database = new Database(config.dataDir);
        this.userRepo = new UserRepository(this.database);
        this.settingRepo = new SettingRepository(this.database);
        this.agentRepo = new AgentRepository(this.database);
        this.auditRepo = new ConsoleAuditRepository(this.database);
        this.apiTokenRepo = new ApiTokenRepository(this.database);
        this.mcpAuditRepo = new McpAuditRepository(this.database);

        this.settings = new SettingsService(this.settingRepo);
        this.auth = new AuthService(this.userRepo);
        this.apiTokens = new ApiTokenService(this.apiTokenRepo, this.userRepo);
        this.consoleAudit = new ConsoleAuditService(this.auditRepo, this.settings);
        this.mcpAudit = new McpAuditService(this.mcpAuditRepo);
        this.terminalService = new TerminalService(config.stacksDir, config.enableConsole);
        this.stackService = new StackService(config.stacksDir, this.terminalService, this.settings);
        this.fileService = new FileService(config.stacksDir, this.stackService);
        this.agentService = new AgentService(this.agentRepo);
        this.checkVersion = new CheckVersion(this.settings);
    }

    get stacksDir() {
        return this.config.stacksDir;
    }

    get stackDirFullPath() {
        return path.resolve(this.config.stacksDir);
    }

    init() {
        if (this.initialized) {
            return;
        }
        this.initialized = true;

        log.info("server", "Welcome to impila!");
        if (!process.env.NODE_ENV) {
            process.env.NODE_ENV = "production";
        }
        log.info("server", "NODE_ENV: " + process.env.NODE_ENV);

        log.info("server", "Server Type: " + (this.config.sslKey && this.config.sslCert ? "HTTPS" : "HTTP"));
        log.debug("server", {
            ...this.config,
            sslKeyPassphrase: this.config.sslKeyPassphrase ? "***" : undefined,
        });

        installProcessErrorHandlers();

        this.initDataDir();

        log.debug("server", "Connecting to the database");
        log.info("db", "Database Type: sqlite");
        try {
            this.database.open();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.error("server", "Failed to prepare your database: " + message);
            throw error;
        }
        log.info("server", "Connected to the database");

        this.ensureJwtSecret();

        const userCount = this.userRepo.count();
        log.debug("server", "User count: " + userCount);
        if (userCount === 0) {
            log.info("server", "No user, need setup");
            this.needSetup = true;
        }

        this.installSignalLogging();
        this.startBackground();
    }

    private initDataDir() {
        if (!fs.existsSync(this.config.dataDir)) {
            fs.mkdirSync(this.config.dataDir, { recursive: true });
        }

        // Check if a directory
        if (!fs.lstatSync(this.config.dataDir).isDirectory()) {
            throw new Error(`Fatal error: ${this.config.dataDir} is not a directory`);
        }

        // Create data/stacks directory
        if (!fs.existsSync(this.config.stacksDir)) {
            fs.mkdirSync(this.config.stacksDir, { recursive: true });
        }

        log.info("server", `Data Dir: ${this.config.dataDir}`);
    }

    private ensureJwtSecret() {
        const existing = this.settingRepo.getValue("jwtSecret");
        if (!existing) {
            log.info("server", "JWT secret is not found, generate one.");
            const value = generatePasswordHash(genSecret());
            const bean = this.settingRepo.findByKey("jwtSecret");
            if (bean) {
                this.settingRepo.updateValueByKey("jwtSecret", value);
            } else {
                this.settingRepo.insert("jwtSecret", value, null);
            }
            this.jwtSecret = value;
            log.info("server", "Stored JWT secret into database");
        } else {
            log.debug("server", "Load JWT secret from database.");
            this.jwtSecret = existing;
        }
    }

    private installSignalLogging() {
        const makeHandler = (signal: NodeJS.Signals) => () => {
            if (this.disposed) {
                return;
            }
            log.info("server", "Shutdown requested");
            log.info("server", "Called signal: " + signal);
        };

        for (const signal of ["SIGINT", "SIGTERM"] as NodeJS.Signals[]) {
            const handler = makeHandler(signal);
            process.on(signal, handler);
            this.signalHandlers.push({ signal, handler });
        }
    }

    private startBackground() {
        let cronRunning = false;
        this.cronInterval = setInterval(() => {
            if (cronRunning) {
                return;
            }
            cronRunning = true;
            void this.sendStackList(true)
                .catch((error) => {
                    log.error("server", error);
                })
                .finally(() => {
                    cronRunning = false;
                });
        }, 10 * 1000);
        this.cronInterval.unref?.();

        void this.checkVersion.startInterval().catch((error) => {
            log.error("update-checker", error);
        });

        if (isDev) {
            this.devTerminalInterval = setInterval(() => {
                log.debug("terminal", "Terminal count: " + this.terminalService.getTerminalCount());
            }, 5000);
            this.devTerminalInterval.unref?.();
        }
    }

    // ------------------------------------------------------------------
    // Sessions
    // ------------------------------------------------------------------

    createSession(peer: WsPeerLike, context: { endpoint?: string } | undefined): ClientSession {
        if (this.sessions.has(peer.id)) {
            this.removeSession(peer.id);
        }

        const headers = peer.request?.headers;
        const session = new ClientSession(this, peer, {
            endpoint: context?.endpoint ?? "",
            remoteAddress: peer.remoteAddress,
            forwardedFor: headers?.get("x-forwarded-for") ?? undefined,
            realIp: headers?.get("x-real-ip") ?? undefined,
        });

        this.sessions.set(session.id, session);

        if (session.endpoint) {
            log.info("server", "Socket connected (agent), as endpoint " + session.endpoint);
        } else {
            log.info("server", "Socket connected (direct)");
        }

        void this.sendInfo(session, true).catch((error) => {
            log.error("server", error);
        });

        if (this.needSetup) {
            log.info("server", "Redirect to setup page");
            session.sendEvent("setup");
        }

        void this.bootstrapSession(session);
        return session;
    }

    async bootstrapSession(session: ClientSession) {
        try {
            log.debug("auth", "check auto login");
            if (await this.settings.get("disableAuth")) {
                log.info("auth", "Disabled Auth: auto login to admin");
                const user = this.auth.findFirstUser();
                if (user) {
                    void this.afterLogin(session, user).catch((error) => {
                        log.error("server", error);
                    });
                    session.sendEvent("autoLogin");
                }
            } else {
                log.debug("auth", "need auth");
            }
        } catch (error) {
            log.error("server", error);
        }
    }

    getSession(id: string): ClientSession | undefined {
        return this.sessions.get(id);
    }

    removeSession(id: string) {
        const session = this.sessions.get(id);
        if (!session) {
            return;
        }
        this.sessions.delete(id);
        session.markDisconnected();
        log.info("server", "Socket disconnected!");
        session.agentManager.disconnectAll();
        this.terminalService.leaveAllSink(session.id);
    }

    /** Force connected sockets of a user to refresh and disconnect. */
    disconnectAllSocketClients(userID: number | undefined, currentSocketID?: string) {
        for (const session of Array.from(this.sessions.values())) {
            if ((!userID || session.userID === userID) && session.id !== currentSocketID) {
                try {
                    session.sendEvent("refresh");
                    session.close(1000, "refresh");
                } catch {
                    // ignore
                }
                this.removeSession(session.id);
            }
        }
    }

    async afterLogin(session: ClientSession, user: { id: number }) {
        // Must happen synchronously: the login ack is sent right after this
        // call and later events must already be authenticated.
        session.userID = user.id;

        await this.sendInfo(session);

        try {
            void this.sendStackList().catch((error) => {
                log.error("server", error);
            });
        } catch (error) {
            log.error("server", error);
        }

        void session.agentManager.sendAgentList().catch((error) => {
            log.error("agent-manager", error);
        });

        // Also connect to other dockge instances
        void session.agentManager.connectAll().catch((error) => {
            log.error("agent-manager", error);
        });
    }

    async getClientIP(session: ClientSession): Promise<string> {
        let clientIP = session.remoteAddress ?? "";

        if (await this.settings.get("trustProxy")) {
            if (typeof session.forwardedFor === "string") {
                return session.forwardedFor.split(",")[0].trim();
            } else if (typeof session.realIp === "string") {
                return session.realIp;
            }
        }
        return clientIP.replace(/^::ffff:/, "");
    }

    // ------------------------------------------------------------------
    // Pushes
    // ------------------------------------------------------------------

    async sendInfo(session: ClientSession, hideVersion = false) {
        let versionProperty;
        let latestVersionProperty;
        let isContainer;

        if (!hideVersion) {
            versionProperty = this.packageVersion;
            latestVersionProperty = this.checkVersion.latestVersion;
            isContainer = process.env.IMPILA_IS_CONTAINER === "1";
        }

        session.sendEvent("info", {
            version: versionProperty,
            latestVersion: latestVersionProperty,
            isContainer,
            primaryHostname: await this.settings.get("primaryHostname"),
        });
    }

    /** Send stack list to all logged-in sockets. */
    async sendStackList(useCache = false) {
        const sessions = Array.from(this.sessions.values());
        let stackList: Map<string, import("./services/stacks").Stack> | undefined;

        for (const session of sessions) {
            // Get the list only if there is a logged in user
            if (!session.userID) {
                continue;
            }

            if (!stackList) {
                stackList = await this.stackService.getStackList(useCache);
            }

            const map: Record<string, object> = {};
            for (const [stackName, stack] of stackList) {
                map[stackName] = stack.toSimpleJSON(session.endpoint);
            }

            log.debug("server", "Send stack list to user: " + session.id + " (" + session.endpoint + ")");
            session.emitAgent("stackList", {
                ok: true,
                stackList: map,
            });
        }
    }

    async sendAgentList(session: ClientSession) {
        await session.agentManager.sendAgentList();
    }

    // ------------------------------------------------------------------
    // Shutdown
    // ------------------------------------------------------------------

    dispose(options: RuntimeOptions = {}) {
        if (this.disposed) {
            return;
        }
        this.disposed = true;

        for (const { signal, handler } of this.signalHandlers) {
            process.removeListener(signal, handler);
        }
        this.signalHandlers = [];

        if (this.cronInterval) {
            clearInterval(this.cronInterval);
            this.cronInterval = undefined;
        }
        if (this.devTerminalInterval) {
            clearInterval(this.devTerminalInterval);
            this.devTerminalInterval = undefined;
        }
        this.checkVersion.stopInterval();
        this.settings.stopCacheCleaner();

        // Close connected sessions (and their remote agent clients) first.
        for (const session of Array.from(this.sessions.values())) {
            this.sessions.delete(session.id);
            session.markDisconnected();
            session.agentManager.disconnectAll();
            try {
                session.close(1001, "server shutting down");
            } catch {
                // ignore
            }
        }

        // TODO: Close all terminals (now implemented on shutdown).
        this.terminalService.disposeAll();

        this.database.close();

        if (!options.silent) {
            log.info("server", "Graceful shutdown successful!");
        }
    }
}
