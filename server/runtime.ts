import "reflect-metadata";
import * as fs from "node:fs";
import * as path from "node:path";
import packageJSON from "../package.json";
import type { AppConfig } from "./config";
import { Database } from "./db/database";
import {
    AlertChannelRepository,
    ApiTokenRepository,
    AlertEventRepository,
    AuthSessionRepository,
    CertLockRepository,
    CertStoreRepository,
    ConsoleAuditRepository,
    GatewayRouteRepository,
    McpAuditRepository,
    NodeIdentityRepository,
    OAuthAuthorizationCodeRepository,
    OAuthClientRepository,
    OAuthRefreshTokenRepository,
    OpsRunRepository,
    PeerInviteRepository,
    PeerRepository,
    PortInventoryCacheRepository,
    RecoveryCodeRepository,
    SettingRepository,
    SnapshotRunRepository,
    SnapshotScheduleRepository,
    StackTagRepository,
    TagRepository,
    UserInviteRepository,
    UserInstanceRepository,
    UserRepository,
    UserTagGrantRepository,
    WebAuthnCredentialRepository,
} from "./db/repositories";
import { SettingsService } from "./services/settings";
import { AuthService } from "./services/auth";
import { AuthzService } from "./services/authz";
import { AccessControlService } from "./services/access-control";
import { UserService } from "./services/users";
import { PasskeyService } from "./services/passkeys";
import { StepUpService } from "./services/step-up";
import { ApiTokenService } from "./services/api-tokens";
import { OAuthService } from "./services/oauth";
import { ConsoleAuditService } from "./services/console-audit";
import { FileService } from "./services/files";
import { StackService } from "./services/stacks";
import { TerminalService } from "./services/terminals";
import { TerminalSuggestService } from "./services/terminal-suggest";
import { NodeIdentityService } from "./services/node-identity";
import { PairingError, PairingService } from "./services/pairing";
import { parsePairingLink, pairingLinkFingerprint, type ParsedPairingLink } from "./services/pairing-link";
import { PeerService } from "./services/peers";
import { DiscoveryService } from "./peer/discovery";
import { PeerManager } from "./peer/manager";
import { CheckVersion } from "./services/version";
import { McpAuditService } from "./services/mcp-audit";
import { SnapshotScheduler } from "./services/snapshot-scheduler";
import { OpsScheduler } from "./services/ops-scheduler";
import { GatewayService } from "./services/gateway";
import { CertStoreService } from "./services/cert-store";
import { AlertChannelService } from "./services/alert-channel-store";
import { getLocalPortInventory } from "./services/port-inventory";
import { SelfUpdateService } from "./services/self-update";
import { detectDockerMode, type DockerMode } from "./services/docker";
import { ClientSession, type WsPeerLike } from "./ws/session";
import { isDev } from "../common/util-common";
import { ensureJwtSecret } from "./services/session-security";
import { log } from "./log";

