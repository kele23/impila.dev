import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import yaml from "yaml";
import {
    GATEWAY_ACME_ROOT_FILE,
    GATEWAY_COMPOSE_FILE,
    GATEWAY_COMPOSE_SERVICE,
    GATEWAY_CONFIG_DIR,
    GATEWAY_CONFIG_FILE,
    GATEWAY_CONFIG_SCHEMA_VERSION,
    GATEWAY_DEFAULT_PORT_POOL_SIZE,
    GATEWAY_KIND,
    GATEWAY_KIND_LABEL,
    GATEWAY_MANAGED_LABEL,
    GATEWAY_PORT_POOL_MAX,
    GATEWAY_PORT_POOL_MIN,
    GATEWAY_STACK_NAME,
    GATEWAY_STATIC_CERT_DIR,
    GATEWAY_VERSION_LABEL,
    isGatewayPort,
    isSafeGatewayStaticRouteId,
    type GatewayDataPlaneStatus,
    type GatewaySettings,
    type GatewayTargetHealth,
} from "../../common/gateway";
import { runCommand, type CommandResult } from "./commands";
import { managedMarkerPath, readManagedStackMarker, writeManagedStackMarker } from "./managed-stack";

export type GatewayCommandRunner = (
    file: string,
    args: string[],
    options?: { cwd?: string; timeoutMs?: number; maxBuffer?: number },
) => Promise<CommandResult>;

export const GATEWAY_CONTAINER_CONFIG_PATH = "/etc/caddy/caddy.json";
export const GATEWAY_ADMIN_URL = "http://127.0.0.1:2019";
export const GATEWAY_DEFAULT_NETWORK = `${GATEWAY_STACK_NAME}_default`;
export const GATEWAY_COMPOSE_TIMEOUT_MS = 180_000;
export const GATEWAY_STOP_TIMEOUT_MS = 60_000;
export const GATEWAY_EXEC_TIMEOUT_MS = 15_000;
export const GATEWAY_VALIDATE_TIMEOUT_MS = 60_000;
export const GATEWAY_VALIDATION_LABEL = "impila.gateway.validate";

export interface GatewayPorts {
    httpPort: number;
    httpsPort: number;
    portPool: number[];
    dataUdpPort: number;
    dataWsPort: number;
}

export interface AllocateGatewayPortsInput {
    /** Host TCP ports used or declared by every other stack/live process on this node. */
    occupied: ReadonlySet<number>;
    httpPort?: number | null;
    httpsPort?: number | null;
    portPool?: readonly number[] | null;
    dataUdpPort?: number | null;
    dataWsPort?: number | null;
    /** Dedicated ports already referenced by existing port-mode routes. */
    requiredPoolPorts?: readonly number[];
    poolSize?: number;
    rangeMin?: number;
    rangeMax?: number;
}

/**
 * Choose the shared HTTP/HTTPS ports and the dedicated port pool for the managed
 * gateway. Already assigned ports are kept; missing ones are allocated from the
 * configured range avoiding every occupied host port.
 */