const ERROR_HANDLERS_KEY = Symbol.for("dockge.error-handlers");
const AUTO_PAIR_MAX_ATTEMPTS = 12;
const AUTO_PAIR_SETTING_KEY = "peerAutoPairInviteHash";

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
    readonly authSessionRepo: AuthSessionRepository;
    readonly nodeIdentityRepo: NodeIdentityRepository;
    readonly peerRepo: PeerRepository;
    readonly peerInviteRepo: PeerInviteRepository;
    readonly inviteRepo: UserInviteRepository;
    readonly credentialRepo: WebAuthnCredentialRepository;
    readonly recoveryCodeRepo: RecoveryCodeRepository;
    readonly tagRepo: TagRepository;
    readonly userTagGrantRepo: UserTagGrantRepository;
    readonly userInstanceRepo: UserInstanceRepository;
    readonly stackTagRepo: StackTagRepository;
    readonly settingRepo: SettingRepository;
    readonly auditRepo: ConsoleAuditRepository;
    readonly apiTokenRepo: ApiTokenRepository;
    readonly oauthClientRepo: OAuthClientRepository;
    readonly oauthCodeRepo: OAuthAuthorizationCodeRepository;
    readonly oauthRefreshRepo: OAuthRefreshTokenRepository;
    readonly mcpAuditRepo: McpAuditRepository;
    readonly snapshotSchedules: SnapshotScheduleRepository;
    readonly snapshotRuns: SnapshotRunRepository;
    readonly alertEvents: AlertEventRepository;
    readonly alertChannels: AlertChannelService;
    readonly opsRuns: OpsRunRepository;
    readonly gatewayRoutes: GatewayRouteRepository;
    readonly certStoreRepo: CertStoreRepository;
    readonly certLockRepo: CertLockRepository;
    readonly portInventoryCache: PortInventoryCacheRepository;
    readonly settings: SettingsService;
    readonly auth: AuthService;
    readonly authz: AuthzService;
    readonly accessControl: AccessControlService;
    readonly users: UserService;
    readonly passkeys: PasskeyService;
    readonly stepUp: StepUpService;
    readonly apiTokens: ApiTokenService;
    readonly oauth: OAuthService;
    readonly consoleAudit: ConsoleAuditService;
    readonly mcpAudit: McpAuditService;
    readonly terminalService: TerminalService;
    readonly stackService: StackService;
    readonly terminalSuggest: TerminalSuggestService;
    readonly fileService: FileService;
    readonly nodeIdentity: NodeIdentityService;
    readonly peers: PeerService;
    readonly pairing: PairingService;
    readonly peerManager: PeerManager;
    readonly discovery: DiscoveryService;
    readonly checkVersion: CheckVersion;
    readonly selfUpdate: SelfUpdateService;
    readonly snapshotScheduler: SnapshotScheduler;
    readonly opsScheduler: OpsScheduler;
    readonly gateway: GatewayService;
    readonly certStore: CertStoreService;
    readonly sessions = new Map<string, ClientSession>();
    /** terminalName -> owning endpoint/stack for cross-instance terminal authorization. */
    readonly terminalStacks = new Map<string, { endpoint: string; stackName: string }>();

    jwtSecret = "";
    needSetup = false;
    /** Docker daemon mode reported to the UI (rootless, rootful, unavailable, unknown). */
    dockerMode: DockerMode = "unknown";
    dockerModeError?: string;

    private cronInterval?: ReturnType<typeof setInterval>;
    private devTerminalInterval?: ReturnType<typeof setInterval>;
    private signalHandlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
    private disposed = false;
    private initialized = false;
    private dockerModeLoading = false;
    private autoPairTimer?: ReturnType<typeof setTimeout>;
    private autoPairAttempts = 0;

    constructor(readonly config: AppConfig) {
        this.database = new Database(config.dataDir);
        this.userRepo = new UserRepository(this.database);
        this.authSessionRepo = new AuthSessionRepository(this.database);
        this.inviteRepo = new UserInviteRepository(this.database);
        this.credentialRepo = new WebAuthnCredentialRepository(this.database);
        this.recoveryCodeRepo = new RecoveryCodeRepository(this.database);
        this.tagRepo = new TagRepository(this.database);
        this.userTagGrantRepo = new UserTagGrantRepository(this.database);
        this.userInstanceRepo = new UserInstanceRepository(this.database);
        this.stackTagRepo = new StackTagRepository(this.database);
        this.settingRepo = new SettingRepository(this.database);
        this.nodeIdentityRepo = new NodeIdentityRepository(this.database);
        this.peerRepo = new PeerRepository(this.database);
        this.peerInviteRepo = new PeerInviteRepository(this.database);
        this.auditRepo = new ConsoleAuditRepository(this.database);
        this.apiTokenRepo = new ApiTokenRepository(this.database);
        this.oauthClientRepo = new OAuthClientRepository(this.database);
        this.oauthCodeRepo = new OAuthAuthorizationCodeRepository(this.database);
        this.oauthRefreshRepo = new OAuthRefreshTokenRepository(this.database);
        this.mcpAuditRepo = new McpAuditRepository(this.database);
        this.snapshotSchedules = new SnapshotScheduleRepository(this.database);
        this.snapshotRuns = new SnapshotRunRepository(this.database);
        this.alertEvents = new AlertEventRepository(this.database);
        this.alertChannels = new AlertChannelService(new AlertChannelRepository(this.database), config.dataDir);
        this.opsRuns = new OpsRunRepository(this.database);
        this.gatewayRoutes = new GatewayRouteRepository(this.database);
        this.certStoreRepo = new CertStoreRepository(this.database);
        this.certLockRepo = new CertLockRepository(this.database);
        this.portInventoryCache = new PortInventoryCacheRepository(this.database);

        this.settings = new SettingsService(this.settingRepo);
        this.auth = new AuthService(this.userRepo, this.authSessionRepo, config.sessionTtlHours * 60 * 60);
        this.authz = new AuthzService(this.userRepo, this.tagRepo, this.userTagGrantRepo, this.userInstanceRepo, this.stackTagRepo);
        this.accessControl = new AccessControlService(
            this.userRepo,
            this.tagRepo,
            this.userTagGrantRepo,
            this.userInstanceRepo,
            this.stackTagRepo,
        );
        this.stepUp = new StepUpService(this.userRepo, this.credentialRepo);
        this.users = new UserService(
            this.userRepo,
            this.inviteRepo,
            () => new Date(),
            this.credentialRepo,
            this.recoveryCodeRepo,
            this.stepUp,
        );
        this.passkeys = new PasskeyService(this.userRepo, this.credentialRepo, this.recoveryCodeRepo, () => new Date(), this.stepUp);
        this.apiTokens = new ApiTokenService(this.apiTokenRepo, this.userRepo);
        this.oauth = new OAuthService(this.oauthClientRepo, this.oauthCodeRepo, this.oauthRefreshRepo, this.apiTokenRepo, this.userRepo);
        this.consoleAudit = new ConsoleAuditService(this.auditRepo, this.settings);
        this.mcpAudit = new McpAuditService(this.mcpAuditRepo);
        this.terminalService = new TerminalService(config.stacksDir, config.enableConsole);
        this.stackService = new StackService(config.stacksDir, this.terminalService, this.settings);
        this.terminalSuggest = new TerminalSuggestService(this);
        this.fileService = new FileService(config.stacksDir, this.stackService);
        this.nodeIdentity = new NodeIdentityService(this.nodeIdentityRepo);
        this.peers = new PeerService(this.peerRepo);
        this.pairing = new PairingService(this.nodeIdentity, this.peers, this.peerInviteRepo);
        this.peerManager = new PeerManager(this, { peerService: this.peers, identity: this.nodeIdentity });
        this.certStore = new CertStoreService({
            storeRepo: this.certStoreRepo,
            lockRepo: this.certLockRepo,
            dataDir: config.dataDir,
            nodeId: () => this.nodeIdentity.getLocalInfo().nodeId,
            peers: this.peers,
            peerManager: this.peerManager,
        });
        this.discovery = new DiscoveryService({
            identity: this.nodeIdentity,
            peers: this.peers,
            peerManager: this.peerManager,
            httpPort: config.port,
            advertisedUrl: config.peerUrl ?? null,
            version: this.packageVersion,
            enabled: config.peerDiscovery,
            port: config.peerDiscoveryPort,
            onChange: () => this.pushDiscovered(),
        });
        this.checkVersion = new CheckVersion(this.settings);
        this.selfUpdate = new SelfUpdateService(this);
        this.snapshotScheduler = new SnapshotScheduler(this);
        this.opsScheduler = new OpsScheduler(this);
        this.gateway = new GatewayService({
            stacksDir: config.stacksDir,
            version: this.packageVersion,
            repo: this.gatewayRoutes,
            settings: this.settings,
            stackService: this.stackService,
            inventory: (options) => getLocalPortInventory(this, options),
            identity: this.nodeIdentity,
            peers: this.peers,
            peerManager: this.peerManager,
            certStore: this.certStore,
            apiPort: config.port,
            onLocalGatewayInfoChange: () => {
                void this.peerManager.refreshLocalGatewayInfo().catch((error) => {
                    log.debug(
                        "gateway",
                        "Failed to refresh peer gateway descriptors: " + (error instanceof Error ? error.message : String(error)),
                    );
                });
            },
        });
    }

    get stacksDir() {
        return this.config.stacksDir;
    }

    get stackDirFullPath() {
        return path.resolve(this.config.stacksDir);
    }

    registerTerminalStack(terminalName: string, endpoint: string, stackName: string) {
        this.terminalStacks.set(terminalName, { endpoint, stackName });
    }

    getTerminalStack(terminalName: string): { endpoint: string; stackName: string } | undefined {
        return this.terminalStacks.get(terminalName);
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
            peerInvite: this.config.peerInvite ? "***" : undefined,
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

        // Session pruning touches SQLite, so it must run after the database is open.
        this.auth.pruneSessions();

        this.ensureJwtSecret();

        // Create the local node identity (if missing) and start the peer mesh.
        this.nodeIdentity.getIdentity();
        this.peerManager.start();
        this.certStore.start();
        void this.discovery.start().catch((error) => {
            log.warn("peer", "LAN discovery unavailable: " + (error instanceof Error ? error.message : String(error)));
        });
        this.startAutoPair();

        const userCount = this.userRepo.count();
        log.debug("server", "User count: " + userCount);
        if (userCount === 0) {
            log.info("server", "No user, need setup");
            this.needSetup = true;
        }

        this.installSignalLogging();
        this.startBackground();
        void this.refreshDockerMode();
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
            this.jwtSecret = ensureJwtSecret(this.settingRepo);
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
        this.snapshotScheduler.startInterval();
        this.opsScheduler.startInterval();
        void this.gateway.start().catch((error) => {
            log.error("gateway", error);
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
            origin: headers?.get("origin") ?? undefined,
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
        this.stepUp.revokeSession(session.id);
        session.markDisconnected();
        log.info("server", "Socket disconnected!");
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

    /**
     * Close every browser socket authenticated with the given server-side
     * session, revoking their step-up grants. Used after a session is revoked.
     */
    disconnectAuthSession(authSessionId: string, options: { skipRefreshSocketId?: string } = {}) {
        for (const session of Array.from(this.sessions.values())) {
            if (session.authSessionId !== authSessionId) {
                continue;
            }
            this.stepUp.revokeSession(session.id);
            if (session.id !== options.skipRefreshSocketId) {
                try {
                    session.sendEvent("refresh");
                } catch {
                    // ignore
                }
            }
            try {
                session.close(1000, "session-revoked");
            } catch {
                // ignore
            }
            this.removeSession(session.id);
        }
    }

    async afterLogin(session: ClientSession, user: { id: number }, authSessionId?: string) {
        // Must happen synchronously: the login ack is sent right after this
        // call and later events must already be authenticated.
        const activeUser = this.userRepo.findByIdActive(user.id);
        if (!activeUser) {
            return;
        }
        session.userID = activeUser.id;
        if (authSessionId) {
            session.authSessionId = authSessionId;
        }

        await this.sendInfo(session);

        try {
            void this.sendStackList().catch((error) => {
                log.error("server", error);
            });
        } catch (error) {
            log.error("server", error);
        }

        this.peerManager.pushList([session]);
        this.pushDiscovered([session]);
    }

    /** Push the unpaired LAN discovery list to admin sessions (or the given ones). */
    pushDiscovered(sessions?: ClientSession[]): void {
        const targets = sessions ?? Array.from(this.sessions.values());
        const payload = { ok: true, discovered: this.discovery.listDiscovered() };
        for (const session of targets) {
            if (!session.userID || !this.authz.isAdmin(session.userID)) {
                continue;
            }
            try {
                session.sendEvent("discoveredNodes", payload);
            } catch (error) {
                log.debug("peer", "Failed to push discovered nodes: " + (error instanceof Error ? error.message : String(error)));
            }
        }
    }

    /** Consume an invite from IMPILA_PEER_INVITE/--peerInvite once, retrying while unreachable. */
    private startAutoPair(): void {
        const rawInvite = this.config.peerInvite;
        if (!rawInvite) {
            return;
        }
        const link = parsePairingLink(rawInvite);
        if (!link) {
            log.warn("peer", "Auto-pair skipped: invalid peer invite link");
            return;
        }
        const hash = pairingLinkFingerprint(link);
        if (this.settingRepo.getValue(AUTO_PAIR_SETTING_KEY) === hash) {
            log.debug("peer", "Auto-pair invite already consumed; skipping.");
            return;
        }
        this.autoPairAttempts = 0;
        void this.pairWithInvite(link, hash);
    }

    private async pairWithInvite(link: ParsedPairingLink, hash: string): Promise<void> {
        if (this.disposed) {
            return;
        }
        const myUrl = this.config.peerUrl ?? this.nodeIdentity.getLocalInfo().url ?? undefined;
        try {
            const result = await this.pairing.consumeInvite({
                url: link.url,
                kind: link.kind,
                credential: link.credential,
                myUrl,
            });
            if (this.disposed) {
                return;
            }
            this.peerManager.addPeer(result.peer);
            this.persistAutoPairHash(hash);
            log.info("peer", "Auto-paired with node " + result.peer.name + " (" + result.peer.node_id + ")");
            this.pushDiscovered();
        } catch (error) {
            if (error instanceof PairingError) {
                if (error.code === "unreachable") {
                    this.autoPairAttempts += 1;
                    if (this.autoPairAttempts < AUTO_PAIR_MAX_ATTEMPTS && !this.disposed) {
                        const delay = Math.min(30000, 1000 * 2 ** Math.min(this.autoPairAttempts - 1, 5));
                        log.warn("peer", "Auto-pair peer unreachable; retrying in " + Math.round(delay / 1000) + "s");
                        this.autoPairTimer = setTimeout(() => {
                            this.autoPairTimer = undefined;
                            void this.pairWithInvite(link, hash);
                        }, delay);
                        this.autoPairTimer.unref?.();
                    } else {
                        log.error("peer", "Auto-pair failed: unable to reach the peer node");
                    }
                    return;
                }
                if (error.code === "invalid_invite") {
                    log.warn("peer", "Auto-pair failed: invite is invalid or expired");
                    return;
                }
                if (error.code === "rate_limited") {
                    log.warn("peer", "Auto-pair failed: rate limited");
                    return;
                }
            }
            log.error("peer", "Auto-pair failed: " + (error instanceof Error ? error.message : String(error)));
        }
    }

    private persistAutoPairHash(hash: string): void {
        if (this.settingRepo.findByKey(AUTO_PAIR_SETTING_KEY)) {
            this.settingRepo.updateValueByKey(AUTO_PAIR_SETTING_KEY, hash);
        } else {
            this.settingRepo.insert(AUTO_PAIR_SETTING_KEY, hash, null);
        }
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
            dockerMode: this.dockerMode,
        });
    }

    /** Detect and log whether the reachable Docker daemon runs rootless. */
    async refreshDockerMode(notifySessions = true) {
        if (this.dockerModeLoading) {
            return;
        }
        this.dockerModeLoading = true;
        try {
            const result = await detectDockerMode();
            const changed = result.mode !== this.dockerMode;
            this.dockerMode = result.mode;
            this.dockerModeError = result.error;
            if (changed) {
                if (result.mode === "rootless") {
                    log.info("docker", "Docker daemon is running in rootless mode.");
                } else if (result.mode === "rootful") {
                    log.warn(
                        "docker",
                        "Docker daemon is running as root. Consider switching to rootless mode: https://github.com/kele23/impila.dev#rootless-docker-recommended",
                    );
                } else if (result.mode === "unavailable") {
                    log.debug("docker", "Docker daemon unavailable: " + (result.error ?? "unknown error"));
                } else {
                    log.debug("docker", "Could not determine Docker daemon mode: " + (result.error ?? "unknown error"));
                }
            }
            if (changed && notifySessions) {
                for (const session of this.sessions.values()) {
                    if (session.userID) {
                        void this.sendInfo(session).catch((error) => {
                            log.error("server", error);
                        });
                    }
                }
            }
        } finally {
            this.dockerModeLoading = false;
        }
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

            const user = this.authz.findActiveUser(session.userID);
            if (!user) {
                continue;
            }

            if (!stackList) {
                stackList = await this.stackService.getStackList(useCache);
            }

            const map: Record<string, object> = {};
            for (const [stackName, stack] of stackList) {
                if (!this.authz.canViewStack(user, session.endpoint, stackName)) {
                    continue;
                }
                map[stackName] = stack.toSimpleJSON(session.endpoint);
            }

            log.debug("server", "Send stack list to user: " + session.id + " (" + session.endpoint + ")");
            session.emitAgent("stackList", {
                ok: true,
                stackList: map,
            });
        }

        // Push the local stack list to online peers that may read it.
        if (this.peerManager.hasReadyPeerWithScope("read")) {
            if (!stackList) {
                stackList = await this.stackService.getStackList(useCache);
            }
            const peerEndpoint = this.peerManager.localNodeId;
            const peerMap: Record<string, object> = {};
            for (const [stackName, stack] of stackList) {
                peerMap[stackName] = stack.toSimpleJSON(peerEndpoint);
            }
            this.peerManager.pushStackList(peerMap);
        }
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
        this.snapshotScheduler.stopInterval();
        this.opsScheduler.stopInterval();
        void this.gateway.stop().catch((error) => {
            log.error("gateway", error);
        });
        this.settings.stopCacheCleaner();

        // Close connected browser sessions first.
        for (const session of Array.from(this.sessions.values())) {
            this.sessions.delete(session.id);
            session.markDisconnected();
            try {
                session.close(1001, "server shutting down");
            } catch {
                // ignore
            }
        }

        // Close peer tunnels before the database is closed.
        if (this.autoPairTimer) {
            clearTimeout(this.autoPairTimer);
            this.autoPairTimer = undefined;
        }
        this.discovery.dispose();
        this.peerManager.dispose();
        this.certStore.stop();

        // TODO: Close all terminals (now implemented on shutdown).
        this.terminalService.disposeAll();

        this.database.close();

        if (!options.silent) {
            log.info("server", "Graceful shutdown successful!");
        }
    }
}