export function allocateGatewayPorts(input: AllocateGatewayPortsInput): GatewayPorts {
    const poolSize = input.poolSize ?? GATEWAY_DEFAULT_PORT_POOL_SIZE;
    const rangeMin = input.rangeMin ?? GATEWAY_PORT_POOL_MIN;
    const rangeMax = input.rangeMax ?? GATEWAY_PORT_POOL_MAX;
    if (poolSize < 1 || rangeMin < 1 || rangeMax > 65535 || rangeMin > rangeMax) {
        throw new Error("Invalid gateway port allocation range");
    }
    const occupied = new Set(input.occupied);
    const reserved = new Set<number>();

    const pickFree = (start: number): number => {
        for (let port = start; port <= rangeMax; port++) {
            if (!occupied.has(port) && !reserved.has(port)) {
                reserved.add(port);
                return port;
            }
        }
        throw new Error(`No free host port available in ${rangeMin}-${rangeMax} for the Impila gateway`);
    };

    let httpPort: number;
    if (isGatewayPort(input.httpPort) && !occupied.has(input.httpPort)) {
        httpPort = input.httpPort;
    } else if (input.httpPort === null || input.httpPort === undefined) {
        httpPort = !occupied.has(80) && !reserved.has(80) ? 80 : pickFree(rangeMin);
    } else {
        throw new Error(`Gateway HTTP port ${String(input.httpPort)} is already in use`);
    }
    reserved.add(httpPort);

    let httpsPort: number;
    if (isGatewayPort(input.httpsPort) && !occupied.has(input.httpsPort) && input.httpsPort !== httpPort) {
        httpsPort = input.httpsPort;
    } else if (input.httpsPort === null || input.httpsPort === undefined) {
        httpsPort = !occupied.has(443) && !reserved.has(443) ? 443 : pickFree(rangeMin);
    } else {
        throw new Error(`Gateway HTTPS port ${String(input.httpsPort)} is already in use`);
    }
    reserved.add(httpsPort);

    const pool: number[] = [];
    const addPoolPort = (port: unknown) => {
        if (!isGatewayPort(port) || port === httpPort || port === httpsPort || pool.includes(port)) {
            return;
        }
        pool.push(port);
        reserved.add(port);
    };
    for (const port of input.portPool ?? []) {
        addPoolPort(port);
    }
    for (const port of input.requiredPoolPorts ?? []) {
        if (!isGatewayPort(port) || port === httpPort || port === httpsPort) {
            throw new Error(`Gateway route listen port ${String(port)} is not a valid pool port`);
        }
        if (occupied.has(port)) {
            throw new Error(`Gateway route listen port ${port} is already in use by another stack`);
        }
        addPoolPort(port);
    }
    while (pool.length < poolSize) {
        pool.push(pickFree(rangeMin));
    }

    const storedDataPorts: Array<{ stored: number | null | undefined; label: string }> = [
        { stored: input.dataUdpPort, label: "data UDP" },
        { stored: input.dataWsPort, label: "data WebSocket" },
    ];
    const fixedDataPorts: Array<number | null> = [null, null];
    for (let index = 0; index < storedDataPorts.length; index++) {
        const { stored, label } = storedDataPorts[index];
        if (stored === null || stored === undefined) {
            continue;
        }
        if (!isGatewayPort(stored) || occupied.has(stored) || reserved.has(stored)) {
            throw new Error(`Gateway ${label} port ${String(stored)} is already in use`);
        }
        reserved.add(stored);
        fixedDataPorts[index] = stored;
    }
    const dataUdpPort = fixedDataPorts[0] ?? pickFree(rangeMin);
    const dataWsPort = fixedDataPorts[1] ?? pickFree(rangeMin);
    return { httpPort, httpsPort, portPool: pool, dataUdpPort, dataWsPort };
}

export interface GatewayComposeInput {
    image: string;
    version: string;
    httpPort: number;
    httpsPort: number;
    portPool: readonly number[];
    dnsServers?: readonly string[];
    dataUdpPort?: number | null;
    dataWsPort?: number | null;
    /** Extra /etc/hosts entries (host.docker.internal:host-gateway for the Impila gateway). */
    extraHosts?: readonly string[];
}

export interface GatewayComposeOptions {
    extraHosts?: readonly string[];
}

export interface GatewayStaticCertificateFile {
    routeId: string;
    certificatePem: string;
    privateKeyPem: string;
}

/** Build the compose document for the managed gateway stack. */
export function renderGatewayComposeDocument(input: GatewayComposeInput): Record<string, unknown> {
    const tcpPorts = Array.from(new Set([input.httpPort, input.httpsPort, ...input.portPool])).filter(isGatewayPort);
    const ports: string[] = tcpPorts.map((port) => `${port}:${port}`);
    const dataPorts = new Set<number>();
    if (isGatewayPort(input.dataUdpPort)) {
        dataPorts.add(input.dataUdpPort);
    }
    if (isGatewayPort(input.dataWsPort)) {
        dataPorts.add(input.dataWsPort);
    }
    for (const port of dataPorts) {
        if (port === input.dataUdpPort) {
            ports.push(`${port}:${port}/udp`);
        }
        if (port === input.dataWsPort) {
            ports.push(`${port}:${port}/tcp`);
        }
    }
    return {
        name: GATEWAY_STACK_NAME,
        services: {
            [GATEWAY_COMPOSE_SERVICE]: {
                image: input.image,
                restart: "unless-stopped",
                command: ["caddy", "run", "--config", GATEWAY_CONTAINER_CONFIG_PATH],
                ports,
                ...(input.dnsServers && input.dnsServers.length > 0 ? { dns: [...input.dnsServers] } : {}),
                ...(input.extraHosts && input.extraHosts.length > 0 ? { extra_hosts: [...input.extraHosts] } : {}),
                volumes: [
                    { type: "bind", source: "./caddy", target: "/etc/caddy", read_only: true },
                    { type: "bind", source: "./data", target: "/data" },
                    { type: "bind", source: "./config", target: "/config" },
                ],
                labels: {
                    [GATEWAY_MANAGED_LABEL]: "true",
                    [GATEWAY_KIND_LABEL]: GATEWAY_KIND,
                    [GATEWAY_VERSION_LABEL]: input.version,
                },
            },
        },
    };
}

export function renderGatewayCompose(input: GatewayComposeInput): string {
    return yaml.stringify(renderGatewayComposeDocument(input));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Safely map the Caddy admin /impila/status JSON (snake_case) to the shared
 * camelCase status contract. Returns null on malformed payloads.
 */
export function parseGatewayDataPlaneStatus(value: unknown): GatewayDataPlaneStatus | null {
    if (!isRecord(value)) {
        return null;
    }
    if (
        typeof value.node_id !== "string" ||
        typeof value.version !== "string" ||
        typeof value.ready !== "boolean" ||
        typeof value.active_streams !== "number" ||
        !Number.isFinite(value.active_streams)
    ) {
        return null;
    }
    const rawPeers = value.peers ?? [];
    const rawRoutes = value.routes ?? [];
    if (!Array.isArray(rawPeers) || !Array.isArray(rawRoutes)) {
        return null;
    }
    const peers = [];
    for (const entry of rawPeers) {
        if (
            !isRecord(entry) ||
            typeof entry.node_id !== "string" ||
            typeof entry.state !== "string" ||
            typeof entry.active_streams !== "number" ||
            !Number.isFinite(entry.active_streams)
        ) {
            return null;
        }
        const mode = entry.mode === "quic" || entry.mode === "ws" ? entry.mode : null;
        peers.push({
            nodeId: entry.node_id,
            mode: mode as "quic" | "ws" | null,
            state: entry.state,
            activeStreams: entry.active_streams,
            lastError: typeof entry.last_error === "string" ? entry.last_error : null,
        });
    }
    const routes = [];
    for (const entry of rawRoutes) {
        if (
            !isRecord(entry) ||
            typeof entry.id !== "string" ||
            typeof entry.active_streams !== "number" ||
            !Number.isFinite(entry.active_streams)
        ) {
            return null;
        }
        routes.push({ id: entry.id, activeStreams: entry.active_streams });
    }
    return {
        ...(typeof value.schema_version === "number" && Number.isInteger(value.schema_version)
            ? { schemaVersion: value.schema_version }
            : value.schema_version === undefined
              ? { schemaVersion: GATEWAY_CONFIG_SCHEMA_VERSION }
              : { schemaVersionError: JSON.stringify(value.schema_version) ?? String(value.schema_version) }),
        nodeId: value.node_id,
        version: value.version,
        ready: value.ready,
        peers,
        routes,
        activeStreams: value.active_streams,
    };
}

/**
 * Safely map the Caddy admin /impila/inflight JSON payload to route id -> active
 * request count. Returns null on malformed payloads.
 */
export function parseGatewayInflightStatus(value: unknown): Map<string, number> | null {
    if (!isRecord(value)) {
        return null;
    }
    const rawRoutes = value.routes;
    if (!Array.isArray(rawRoutes)) {
        return null;
    }
    if (typeof value.active !== "number" || !Number.isFinite(value.active) || value.active < 0) {
        return null;
    }
    const counts = new Map<string, number>();
    let total = 0;
    for (const entry of rawRoutes) {
        if (
            !isRecord(entry) ||
            typeof entry.id !== "string" ||
            entry.id.length === 0 ||
            typeof entry.active !== "number" ||
            !Number.isFinite(entry.active) ||
            entry.active < 0 ||
            !Number.isInteger(entry.active)
        ) {
            return null;
        }
        if (counts.has(entry.id)) {
            return null;
        }
        counts.set(entry.id, entry.active);
        total += entry.active;
    }
    if (total !== value.active) {
        return null;
    }
    return counts;
}

export interface GatewayContainerInfo {
    id: string;
    state: string;
    running: boolean;
    image: string;
}

export type GatewayConfigValidationKind = "ok" | "invalid-config" | "image-unavailable" | "runtime-error";

export interface GatewayConfigValidation {
    ok: boolean;
    output: string;
    /** Classification lets callers distinguish a rejected config from image or runner failures. */
    kind?: GatewayConfigValidationKind;
}

export interface GatewayUpstreamCounters {
    requests: number;
    fails: number;
}

export interface GatewayRuntime {
    readonly stackDir: string;
    hasStack(): boolean;
    readConfig(): string | null;
    writeConfig(content: string): boolean;
    writeAcmeRoot(content: string | null): boolean;
    writeCompose(settings: GatewaySettings, version: string, options?: GatewayComposeOptions): boolean;
    /** Write desired static certificate/key files (mode 0600) without deleting stale ones. */
    writeStaticCertificates?(files: readonly GatewayStaticCertificateFile[]): boolean;
    /** Read the current static certificate/key pairs so a rollback can restore them. */
    readStaticCertificates?(): readonly GatewayStaticCertificateFile[];
    /** Remove static certificate/key files that no longer belong to an active route. */
    pruneStaticCertificates?(activeRouteIds: readonly string[]): void;
    readCompose(): string | null;
    getContainer(): Promise<GatewayContainerInfo | null>;
    getContainerNetworks(id: string): Promise<string[]>;
    composeUp(): Promise<void>;
    composeStop(): Promise<void>;
    /** Remove the managed compose file and marker (rollback of a fresh gateway stack). */
    removeCompose?(): void;
    validateConfig(running: boolean, image: string): Promise<GatewayConfigValidation>;
    reload(): Promise<void>;
    connectNetwork(id: string, network: string): Promise<void>;
    disconnectNetwork(id: string, network: string): Promise<CommandResult>;
    queryUpstreams(): Promise<Map<string, GatewayUpstreamCounters>>;
    queryDataPlaneStatus(): Promise<GatewayDataPlaneStatus | null>;
    /** Active HTTP requests per route from the Impila gateway image; absent on upstream Caddy images. */
    queryInflight?(): Promise<Map<string, number> | null>;
    probe(ip: string, port: number, healthPath: string, timeoutMs: number, host?: string): Promise<GatewayTargetHealth>;
}

function writeIfChanged(file: string, content: string): boolean {
    try {
        if (readFileSync(file, "utf8") === content) {
            return false;
        }
    } catch {
        // Missing file: write it below.
    }
    const tmp = `${file}.impila-tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, file);
    return true;
}

function commandOutput(res: CommandResult): string {
    return [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
}

function commandFailureDetail(res: CommandResult, fallback: string): string {
    return commandOutput(res) || res.error?.message || fallback;
}

function isDockerRuntimeFailure(output: string): boolean {
    return /error response from daemon|failed to start container|failed to create task|no such container|cannot connect to the docker daemon|is not running/i.test(
        output,
    );
}

function classifyValidationCommand(res: CommandResult): GatewayConfigValidation {
    const output = commandOutput(res);
    if (res.error || res.timedOut) {
        return { ok: false, kind: "runtime-error", output: output || res.error?.message || "validation command timed out or failed" };
    }
    if (res.code !== 0) {
        if (isDockerRuntimeFailure(output)) {
            return { ok: false, kind: "runtime-error", output };
        }
        return { ok: false, kind: "invalid-config", output };
    }
    return { ok: true, kind: "ok", output };
}

function writeIfChanged0600(file: string, content: string): boolean {
    try {
        const privateMode = process.platform === "win32" || (statSync(file).mode & 0o777) === 0o600;
        if (readFileSync(file, "utf8") === content && privateMode) {
            return false;
        }
    } catch {
        // Missing file: write it below.
    }
    const tmp = file + ".impila-tmp-" + process.pid + "-" + Date.now();
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return true;
}

/** Docker/file adapter for the managed gateway stack (one per node). */
export class GatewayStack implements GatewayRuntime {
    readonly stackDir: string;
    private readonly runner: GatewayCommandRunner;
    private validationCounter = 0;

    constructor(stacksDir: string, runner: GatewayCommandRunner = runCommand) {
        this.stackDir = path.join(stacksDir, GATEWAY_STACK_NAME);
        this.runner = runner;
    }

    private get caddyDir(): string {
        return path.join(this.stackDir, GATEWAY_CONFIG_DIR);
    }

    private get configPath(): string {
        return path.join(this.caddyDir, GATEWAY_CONFIG_FILE);
    }

    private get composePath(): string {
        return path.join(this.stackDir, GATEWAY_COMPOSE_FILE);
    }

    hasStack(): boolean {
        return readManagedStackMarker(this.stackDir) !== null;
    }

    readConfig(): string | null {
        try {
            return readFileSync(this.configPath, "utf8");
        } catch {
            return null;
        }
    }

    writeConfig(content: string): boolean {
        mkdirSync(this.caddyDir, { recursive: true });
        return writeIfChanged(this.configPath, content);
    }

    writeAcmeRoot(content: string | null): boolean {
        mkdirSync(this.caddyDir, { recursive: true });
        const rootPath = path.join(this.caddyDir, GATEWAY_ACME_ROOT_FILE);
        const normalized = content && content.trim().length > 0 ? content.trimEnd() + "\n" : null;
        if (normalized === null) {
            try {
                unlinkSync(rootPath);
                return true;
            } catch {
                return false;
            }
        }
        return writeIfChanged(rootPath, normalized);
    }

    readCompose(): string | null {
        try {
            return readFileSync(this.composePath, "utf8");
        } catch {
            return null;
        }
    }

    writeCompose(settings: GatewaySettings, version: string, options?: GatewayComposeOptions): boolean {
        if (settings.httpPort === null || settings.httpsPort === null) {
            throw new Error("Gateway ports must be allocated before writing its compose file");
        }
        mkdirSync(this.stackDir, { recursive: true });
        mkdirSync(this.caddyDir, { recursive: true });
        mkdirSync(path.join(this.stackDir, "data"), { recursive: true });
        mkdirSync(path.join(this.stackDir, "config"), { recursive: true });
        const existingMarker = readManagedStackMarker(this.stackDir);
        if (!existingMarker || existingMarker.version !== version) {
            writeManagedStackMarker(this.stackDir, {
                managed: true,
                kind: GATEWAY_KIND,
                version,
                createdAt: existingMarker?.createdAt || new Date().toISOString(),
            });
        }
        const compose = renderGatewayCompose({
            image: settings.image,
            version,
            httpPort: settings.httpPort,
            httpsPort: settings.httpsPort,
            portPool: settings.portPool,
            dnsServers: settings.dnsServers,
            dataUdpPort: settings.dataUdpPort,
            dataWsPort: settings.dataWsPort,
            ...(options?.extraHosts ? { extraHosts: options.extraHosts } : {}),
        });
        return writeIfChanged(this.composePath, compose);
    }

    private get staticCertDir(): string {
        return path.join(this.caddyDir, GATEWAY_STATIC_CERT_DIR);
    }

    writeStaticCertificates(files: readonly GatewayStaticCertificateFile[]): boolean {
        mkdirSync(this.staticCertDir, { recursive: true });
        let changed = false;
        for (const file of files) {
            if (!isSafeGatewayStaticRouteId(file.routeId)) {
                throw new Error("Invalid static certificate route id: " + file.routeId);
            }
            const certificate = file.certificatePem.trimEnd() + "\n";
            const privateKey = file.privateKeyPem.trimEnd() + "\n";
            if (writeIfChanged0600(path.join(this.staticCertDir, file.routeId + ".crt"), certificate)) {
                changed = true;
            }
            if (writeIfChanged0600(path.join(this.staticCertDir, file.routeId + ".key"), privateKey)) {
                changed = true;
            }
        }
        return changed;
    }

    pruneStaticCertificates(activeRouteIds: readonly string[]): void {
        const active = new Set<string>();
        for (const routeId of activeRouteIds) {
            active.add(routeId + ".crt");
            active.add(routeId + ".key");
        }
        let entries: string[];
        try {
            entries = readdirSync(this.staticCertDir);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (active.has(entry)) {
                continue;
            }
            try {
                unlinkSync(path.join(this.staticCertDir, entry));
            } catch {
                // Best effort cleanup of stale static certificate files.
            }
        }
    }

    readStaticCertificates(): readonly GatewayStaticCertificateFile[] {
        let entries: string[];
        try {
            entries = readdirSync(this.staticCertDir);
        } catch {
            return [];
        }
        const routeIds = new Set<string>();
        for (const entry of entries) {
            if (entry.endsWith(".crt")) {
                const routeId = entry.slice(0, -4);
                if (isSafeGatewayStaticRouteId(routeId)) {
                    routeIds.add(routeId);
                }
            }
        }
        const files: GatewayStaticCertificateFile[] = [];
        for (const routeId of routeIds) {
            try {
                files.push({
                    routeId,
                    certificatePem: readFileSync(path.join(this.staticCertDir, routeId + ".crt"), "utf8"),
                    privateKeyPem: readFileSync(path.join(this.staticCertDir, routeId + ".key"), "utf8"),
                });
            } catch {
                // Ignore incomplete certificate/key pairs.
            }
        }
        return files;
    }

    private composeArgs(...rest: string[]): string[] {
        return ["compose", "-p", GATEWAY_STACK_NAME, "-f", GATEWAY_COMPOSE_FILE, ...rest];
    }

    private async run(args: string[], timeoutMs = GATEWAY_EXEC_TIMEOUT_MS): Promise<CommandResult> {
        return this.runner("docker", args, { cwd: this.stackDir, timeoutMs });
    }

    async composeUp(): Promise<void> {
        const res = await this.run(this.composeArgs("up", "-d"), GATEWAY_COMPOSE_TIMEOUT_MS);
        if (res.error || res.code !== 0) {
            const detail = (res.stderr || res.stdout || res.error?.message || "unknown error").trim();
            throw new Error("Failed to start the managed gateway stack: " + detail);
        }
    }

    async composeStop(): Promise<void> {
        const res = await this.run(this.composeArgs("stop"), GATEWAY_STOP_TIMEOUT_MS);
        if (res.error || res.code !== 0) {
            const detail = (res.stderr || res.stdout || res.error?.message || "unknown error").trim();
            throw new Error("Failed to stop the managed gateway stack: " + detail);
        }
    }

    removeCompose(): void {
        try {
            unlinkSync(this.composePath);
        } catch {
            // Missing compose file.
        }
        try {
            unlinkSync(managedMarkerPath(this.stackDir));
        } catch {
            // Missing marker file.
        }
    }

    async getContainer(): Promise<GatewayContainerInfo | null> {
        const res = await this.runner(
            "docker",
            [
                "ps",
                "-a",
                "--filter",
                `label=com.docker.compose.project=${GATEWAY_STACK_NAME}`,
                "--filter",
                `label=com.docker.compose.service=${GATEWAY_COMPOSE_SERVICE}`,
                "--format",
                "{{json .}}",
            ],
            { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS },
        );
        if (res.error || res.code !== 0) {
            throw new Error(
                "Failed to inspect the managed gateway: " + (res.stderr || res.error?.message || "docker command failed").trim(),
            );
        }
        const containers: GatewayContainerInfo[] = [];
        for (const line of res.stdout.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) {
                continue;
            }
            try {
                const parsed = JSON.parse(trimmed) as { ID?: unknown; State?: unknown; Image?: unknown };
                if (typeof parsed.ID !== "string" || parsed.ID.length === 0) {
                    continue;
                }
                const state = typeof parsed.State === "string" ? parsed.State : "unknown";
                containers.push({
                    id: parsed.ID,
                    state,
                    running: state === "running",
                    image: typeof parsed.Image === "string" ? parsed.Image : "",
                });
            } catch {
                // Ignore malformed docker ps output lines.
            }
        }
        if (containers.length === 0) {
            return null;
        }
        return containers.find((container) => container.running) ?? containers[0];
    }

    async getContainerNetworks(id: string): Promise<string[]> {
        const res = await this.runner("docker", ["inspect", "--format", "{{json .NetworkSettings.Networks}}", id], {
            timeoutMs: GATEWAY_EXEC_TIMEOUT_MS,
        });
        if (res.error || res.code !== 0) {
            throw new Error(
                "Failed to inspect managed gateway networks: " + (res.stderr || res.error?.message || "docker command failed").trim(),
            );
        }
        try {
            const parsed = JSON.parse(res.stdout.trim() || "{}") as Record<string, unknown>;
            return Object.keys(parsed).sort();
        } catch {
            return [];
        }
    }

    async validateConfig(running: boolean, image: string): Promise<GatewayConfigValidation> {
        if (running) {
            const res = await this.run(
                this.composeArgs("exec", "-T", GATEWAY_COMPOSE_SERVICE, "caddy", "validate", "--config", GATEWAY_CONTAINER_CONFIG_PATH),
            );
            return classifyValidationCommand(res);
        }
        // Validate a one-off container from an image that is not running. Pull
        // failures are classified separately so they are not reported as Caddy
        // rejecting the generated configuration.
        const inspect = await this.runner("docker", ["image", "inspect", image], { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS });
        if (inspect.error || inspect.code !== 0) {
            const pull = await this.runner("docker", ["pull", image], { timeoutMs: GATEWAY_COMPOSE_TIMEOUT_MS });
            if (pull.error || pull.timedOut || pull.code !== 0) {
                return {
                    ok: false,
                    kind: "image-unavailable",
                    output: commandFailureDetail(pull, "docker pull failed"),
                };
            }
        }
        const name = `impila-gateway-validate-${process.pid}-${Date.now()}-${this.validationCounter++}`;
        const create = await this.runner(
            "docker",
            [
                "create",
                "--name",
                name,
                "--label",
                `${GATEWAY_VALIDATION_LABEL}=true`,
                "-v",
                `${this.caddyDir}:/etc/caddy:ro`,
                image,
                "caddy",
                "validate",
                "--config",
                GATEWAY_CONTAINER_CONFIG_PATH,
            ],
            { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS },
        );
        if (create.error || create.code !== 0) {
            return {
                ok: false,
                kind: "runtime-error",
                output: commandFailureDetail(create, "docker create failed"),
            };
        }
        try {
            const start = await this.runner("docker", ["start", "-a", name], { timeoutMs: GATEWAY_VALIDATE_TIMEOUT_MS });
            return classifyValidationCommand(start);
        } finally {
            try {
                await this.runner("docker", ["rm", "-f", name], { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS });
            } catch {
                // Best-effort cleanup; the container is named and labelled for manual removal.
            }
        }
    }

    async reload(): Promise<void> {
        const res = await this.run(
            this.composeArgs(
                "exec",
                "-T",
                GATEWAY_COMPOSE_SERVICE,
                "caddy",
                "reload",
                "--config",
                GATEWAY_CONTAINER_CONFIG_PATH,
                "--force",
            ),
        );
        if (res.error || res.code !== 0) {
            throw new Error(
                "Failed to reload the managed gateway: " + (res.stderr || res.stdout || res.error?.message || "unknown error").trim(),
            );
        }
    }

    async connectNetwork(id: string, network: string): Promise<void> {
        const res = await this.runner("docker", ["network", "connect", network, id], { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS });
        if (res.error || res.code !== 0) {
            throw new Error(
                `Failed to attach the managed gateway to network ${network}: ` +
                    (res.stderr || res.error?.message || "docker command failed").trim(),
            );
        }
    }

    async disconnectNetwork(id: string, network: string): Promise<CommandResult> {
        return this.runner("docker", ["network", "disconnect", network, id], { timeoutMs: GATEWAY_EXEC_TIMEOUT_MS });
    }

    async queryUpstreams(): Promise<Map<string, GatewayUpstreamCounters>> {
        const res = await this.run(
            this.composeArgs("exec", "-T", GATEWAY_COMPOSE_SERVICE, "curl", "-fsS", `${GATEWAY_ADMIN_URL}/reverse_proxy/upstreams`),
        );
        const map = new Map<string, GatewayUpstreamCounters>();
        if (res.error || res.code !== 0) {
            return map;
        }
        try {
            const parsed = JSON.parse(res.stdout.trim() || "[]") as Array<{ address?: unknown; num_requests?: unknown; fails?: unknown }>;
            if (Array.isArray(parsed)) {
                for (const entry of parsed) {
                    if (typeof entry.address !== "string") {
                        continue;
                    }
                    map.set(entry.address, {
                        requests: typeof entry.num_requests === "number" ? entry.num_requests : 0,
                        fails: typeof entry.fails === "number" ? entry.fails : 0,
                    });
                }
            }
        } catch {
            // Current counters are optional status information.
        }
        return map;
    }

    async queryDataPlaneStatus(): Promise<GatewayDataPlaneStatus | null> {
        const res = await this.run(
            this.composeArgs("exec", "-T", GATEWAY_COMPOSE_SERVICE, "curl", "-fsS", "http://localhost:2019/impila/status"),
        );
        if (res.error || res.code !== 0) {
            return null;
        }
        try {
            return parseGatewayDataPlaneStatus(JSON.parse(res.stdout.trim() || "null") as unknown);
        } catch {
            return null;
        }
    }

    async queryInflight(): Promise<Map<string, number> | null> {
        const res = await this.run(
            this.composeArgs("exec", "-T", GATEWAY_COMPOSE_SERVICE, "curl", "-fsS", "http://localhost:2019/impila/inflight"),
        );
        if (res.error || res.code !== 0) {
            return null;
        }
        try {
            return parseGatewayInflightStatus(JSON.parse(res.stdout.trim() || "null") as unknown);
        } catch {
            return null;
        }
    }

    async probe(ip: string, port: number, healthPath: string, timeoutMs: number, hostHeader?: string): Promise<GatewayTargetHealth> {
        const address = ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip;
        const url = `http://${address}:${port}${healthPath}`;
        const seconds = Math.max(0.5, Math.min(30, timeoutMs / 1000));
        const curlArgs = ["-fsS", "-o", "/dev/null", "--max-time", String(seconds)];
        if (hostHeader) {
            curlArgs.push("-H", `Host: ${hostHeader}`);
        }
        curlArgs.push(url);
        const res = await this.run(
            this.composeArgs("exec", "-T", GATEWAY_COMPOSE_SERVICE, "curl", ...curlArgs),
            Math.max(GATEWAY_EXEC_TIMEOUT_MS, timeoutMs + 3000),
        );
        if (res.error || res.timedOut) {
            return "unknown";
        }
        if (res.code === 0) {
            return "healthy";
        }
        if (res.code === 22 || res.code === 7 || res.code === 28 || res.code === 52 || res.code === 56) {
            return "unhealthy";
        }
        return "unknown";
    }
}
