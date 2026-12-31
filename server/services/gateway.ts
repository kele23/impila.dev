import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import {
    GATEWAY_ACME_ROOT_PATH,
    GATEWAY_CERTSTORE_PATH,
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    GATEWAY_MAX_HEALTH_INTERVAL_MS,
    GATEWAY_MAX_UPSTREAMS,
    GATEWAY_MAX_HEALTH_TIMEOUT_MS,
    GATEWAY_MAX_HOSTNAMES,
    GATEWAY_MIN_HEALTH_INTERVAL_MS,
    GATEWAY_MIN_HEALTH_TIMEOUT_MS,
    GATEWAY_STACK_NAME,
    defaultGatewayImage,
    gatewayCompatibilityError,
    gatewayIngressCompatible,
    gatewayUpstreamKey,
    defaultGatewayTlsMode,
    isImpilaGatewayImage,
    isSafeGatewayStaticRouteId,
    isGatewayAlgorithm,
    isGatewayPort,
    isGatewayRouteRole,
    isGatewayTlsMode,
    normalizeGatewayHealthPath,
    normalizeGatewayHostnames,
    normalizeGatewayUpstreams,
    parseGatewayUpstream,
    type GatewayAlgorithm,
    type GatewayAnnouncementSnapshot,
    type GatewayDataPlaneStatus,
    type GatewayIngressMode,
    type GatewayMoveRouteInput,
    type GatewayOverview,
    type GatewayPeerDescriptor,
    type GatewayRoute,
    type GatewayRouteAnnouncement,
    type GatewayRouteKind,
    type GatewayRouteRole,
    type GatewayRouteParticipant,
    type GatewayRouteStatus,
    type GatewayServicePorts,
    type GatewaySettings,
    type GatewayStackStatus,
    type GatewayStaticCertificateInput,
    type GatewayStatus,
    type GatewayTarget,
    type GatewayTargetHealth,
    type GatewayTlsMode,
    type GatewayWarning,
} from "../../common/gateway";
import type { GatewayPlacementHealth } from "../../common/gateway-placement";
import { ingressHostsOverlap, normalizeIngressHost } from "../../common/ports";
import type { GatewayRouteRepository, GatewayRouteRow } from "../db/repositories";
import { log } from "../log";
import { localGatewayDescriptor } from "./node-identity";
import type { NodeIdentityService } from "./node-identity";
import { parseStoredGatewayDescriptor, parseStoredPeerCapabilities } from "./peers";
import type { PeerService, PeerStatus } from "./peers";
import { ValidationError } from "../util";
import { runCommand } from "./commands";
import { DockerEventsWatcher } from "./gateway-events";
import { renderGatewayConfig, type GatewayConfigEntry, type GatewayConfigImpila } from "./gateway-config";
import type { CertStoreService } from "./cert-store";
import { certificateExpiryWarnings } from "./cert-store";
import { validateStaticCertificate } from "./cert-crypto";
import {
    buildLocalRouteAnnouncement,
    GATEWAY_ANNOUNCE_EVENT,
    GatewayAnnouncements,
    type GatewayAnnouncementUpdateResult,
} from "./gateway-announcements";
import { getGatewaySettings, normalizeGatewaySettings, parseGatewaySettingsPatch, saveGatewaySettings } from "./gateway-settings";
import {
    allocateGatewayPorts,
    GATEWAY_DEFAULT_NETWORK,
    GatewayStack,
    type GatewayConfigValidation,
    type GatewayContainerInfo,
    type GatewayRuntime,
    type GatewayStaticCertificateFile,
    type GatewayUpstreamCounters,
} from "./gateway-stack";
import {
    composeServiceExists,
    detectComposeServicePorts,
    discoverRouteTargets,
    type DiscoverRouteTargetsInput,
    type RouteTargetSelection,
} from "./gateway-targets";
import { readManagedStackMarker } from "./managed-stack";
import type { PortInventorySnapshot } from "./port-inventory";
import type { SettingsService } from "./settings";
import type { StackService } from "./stacks";

/** Subset of PeerManager used to send announcements and read peer status. */
export interface GatewayPeerTransport {
    call(peerNodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void, timeoutMs?: number): void;
    broadcast(event: string, args: unknown[]): void;
    getStatus(nodeId: string): PeerStatus;
}

export interface GatewayServiceOptions {
    stacksDir: string;
    version: string;
    repo: GatewayRouteRepository;
    settings: SettingsService;
    stackService: StackService;
    inventory: (options?: { fresh?: boolean }) => Promise<PortInventorySnapshot>;
    runtime?: GatewayRuntime;
    discover?: (input: DiscoverRouteTargetsInput) => Promise<RouteTargetSelection>;
    /** Disable the docker events watcher (tests, hosts without docker events). */
    watchEvents?: boolean;
    eventDebounceMs?: number;
    resyncIntervalMs?: number;
    probeCacheTtlMs?: number;
    now?: () => number;
    /** Node identity used to sign the gateway data plane credential. */
    identity?: NodeIdentityService;
    /** Paired peers used to build the gateway data plane peer list. */
    peers?: PeerService;
    /** Peer tunnel transport used to exchange route announcements. */
    peerManager?: GatewayPeerTransport;
    /** Injected announcement store (tests); otherwise created from identity + peers. */
    announcements?: GatewayAnnouncements;
    /** Explicit entry participation override; when set it replaces announcement derivation. */
    entryInfo?: (route: GatewayRoute) => GatewayConfigEntry | undefined;
    /** Called when the local gateway descriptor changed and peers must be refreshed. */
    onLocalGatewayInfoChange?: () => void;
    /** Shared replicated certificate store (static TLS uploads and overview inventory). */
    certStore?: CertStoreService;
    /** Local Impila HTTP port reachable by the gateway as host.docker.internal. */
    apiPort?: number;
}

/** Bounded defaults for the gateway-aware move drain wait. */
export const GATEWAY_MOVE_DRAIN_TIMEOUT_MS = 30_000;
export const GATEWAY_MOVE_DRAIN_POLL_MS = 250;
export const GATEWAY_MOVE_DRAIN_QUIET_MS = 500;
/** Bounded defaults for the destination route health gate. */
export const GATEWAY_MOVE_HEALTH_TIMEOUT_MS = 30_000;
export const GATEWAY_MOVE_HEALTH_POLL_MS = 1_000;
/** Clamp bounds for peer-supplied health-gate timing so one activation cannot pin the queue. */
export const GATEWAY_MOVE_HEALTH_TIMEOUT_MIN_MS = 10;
export const GATEWAY_MOVE_HEALTH_TIMEOUT_MAX_MS = 30_000;
export const GATEWAY_MOVE_HEALTH_POLL_MIN_MS = 1;
export const GATEWAY_MOVE_HEALTH_POLL_MAX_MS = 5_000;

/** Source route snapshot captured before a gateway-aware move retracts it. */
export interface GatewaySuspendedRoute {
    route: GatewayRoute;
    /** Static TLS material carried to the destination route, when present. */
    staticCertificate?: GatewayStaticCertificateInput;
}

export interface GatewayDrainWaitOptions {
    timeoutMs?: number;
    pollMs?: number;
    quietMs?: number;
}

export interface GatewayDrainWaitResult {
    drained: boolean;
    waitedMs: number;
    remainingRequests: number;
    remainingStreams: number;
    timedOut: boolean;
    reason?: string;
}

export interface GatewayRouteHealthTarget {
    address: string;
    containerHealth: GatewayTargetHealth;
    probe: GatewayTargetHealth;
}

export interface GatewayRouteHealthSnapshot {
    healthy: boolean;
    targets: GatewayRouteHealthTarget[];
    error?: string;
}

export interface GatewayActivateMovedRouteResult {
    route: GatewayRoute;
    health: GatewayRouteHealthSnapshot;
}

export interface GatewayActivateMovedRouteInput {
    route: GatewayMoveRouteInput;
    timeoutMs?: number;
    pollMs?: number;
}

function delayMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, Math.max(1, ms));
    });
}

function resolvePositiveMs(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function clampMs(value: unknown, fallback: number, min: number, max: number): number {
    const resolved = resolvePositiveMs(value, fallback);
    return Math.min(max, Math.max(min, resolved));
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function tail(text: string, max: number): string {
    const trimmed = text.trim();
    return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new ValidationError(label + " must be an object");
    }
    return value;
}

function requireNonEmptyString(value: unknown, name: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new ValidationError(`${name} must be a non-empty string`);
    }
    return value.trim();
}

function optionalString(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new ValidationError("Route id must be a string");
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function requireInteger(value: unknown, name: string, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new ValidationError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function requireBoolean(value: unknown, name: string): boolean {
    if (typeof value !== "boolean") {
        throw new ValidationError(`${name} must be a boolean`);
    }
    return value;
}

function parseHostnamesJson(raw: string): string[] {
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return parsed.filter((value): value is string => typeof value === "string");
        }
    } catch {
        // Fall through to an empty list; the route will be reported as invalid ingress when applied.
    }
    return [];
}

function parseUpstreamsJson(raw: unknown): string[] {
    if (typeof raw !== "string") {
        return [];
    }
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return normalizeGatewayUpstreams(parsed).upstreams;
        }
    } catch {
        // Ignore corrupt stored upstream lists; the route will be reported as invalid when applied.
    }
    return [];
}

function endpointTargets(route: GatewayRoute): GatewayTarget[] {
    const targets: GatewayTarget[] = [];
    for (const address of route.upstreams) {
        const parsed = parseGatewayUpstream(address);
        if (!parsed) {
            continue;
        }
        targets.push({
            containerId: "",
            containerName: "",
            network: "",
            ip: parsed.host,
            address: parsed.address,
            port: parsed.port,
            health: "unknown",
            requests: null,
            fails: null,
        });
    }
    return targets;
}

/** Field name of a caller-supplied value that disagrees with a joined announcement. */
function joinInputMismatch(record: Record<string, unknown>, announcement: GatewayRouteAnnouncement): string | null {
    if (record.ingressMode !== undefined && record.ingressMode !== announcement.ingressMode) {
        return "ingressMode";
    }
    if (record.hostnames !== undefined) {
        const normalized = normalizeGatewayHostnames(record.hostnames);
        if (normalized.invalid.length > 0 || normalized.hostnames.length === 0) {
            return "hostnames";
        }
        if (announcement.ingressMode !== "hostname") {
            return "hostnames";
        }
        const compatible = gatewayIngressCompatible(
            { ingressMode: "hostname", hostnames: normalized.hostnames, listenPort: null },
            announcement,
        );
        if (!compatible) {
            return "hostnames";
        }
    }
    if (record.listenPort !== undefined && record.listenPort !== announcement.listenPort) {
        return "listenPort";
    }
    if (record.tlsMode !== undefined && record.tlsMode !== announcement.tlsMode) {
        return "tlsMode";
    }
    if (record.tlsCertRef !== undefined) {
        const supplied = record.tlsCertRef === null || record.tlsCertRef === "" ? null : record.tlsCertRef;
        if (supplied !== announcement.tlsCertRef) {
            return "tlsCertRef";
        }
    }
    if (record.algorithm !== undefined && record.algorithm !== announcement.algorithm) {
        return "algorithm";
    }
    if (record.healthPath !== undefined) {
        const normalized = normalizeGatewayHealthPath(record.healthPath);
        if (!normalized || normalized !== announcement.healthPath) {
            return "healthPath";
        }
    }
    if (record.healthIntervalMs !== undefined && record.healthIntervalMs !== announcement.healthIntervalMs) {
        return "healthIntervalMs";
    }
    if (record.healthTimeoutMs !== undefined && record.healthTimeoutMs !== announcement.healthTimeoutMs) {
        return "healthTimeoutMs";
    }
    if (record.healthChecks !== undefined && record.healthChecks !== announcement.healthChecks) {
        return "healthChecks";
    }
    return null;
}

function routeLabel(route: GatewayRoute): string {
    return route.kind === "endpoint" ? `endpoint "${route.service}"` : `${route.stack}/${route.service}`;
}

export function gatewayRouteFromRow(row: GatewayRouteRow): GatewayRoute {
    const ingressMode: GatewayIngressMode = row.ingress_mode === "port" ? "port" : "hostname";
    const algorithm: GatewayAlgorithm = isGatewayAlgorithm(row.algorithm) ? row.algorithm : GATEWAY_DEFAULT_ALGORITHM;
    const tlsMode: GatewayTlsMode = isGatewayTlsMode(row.tls_mode) ? row.tls_mode : "none";
    const kind: GatewayRouteKind = row.kind === "endpoint" ? "endpoint" : "stack";
    const role: GatewayRouteRole = isGatewayRouteRole(row.role) ? row.role : "local";
    return {
        id: row.id,
        enabled: row.enabled === 1,
        kind,
        role,
        stack: row.stack,
        service: row.service,
        targetPort: row.target_port,
        upstreams: parseUpstreamsJson(row.upstreams),
        healthChecks: row.health_checks !== 0,
        ingressMode,
        hostnames: parseHostnamesJson(row.hostnames),
        listenPort: row.listen_port,
        healthPath: row.health_path,
        healthIntervalMs: row.health_interval_ms,
        healthTimeoutMs: row.health_timeout_ms,
        algorithm,
        tlsMode,
        tlsCertRef: row.tls_cert_ref,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/** Traffic facts for one stack's enabled gateway routes, used by Ops auto-sleep. */
export interface GatewayStackTraffic {
    /** True when the stack has at least one enabled stack route on this node. */
    routed: boolean;
    routes: string[];
    activeRequests: number;
    activeStreams: number;
    /** Sum of Caddy request counters for the stack's upstreams, or null when unavailable. */
    requests: number | null;
    /** False when any traffic signal could not be read (auto-sleep must fail closed). */
    available: boolean;
    reason: string | null;
}

/** Collect every host TCP port in use by stacks other than the managed gateway. */
export function hostPortsFromInventory(snapshot: PortInventorySnapshot, excludeStack?: string): Set<number> {
    const ports = new Set<number>();
    for (const entry of snapshot.entries) {
        if (excludeStack && entry.stackName === excludeStack) {
            continue;
        }
        for (let port = entry.hostStart; port <= entry.hostEnd; port++) {
            ports.add(port);
        }
    }
    return ports;
}

function hostPortOwner(snapshot: PortInventorySnapshot, port: number): string | null {
    for (const entry of snapshot.entries) {
        if (entry.stackName === GATEWAY_STACK_NAME || entry.protocol !== "tcp") {
            continue;
        }
        if (entry.hostStart <= port && port <= entry.hostEnd) {
            return `${entry.stackName}/${entry.service}`;
        }
    }
    return null;
}

/** Orchestrates gateway route persistence, target discovery, Caddy config and reloads. */
export class GatewayService {
    private readonly stacksDir: string;
    private readonly version: string;
    private readonly repo: GatewayRouteRepository;
    private readonly settingsService: SettingsService;
    private readonly stackService: StackService;
    private readonly inventory: (options?: { fresh?: boolean }) => Promise<PortInventorySnapshot>;
    private readonly runtime: GatewayRuntime;
    private readonly discover: (input: DiscoverRouteTargetsInput) => Promise<RouteTargetSelection>;
    private readonly eventDebounceMs: number;
    private readonly resyncIntervalMs: number;
    private readonly probeCacheTtlMs: number;
    private readonly now: () => number;
    private readonly identity: NodeIdentityService | undefined;
    private readonly peers: PeerService | undefined;
    private readonly peerManager: GatewayPeerTransport | undefined;
    private readonly announcementsOverride: GatewayAnnouncements | undefined;
    private announcementsService: GatewayAnnouncements | undefined;
    private readonly entryInfo: ((route: GatewayRoute) => GatewayConfigEntry | undefined) | undefined;
    private readonly onLocalGatewayInfoChange: (() => void) | undefined;
    private readonly certStore: CertStoreService | undefined;
    private readonly apiPort: number;
    private readonly watcher: DockerEventsWatcher | null = null;
    private started = false;
    private stopped = false;
    private queue: Promise<void> = Promise.resolve();
    private eventTimer: ReturnType<typeof setTimeout> | null = null;
    private resyncTimer: ReturnType<typeof setInterval> | null = null;
    private appliedRouteIds = new Set<string>();
    private gatewayError: string | null = null;
    private needsReload = false;
    private probeCache = new Map<string, { at: number; health: GatewayTargetHealth }>();
    private lastLocalDescriptorJson: string | null | undefined = undefined;

    constructor(options: GatewayServiceOptions) {
        this.stacksDir = options.stacksDir;
        this.version = options.version;
        this.repo = options.repo;
        this.settingsService = options.settings;
        this.stackService = options.stackService;
        this.inventory = options.inventory;
        this.runtime = options.runtime ?? new GatewayStack(options.stacksDir);
        this.discover = options.discover ?? ((input) => discoverRouteTargets(runCommand, input));
        this.eventDebounceMs = options.eventDebounceMs ?? 500;
        this.resyncIntervalMs = options.resyncIntervalMs ?? 60_000;
        this.probeCacheTtlMs = options.probeCacheTtlMs ?? 10_000;
        this.now = options.now ?? (() => Date.now());
        this.identity = options.identity;
        this.peers = options.peers;
        this.peerManager = options.peerManager;
        this.announcementsOverride = options.announcements;
        this.entryInfo = options.entryInfo;
        this.onLocalGatewayInfoChange = options.onLocalGatewayInfoChange;
        this.certStore = options.certStore;
        this.apiPort = options.apiPort ?? 5001;
        if (options.watchEvents !== false) {
            this.watcher = new DockerEventsWatcher((event) => this.handleDockerEvent(event), {
                onReconnected: () => this.requestReconcile("events-reconnected"),
            });
        }
    }

    async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;
        this.stopped = false;
        this.resyncTimer = setInterval(() => {
            if (this.watcher?.running) {
                this.requestReconcile("resync");
            }
        }, this.resyncIntervalMs);
        this.resyncTimer.unref?.();
        try {
            await this.enqueue(() => this.reconcileInternal("startup"));
        } catch (error) {
            log.error("gateway", "Startup reconcile failed: " + messageOf(error));
        }
    }

    /** Fail clearly when the running gateway module reports an incompatible schema/version. */
    private async checkRunningGatewayCompatibility(settings?: GatewaySettings): Promise<void> {
        const currentSettings = settings ?? (await getGatewaySettings(this.settingsService));
        if (!currentSettings.enabled || !isImpilaGatewayImage(currentSettings.image)) {
            return;
        }
        let container: GatewayContainerInfo | null = null;
        try {
            container = await this.runtime.getContainer();
        } catch (error) {
            log.debug("gateway", "Failed to inspect the managed gateway during startup: " + messageOf(error));
            return;
        }
        if (!container?.running) {
            return;
        }
        // The configured target image differs from the running container, so a
        // reconcile will validate and replace it; do not block that upgrade.
        if (container.image && container.image !== currentSettings.image) {
            return;
        }
        const { compatibilityError } = await this.queryCompatibleDataPlaneStatus(currentSettings);
        if (compatibilityError) {
            this.gatewayError = compatibilityError;
            throw new Error(compatibilityError);
        }
    }

    /** Read /impila/status and report schema/version mismatches instead of treating them as unavailable. */
    private async queryCompatibleDataPlaneStatus(
        settings: GatewaySettings,
    ): Promise<{ status: GatewayDataPlaneStatus | null; compatibilityError: string | null }> {
        if (!isImpilaGatewayImage(settings.image)) {
            return { status: null, compatibilityError: null };
        }
        let status: GatewayDataPlaneStatus | null = null;
        try {
            status = await this.runtime.queryDataPlaneStatus();
        } catch (error) {
            log.debug("gateway", "Failed to read gateway data plane status: " + messageOf(error));
            return { status: null, compatibilityError: null };
        }
        if (!status) {
            return { status: null, compatibilityError: null };
        }
        const compatibilityError = gatewayCompatibilityError(status, { image: defaultGatewayImage() });
        if (compatibilityError) {
            return { status: null, compatibilityError };
        }
        return { status, compatibilityError: null };
    }

    /** Restore the previous image/config when a swapped gateway reports an incompatible module. */
    private async rollbackGatewayCompatibilityFailure(
        previousSettings: GatewaySettings,
        previousConfig: string | null,
        previousCompose: string | null,
        previousStaticCertificates: readonly GatewayStaticCertificateFile[] | null,
        previousContainer: GatewayContainerInfo | null,
        planned: GatewaySettings,
        composeChanged: boolean,
    ): Promise<void> {
        if (!composeChanged && planned.image === previousSettings.image) {
            return;
        }
        try {
            await saveGatewaySettings(this.settingsService, previousSettings);
            if (previousConfig !== null) {
                this.runtime.writeConfig(previousConfig);
            }
            this.runtime.writeAcmeRoot(
                previousSettings.acmeDirectory && previousSettings.acmeTrustedRootPem ? previousSettings.acmeTrustedRootPem : null,
            );
            if (previousStaticCertificates !== null && this.runtime.writeStaticCertificates) {
                this.runtime.writeStaticCertificates(previousStaticCertificates);
                this.runtime.pruneStaticCertificates?.(previousStaticCertificates.map((file) => file.routeId));
            }
            const canRestoreComposeFile =
                previousCompose !== null && previousSettings.httpPort !== null && previousSettings.httpsPort !== null;
            if (canRestoreComposeFile) {
                this.runtime.writeCompose(previousSettings, this.version, {
                    extraHosts: isImpilaGatewayImage(previousSettings.image) ? ["host.docker.internal:host-gateway"] : [],
                });
                if (previousContainer?.running === true) {
                    await this.runtime.composeUp();
                } else {
                    await this.runtime.composeStop();
                }
            } else {
                await this.runtime.composeStop();
                this.runtime.removeCompose?.();
            }
        } catch (rollbackError) {
            log.error("gateway", "Failed to roll back the gateway after compatibility check failed: " + messageOf(rollbackError));
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        if (this.eventTimer) {
            clearTimeout(this.eventTimer);
            this.eventTimer = null;
        }
        if (this.resyncTimer) {
            clearInterval(this.resyncTimer);
            this.resyncTimer = null;
        }
        this.watcher?.stop();
        await this.enqueue(async () => undefined).catch(() => undefined);
    }

    /** Serialize mutations and reconciles; errors never poison the queue. */
    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const result = this.queue.then(task, task);
        this.queue = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    private handleDockerEvent(event: { project: string; action: string }): void {
        if (this.stopped || !event.project || event.project === GATEWAY_STACK_NAME) {
            return;
        }
        this.requestReconcile(`docker-${event.action}-${event.project}`);
    }

    /** Debounced reconcile usable by peer hooks, announcements and events. */
    requestReconcile(reason: string): void {
        if (this.stopped || this.eventTimer || !this.started) {
            return;
        }
        const timer = setTimeout(() => {
            this.eventTimer = null;
            void this.enqueue(() => this.reconcileInternal(reason)).catch((error) => {
                log.error("gateway", `Reconcile after ${reason} failed: ${messageOf(error)}`);
            });
        }, this.eventDebounceMs);
        timer.unref?.();
        this.eventTimer = timer;
    }

    /** Announcement store shared by apply, overview and peer handlers. */
    private getAnnouncements(): GatewayAnnouncements | undefined {
        if (this.announcementsOverride) {
            return this.announcementsOverride;
        }
        if (!this.identity || !this.peers) {
            return undefined;
        }
        if (!this.announcementsService) {
            const nodeId = this.identity.getLocalInfo().nodeId;
            const peerManager = this.peerManager;
            this.announcementsService = new GatewayAnnouncements({
                nodeId,
                peers: this.peers,
                now: this.now,
                ...(peerManager
                    ? {
                          statusOf: (target: string) => peerManager.getStatus(target),
                          sendToPeer: (target: string, snapshot: GatewayAnnouncementSnapshot) => {
                              peerManager.call(target, GATEWAY_ANNOUNCE_EVENT, [snapshot], () => undefined, 5000);
                          },
                          broadcast: (snapshot: GatewayAnnouncementSnapshot) => {
                              peerManager.broadcast(GATEWAY_ANNOUNCE_EVENT, [snapshot]);
                          },
                      }
                    : {}),
                onChange: () => this.requestReconcile("peer-announcements"),
            });
        }
        return this.announcementsService;
    }

    /** Rebuild and broadcast the local route announcement snapshot after an apply. */
    private updateLocalAnnouncements(routes: readonly GatewayRoute[], targetsByRoute: Map<string, GatewayTarget[]>): void {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return;
        }
        const announced: GatewayRouteAnnouncement[] = [];
        for (const route of routes) {
            if (route.kind !== "stack") {
                continue;
            }
            const announcement = buildLocalRouteAnnouncement(route, targetsByRoute.get(route.id)?.length ?? 0);
            if (announcement) {
                announced.push(announcement);
            }
        }
        announced.sort((a, b) => a.id.localeCompare(b.id));
        announcements.setLocalSnapshot({ routes: announced, endpoint: announcements.nodeId });
    }

    private retractLocalAnnouncements(): void {
        const announcements = this.getAnnouncements();
        if (announcements) {
            announcements.setLocalSnapshot({ routes: [], endpoint: announcements.nodeId });
        }
    }

    /** True when a route takes part in a shared entry (hook override or peer announcements). */
    private routeHasEntry(route: GatewayRoute): boolean {
        if (this.entryInfo) {
            return this.entryInfo(route) !== undefined;
        }
        return this.getAnnouncements()?.isRouteShared(route) === true;
    }

    private entryForRoute(route: GatewayRoute, localHealthyTargets: number): GatewayConfigEntry | undefined {
        if (this.entryInfo) {
            return this.entryInfo(route);
        }
        return this.getAnnouncements()?.deriveEntry(route, localHealthyTargets);
    }

    private localNodeInfo(): { nodeId: string; name: string } {
        if (this.identity) {
            try {
                const info = this.identity.getLocalInfo();
                return { nodeId: info.nodeId, name: info.name };
            } catch {
                // Fall through to a placeholder; participants still include remote peers.
            }
        }
        return { nodeId: "", name: "Local node" };
    }

    private buildRouteParticipants(route: GatewayRoute, localHealthyTargets: number): GatewayRouteParticipant[] {
        const local = this.localNodeInfo();
        const localWeight = Number.isFinite(localHealthyTargets) && localHealthyTargets > 0 ? Math.trunc(localHealthyTargets) : 0;
        const participants: GatewayRouteParticipant[] = [
            {
                nodeId: local.nodeId,
                name: local.name,
                isLocal: true,
                role: route.role,
                online: true,
                capability: true,
                healthyTargets: localWeight,
                weight: localWeight,
                hasLocalRow: true,
            },
        ];
        const announcements = this.getAnnouncements();
        if (!announcements || !this.peers) {
            return participants;
        }
        const rows = [...this.peers.list()].sort((a, b) => a.node_id.localeCompare(b.node_id));
        for (const row of rows) {
            const status = announcements.getPeerGatewayStatus(row.node_id);
            const snapshot = announcements.getPeerSnapshot(row.node_id);
            const announced = snapshot?.routes.find((candidate) => candidate.id === route.id);
            const requiresCertStore = route.tlsMode === "acme" || route.tlsMode === "static";
            const compatible =
                announced !== undefined &&
                announced.enabled &&
                route.kind === "stack" &&
                route.enabled &&
                route.ingressMode === "hostname" &&
                announced.ingressMode === "hostname" &&
                status.eligible &&
                (!requiresCertStore || status.certstoreCapable) &&
                gatewayIngressCompatible(route, announced);
            participants.push({
                nodeId: row.node_id,
                name: row.name,
                isLocal: false,
                role: announced?.role ?? null,
                online: status.online,
                capability: status.capable,
                healthyTargets: announced?.healthyTargets ?? 0,
                weight: compatible ? (announced?.healthyTargets ?? 0) : 0,
                hasLocalRow: announced !== undefined,
            });
        }
        return participants;
    }

    /** Apply a route announcement snapshot received from a paired peer. */
    receivePeerAnnouncements(peerNodeId: string, input: unknown): GatewayAnnouncementUpdateResult {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return { accepted: 0, stored: false, reason: "unavailable" };
        }
        return announcements.handlePeerSnapshot(peerNodeId, input);
    }

    /** Peer tunnel is ready: clear stale state, announce our routes and reconcile. */
    handlePeerReady(nodeId: string): void {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return;
        }
        const cleared = announcements.clearPeer(nodeId);
        announcements.sendLocalToPeer(nodeId);
        if (cleared) {
            this.requestReconcile("peer-ready");
        }
    }

    /** Peer tunnel closed: drop its announcements and re-derive entries. */
    handlePeerOffline(nodeId: string): void {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return;
        }
        announcements.clearPeer(nodeId);
        this.requestReconcile("peer-offline");
    }

    /** Peer info changed: re-evaluate eligibility, announce to it and reconcile. */
    handlePeerChanged(nodeId: string): void {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return;
        }
        if (!announcements.isPeerEligible(nodeId)) {
            announcements.clearPeer(nodeId);
        } else {
            announcements.sendLocalToPeer(nodeId);
        }
        this.requestReconcile("peer-changed");
    }

    private ensureWatcher(hasRoutes: boolean): void {
        if (!this.watcher) {
            return;
        }
        if (hasRoutes && !this.watcher.running) {
            this.watcher.start();
        } else if (!hasRoutes && this.watcher.running) {
            this.watcher.stop();
        }
    }

    /** Force a full reconcile of routes, targets, networks and config. */
    async reconcile(): Promise<void> {
        await this.enqueue(() => this.reconcileInternal("manual"));
    }

    private loadRoutes(): GatewayRoute[] {
        return this.repo.list().map(gatewayRouteFromRow);
    }

    private pruneStaleRoutes(routes: GatewayRoute[]): GatewayRoute[] {
        const kept: GatewayRoute[] = [];
        for (const route of routes) {
            if (route.kind === "endpoint" || route.role === "entry" || existsSync(path.join(this.stacksDir, route.stack))) {
                kept.push(route);
                continue;
            }
            this.repo.delete(route.id);
            this.appliedRouteIds.delete(route.id);
            log.info("gateway", `Removed gateway route ${route.id}: stack ${route.stack} no longer exists`);
        }
        return kept;
    }

    /**
     * Entry routes mirror the backend publication (settings, hostnames, TLS,
     * health) while keeping their local enabled flag. The backend stays the
     * source of truth so editing the publication updates every entry gateway.
     */
    private syncEntryRoutesFromAnnouncements(): void {
        const announcements = this.getAnnouncements();
        if (!announcements) {
            return;
        }
        for (const route of this.loadRoutes()) {
            if (route.role !== "entry") {
                continue;
            }
            const source = announcements.entrySourceAnnouncement(route);
            if (!source) {
                continue;
            }
            const changed =
                route.targetPort !== source.targetPort ||
                route.ingressMode !== source.ingressMode ||
                route.listenPort !== source.listenPort ||
                route.healthChecks !== source.healthChecks ||
                route.healthPath !== source.healthPath ||
                route.healthIntervalMs !== source.healthIntervalMs ||
                route.healthTimeoutMs !== source.healthTimeoutMs ||
                route.algorithm !== source.algorithm ||
                route.tlsMode !== source.tlsMode ||
                route.tlsCertRef !== source.tlsCertRef ||
                JSON.stringify(route.hostnames) !== JSON.stringify(source.hostnames);
            if (!changed) {
                continue;
            }
            this.repo.update(route.id, {
                targetPort: source.targetPort,
                ingressMode: source.ingressMode,
                hostnames: JSON.stringify(source.hostnames),
                listenPort: source.listenPort,
                healthChecks: source.healthChecks,
                healthPath: source.healthPath,
                healthIntervalMs: source.healthIntervalMs,
                healthTimeoutMs: source.healthTimeoutMs,
                algorithm: source.algorithm,
                tlsMode: source.tlsMode,
                tlsCertRef: source.tlsCertRef,
                updatedAt: new Date(this.now()).toISOString(),
            });
        }
    }

    private async reconcileInternal(reason: string): Promise<void> {
        if (this.stopped) {
            return;
        }
        this.syncEntryRoutesFromAnnouncements();
        const routes = this.pruneStaleRoutes(this.loadRoutes());
        try {
            await this.applyRoutes(routes, { reason });
        } catch (error) {
            log.error("gateway", `Reconcile failed (${reason}): ${messageOf(error)}`);
            throw error;
        }
    }

    private async planGatewaySettings(
        current: GatewaySettings,
        routes: readonly GatewayRoute[],
        snapshot?: PortInventorySnapshot,
    ): Promise<GatewaySettings> {
        if (
            current.httpPort !== null &&
            current.httpsPort !== null &&
            current.portPool.length > 0 &&
            current.dataUdpPort !== null &&
            current.dataWsPort !== null
        ) {
            return current;
        }
        const inv = snapshot ?? (await this.inventory({ fresh: true }));
        const occupied = hostPortsFromInventory(inv, GATEWAY_STACK_NAME);
        const requiredPoolPorts = routes
            .filter((route) => route.ingressMode === "port" && route.listenPort !== null)
            .map((route) => route.listenPort as number);
        const ports = allocateGatewayPorts({
            occupied,
            httpPort: current.httpPort,
            httpsPort: current.httpsPort,
            portPool: current.portPool,
            dataUdpPort: current.dataUdpPort,
            dataWsPort: current.dataWsPort,
            requiredPoolPorts,
        });
        return {
            ...current,
            httpPort: ports.httpPort,
            httpsPort: ports.httpsPort,
            portPool: ports.portPool,
            dataUdpPort: ports.dataUdpPort,
            dataWsPort: ports.dataWsPort,
        };
    }

    /** Compute the descriptor advertised to peers for the current gateway state. */
    private descriptorForSettings(settings: GatewaySettings): GatewayPeerDescriptor | null {
        if (!this.identity) {
            return null;
        }
        if (!settings.enabled || settings.dataUdpPort === null || settings.dataWsPort === null) {
            return null;
        }
        const identity = this.identity.getOrCreateGatewayIdentity();
        return localGatewayDescriptor(identity, settings);
    }

    /** Local gateway data plane descriptor, or null when the data plane is disabled/unallocated. */
    async getLocalGatewayDescriptor(): Promise<GatewayPeerDescriptor | null> {
        const settings = await getGatewaySettings(this.settingsService);
        return this.descriptorForSettings(settings);
    }

    private notifyLocalDescriptor(settings: GatewaySettings): void {
        let json: string | null = null;
        try {
            const descriptor = this.descriptorForSettings(settings);
            json = descriptor ? JSON.stringify(descriptor) : null;
        } catch (error) {
            log.debug("gateway", "Failed to build the local gateway descriptor: " + messageOf(error));
            return;
        }
        if (this.lastLocalDescriptorJson !== undefined && this.lastLocalDescriptorJson === json) {
            return;
        }
        this.lastLocalDescriptorJson = json;
        try {
            this.onLocalGatewayInfoChange?.();
        } catch (error) {
            log.debug("gateway", "Failed to notify peers about the gateway descriptor: " + messageOf(error));
        }
        try {
            // Peers may have stored our announcement before seeing this descriptor;
            // re-broadcast the current snapshot (unchanged or not) so it is accepted now.
            this.getAnnouncements()?.broadcastLocal();
        } catch (error) {
            log.debug("gateway", "Failed to re-broadcast the local route announcement: " + messageOf(error));
        }
        if (this.started) {
            this.requestReconcile("gateway-descriptor");
        }
    }

    private buildImpilaContext(settings: GatewaySettings): GatewayConfigImpila | undefined {
        if (!this.identity || !this.peers) {
            return undefined;
        }
        if (!settings.enabled || settings.dataUdpPort === null || settings.dataWsPort === null) {
            return undefined;
        }
        const identity = this.identity.getOrCreateGatewayIdentity();
        const peerRows = this.peers.list();
        return {
            nodeId: identity.nodeId,
            credential: identity.credential,
            edPrivateKey: identity.edPrivateKey,
            xPrivateKey: identity.xPrivateKey,
            dataUdpPort: settings.dataUdpPort,
            dataWsPort: settings.dataWsPort,
            peers: peerRows.map((row) => ({
                nodeId: row.node_id,
                url: row.url,
                edPublicKey: row.ed_public_key,
                capabilities: parseStoredPeerCapabilities(row.capabilities),
                descriptor: parseStoredGatewayDescriptor(row.gateway_data),
            })),
        };
    }

    /**
     * Apply the complete desired route set. Persists planned gateway ports, writes
     * compose/config, validates before reload, and reconciles network attachments.
     * Throws (leaving the running gateway untouched where possible) on failure.
     */
    private async applyRoutes(
        routes: GatewayRoute[],
        options: { plannedSettings?: GatewaySettings; previousSettings?: GatewaySettings; reason?: string } = {},
    ): Promise<void> {
        const currentSettings = await getGatewaySettings(this.settingsService);
        // Explicit rollback target: saveSettings persists the new settings before
        // applying, so its prior settings must be passed in rather than read back.
        const rollbackSettings = options.previousSettings ?? currentSettings;
        const enabledRoutes = routes.filter((route) => route.enabled);
        const gatewayPresent = this.runtime.hasStack();
        if (!currentSettings.enabled) {
            this.appliedRouteIds = new Set();
            this.gatewayError = null;
            this.ensureWatcher(false);
            this.retractLocalAnnouncements();
            this.notifyLocalDescriptor(currentSettings);
            try {
                const container = await this.runtime.getContainer();
                if (container?.running) {
                    await this.runtime.composeStop();
                }
            } catch (error) {
                this.gatewayError = messageOf(error);
                throw error;
            }
            return;
        }
        if (enabledRoutes.length === 0 && !gatewayPresent) {
            this.appliedRouteIds = new Set();
            this.gatewayError = null;
            this.ensureWatcher(false);
            this.updateLocalAnnouncements(enabledRoutes, new Map());
            this.notifyLocalDescriptor(currentSettings);
            return;
        }
        try {
            // Check an already-running gateway before planning/writing any config,
            // including direct saveRoute/saveSettings callers that skip reconcile.
            await this.checkRunningGatewayCompatibility(currentSettings);
            const planned = options.plannedSettings ?? (await this.planGatewaySettings(currentSettings, routes));
            if (planned.httpPort === null || planned.httpsPort === null) {
                throw new Error("Gateway ports could not be allocated");
            }
            if (enabledRoutes.some((route) => this.routeHasEntry(route)) && !isImpilaGatewayImage(planned.image)) {
                throw new ValidationError(
                    "Shared gateway routes require the Impila gateway image (" +
                        defaultGatewayImage() +
                        "); update the gateway image setting first",
                );
            }
            if (JSON.stringify(planned) !== JSON.stringify(currentSettings)) {
                await saveGatewaySettings(this.settingsService, planned);
            }

            const targetsByRoute = new Map<string, GatewayTarget[]>();
            const desiredNetworks = new Set<string>();
            for (const route of enabledRoutes) {
                if (route.kind === "endpoint") {
                    const targets = endpointTargets(route);
                    if (targets.length === 0) {
                        throw new Error(`Gateway route ${route.id} has no valid upstream address`);
                    }
                    targetsByRoute.set(route.id, targets);
                    continue;
                }
                if (route.role === "entry") {
                    // Entry routes expose a service living on the backend peer;
                    // they have no local containers to discover.
                    targetsByRoute.set(route.id, []);
                    continue;
                }
                const stackDir = path.join(this.stacksDir, route.stack);
                if (!existsSync(stackDir)) {
                    throw new Error(`Stack directory not found for ${route.stack}/${route.service}`);
                }
                const stack = await this.stackService.getStack(route.stack).catch((error) => {
                    throw new Error(`Stack ${route.stack} not found: ${messageOf(error)}`);
                });
                const selection = await this.discover({
                    stackPath: path.resolve(stack.fullPath),
                    service: route.service,
                    targetPort: route.targetPort,
                });
                targetsByRoute.set(route.id, selection.targets);
                for (const network of selection.networks) {
                    desiredNetworks.add(network);
                }
            }

            const configRoutes = enabledRoutes.map((route) => ({
                route,
                upstreams: (targetsByRoute.get(route.id) ?? []).map((target) => target.address),
                entry: this.entryForRoute(route, targetsByRoute.get(route.id)?.length ?? 0),
            }));
            const staticCertFiles: GatewayStaticCertificateFile[] = [];
            for (const route of enabledRoutes) {
                if (route.role === "backend" || route.ingressMode !== "hostname" || route.tlsMode !== "static") {
                    continue;
                }
                if (!this.certStore) {
                    throw new Error(`Static TLS certificate store is not available for gateway route ${route.id}`);
                }
                const certificate = await this.certStore.loadStaticCertificate(route.id);
                if (!certificate) {
                    throw new Error(`Static TLS certificate is missing for gateway route ${route.id}`);
                }
                staticCertFiles.push({
                    routeId: route.id,
                    certificatePem: certificate.certificatePem,
                    privateKeyPem: certificate.privateKeyPem,
                });
            }
            const impila = this.buildImpilaContext(planned);
            const usesCertStore =
                isImpilaGatewayImage(planned.image) &&
                (enabledRoutes.some(
                    (route) =>
                        route.role !== "backend" &&
                        route.ingressMode === "hostname" &&
                        (route.tlsMode === "acme" || route.tlsMode === "static"),
                ) ||
                    (impila !== undefined && enabledRoutes.some((route) => this.routeHasEntry(route))));
            const storage =
                usesCertStore && this.identity
                    ? {
                          apiUrl: `http://host.docker.internal:${this.apiPort}${GATEWAY_CERTSTORE_PATH}`,
                          token: this.identity.getOrCreateGatewayInternalToken(),
                      }
                    : undefined;
            const config = renderGatewayConfig({
                httpPort: planned.httpPort,
                httpsPort: planned.httpsPort,
                routes: configRoutes,
                trackInFlight: isImpilaGatewayImage(planned.image) && enabledRoutes.some((route) => this.routeHasEntry(route)),
                hstsEnabled: planned.hstsEnabled,
                trustedProxies: planned.trustedProxies,
                acme: {
                    directory: planned.acmeDirectory,
                    trustedRootFile: planned.acmeDirectory && planned.acmeTrustedRootPem ? GATEWAY_ACME_ROOT_PATH : null,
                    disableTlsAlpn: planned.acmeDisableTlsAlpn,
                },
                ...(impila ? { impila } : {}),
                ...(storage ? { storage } : {}),
            });
            const configJson = JSON.stringify(config, null, 2) + "\n";
            const previousConfig = this.runtime.readConfig();
            const previousCompose = this.runtime.readCompose();
            const previousStaticCertificates = this.runtime.readStaticCertificates?.() ?? null;
            const rootChanged = this.runtime.writeAcmeRoot(
                planned.acmeDirectory && planned.acmeTrustedRootPem ? planned.acmeTrustedRootPem : null,
            );
            let staticFilesChanged = false;
            if (staticCertFiles.length > 0) {
                if (!this.runtime.writeStaticCertificates) {
                    throw new Error("Gateway runtime does not support static TLS certificates");
                }
                staticFilesChanged = this.runtime.writeStaticCertificates(staticCertFiles);
            }
            const configChanged = this.runtime.writeConfig(configJson);
            const container = await this.runtime.getContainer();
            const rejectConfig = (validation: GatewayConfigValidation): never => {
                if (previousConfig !== null) {
                    this.runtime.writeConfig(previousConfig);
                }
                const detail = tail(validation.output, 400);
                const kind = validation.kind ?? "invalid-config";
                if (kind === "image-unavailable") {
                    throw new Error(
                        "Could not pull the gateway image " +
                            planned.image +
                            ": " +
                            (detail || "image unavailable") +
                            ". Check that the image tag exists or set a different gateway image in Gateway settings.",
                    );
                }
                if (kind === "runtime-error") {
                    throw new Error(
                        "Could not validate the gateway configuration with image " +
                            planned.image +
                            ": " +
                            (detail || "validation command failed") +
                            ".",
                    );
                }
                if (/schema_version/i.test(validation.output)) {
                    throw new Error(
                        "Gateway module config schema mismatch: " +
                            detail +
                            ". Set the gateway image to " +
                            defaultGatewayImage() +
                            " in Gateway settings to match this Impila release, or upgrade Impila. See docs/GATEWAY.md.",
                    );
                }
                throw new Error("Caddy rejected the generated gateway configuration: " + detail);
            };
            // Validate with the running container only when it already uses the
            // target image; otherwise validate the target image with a one-off
            // container so an image-tag upgrade is not blocked by an older module.
            if (container?.running === true && container.image === planned.image) {
                if (configChanged || rootChanged || staticFilesChanged) {
                    const validation = await this.runtime.validateConfig(true, planned.image);
                    if (!validation.ok) {
                        rejectConfig(validation);
                    }
                }
            } else {
                const validation = await this.runtime.validateConfig(false, planned.image);
                if (!validation.ok) {
                    rejectConfig(validation);
                }
            }
            const composeChanged = this.runtime.writeCompose(planned, this.version, {
                extraHosts: isImpilaGatewayImage(planned.image) ? ["host.docker.internal:host-gateway"] : [],
            });
            const activeStaticRouteIds = enabledRoutes
                .filter((route) => route.ingressMode === "hostname" && route.tlsMode === "static")
                .map((route) => route.id);
            if (container?.running) {
                if (composeChanged) {
                    await this.runtime.composeUp();
                    this.needsReload = false;
                } else if (configChanged || rootChanged || staticFilesChanged || this.needsReload) {
                    try {
                        await this.runtime.reload();
                        this.needsReload = false;
                    } catch (error) {
                        this.needsReload = true;
                        throw error;
                    }
                }
            } else {
                await this.runtime.composeUp();
                this.needsReload = false;
            }
            this.runtime.pruneStaticCertificates?.(activeStaticRouteIds);

            const running = await this.runtime.getContainer();
            if (!running?.running) {
                throw new Error("The managed gateway container is not running after compose up");
            }
            const compatibility = await this.queryCompatibleDataPlaneStatus(planned);
            if (compatibility.compatibilityError) {
                await this.rollbackGatewayCompatibilityFailure(
                    rollbackSettings,
                    previousConfig,
                    previousCompose,
                    previousStaticCertificates,
                    container,
                    planned,
                    composeChanged,
                );
                throw new Error(compatibility.compatibilityError);
            }
            const currentNetworks = await this.runtime.getContainerNetworks(running.id);
            const currentSet = new Set(currentNetworks);
            for (const network of currentNetworks) {
                if (network === GATEWAY_DEFAULT_NETWORK || network.startsWith(`${GATEWAY_STACK_NAME}_`)) {
                    continue;
                }
                if (!desiredNetworks.has(network)) {
                    const res = await this.runtime.disconnectNetwork(running.id, network);
                    if (res.error || res.code !== 0) {
                        log.debug(
                            "gateway",
                            `Could not detach gateway from ${network}: ${(res.stderr || res.error?.message || "").trim()}`,
                        );
                    }
                }
            }
            for (const network of desiredNetworks) {
                if (!currentSet.has(network)) {
                    await this.runtime.connectNetwork(running.id, network);
                }
            }

            this.appliedRouteIds = new Set(enabledRoutes.map((route) => route.id));
            this.gatewayError = null;
            this.probeCache.clear();
            this.ensureWatcher(enabledRoutes.length > 0);
            this.updateLocalAnnouncements(enabledRoutes, targetsByRoute);
            this.notifyLocalDescriptor(planned);
        } catch (error) {
            this.gatewayError = messageOf(error);
            throw error;
        }
    }

    private async saveRouteInternal(input: unknown, options: { allowCreateId?: boolean } = {}): Promise<GatewayRoute> {
        const record = requireRecord(input, "Gateway route");
        const settings = await getGatewaySettings(this.settingsService);
        if (!settings.enabled) {
            throw new ValidationError("The Impila gateway is disabled");
        }
        const allRoutes = this.pruneStaleRoutes(this.loadRoutes());
        const rawJoin = record.joinRouteId;
        const joinRouteId = optionalString(rawJoin);
        if (rawJoin !== undefined && rawJoin !== null && joinRouteId === undefined) {
            throw new ValidationError("joinRouteId must be a non-empty string");
        }
        let id = optionalString(record.id);
        if (joinRouteId !== undefined) {
            if (id !== undefined && id !== joinRouteId) {
                throw new ValidationError("joinRouteId and id must match when both are provided");
            }
            if (allRoutes.some((route) => route.id === joinRouteId)) {
                throw new ValidationError("A gateway route with this id already exists");
            }
            id = joinRouteId;
        }
        const existing = id ? (allRoutes.find((route) => route.id === id) ?? null) : null;
        if (joinRouteId === undefined && id && !existing && options.allowCreateId !== true) {
            throw new ValidationError("Gateway route not found");
        }
        if (existing?.role === "entry") {
            // Entry routes mirror the backend publication; only the local
            // enabled switch is editable here.
            for (const key of Object.keys(record)) {
                if (key !== "id" && key !== "enabled" && key !== "role") {
                    throw new ValidationError("Entry routes mirror their backend publication; edit the publication on the backend node");
                }
            }
            if (record.role !== undefined && record.role !== "entry") {
                throw new ValidationError("The role of a gateway route cannot be changed");
            }
            const enabled = record.enabled === undefined ? existing.enabled : requireBoolean(record.enabled, "enabled");
            const updatedAt = new Date(this.now()).toISOString();
            const route: GatewayRoute = { ...existing, enabled, updatedAt };
            const candidateRoutes = allRoutes.map((candidate) => (candidate.id === existing.id ? route : candidate));
            const persist = () => this.repo.update(route.id, { enabled: route.enabled, updatedAt });
            persist();
            try {
                await this.applyRoutes(candidateRoutes, { reason: "save-route" });
            } catch (error) {
                this.repo.update(existing.id, { enabled: existing.enabled, updatedAt: existing.updatedAt });
                throw error;
            }
            return route;
        }
        let kind: GatewayRouteKind;
        if (existing) {
            kind = existing.kind;
            if (record.kind !== undefined && record.kind !== existing.kind) {
                throw new ValidationError("The kind of a gateway route cannot be changed");
            }
        } else if (record.kind !== undefined) {
            if (record.kind !== "stack" && record.kind !== "endpoint") {
                throw new ValidationError("kind must be stack or endpoint");
            }
            kind = record.kind;
        } else {
            kind =
                typeof record.stack === "string" && record.stack.trim().length > 0
                    ? "stack"
                    : record.name !== undefined || record.upstreams !== undefined
                      ? "endpoint"
                      : "stack";
        }
        let requestedRole: GatewayRouteRole | undefined;
        if (record.role !== undefined) {
            if (!isGatewayRouteRole(record.role)) {
                throw new ValidationError("role must be local, entry or backend");
            }
            requestedRole = record.role;
        }
        if (existing && requestedRole !== undefined && requestedRole !== existing.role) {
            throw new ValidationError("The role of a gateway route cannot be changed");
        }
        let role: GatewayRouteRole;
        let joinAnnouncement: GatewayRouteAnnouncement | null = null;
        if (joinRouteId !== undefined) {
            if (kind === "endpoint") {
                throw new ValidationError("Endpoint routes cannot join an announced route");
            }
            kind = "stack";
            if (requestedRole !== undefined && requestedRole !== "local" && requestedRole !== "entry") {
                throw new ValidationError("Joined routes can only use role local or entry");
            }
            role = requestedRole === "entry" ? "entry" : "local";
            const announcements = this.getAnnouncements();
            if (!announcements) {
                throw new ValidationError(`No online peer announces gateway route ${joinRouteId}`);
            }
            joinAnnouncement = announcements.resolveJoinAnnouncement(joinRouteId, role === "entry" ? "backend" : "local");
            if (joinAnnouncement.ingressMode !== "hostname") {
                throw new ValidationError("Only hostname gateway routes can join an announced route");
            }
            if (role === "entry") {
                if (joinAnnouncement.tlsMode === "static" || joinAnnouncement.tlsCertRef !== null) {
                    throw new ValidationError("Static TLS certificates are not supported for remote publications yet");
                }
                if (record.stack !== undefined && record.stack !== joinAnnouncement.stack) {
                    throw new ValidationError("Joined entry routes adopt the stack of the announced route");
                }
                if (record.service !== undefined && record.service !== joinAnnouncement.service) {
                    throw new ValidationError("Joined entry routes adopt the service of the announced route");
                }
                if (record.targetPort !== undefined && record.targetPort !== joinAnnouncement.targetPort) {
                    throw new ValidationError("Joined entry routes adopt the targetPort of the announced route");
                }
            } else if (joinAnnouncement.tlsCertRef !== null) {
                throw new ValidationError("TLS certificate references are not supported yet");
            }
            const mismatch = joinInputMismatch(record, joinAnnouncement);
            if (mismatch) {
                throw new ValidationError(`Joined routes adopt ${mismatch} from the announced route; omit it or send the same value`);
            }
        } else {
            // Role is immutable: an update keeps the stored role unless this is
            // a new route. Losing it here would briefly expose a backend route.
            role = existing ? existing.role : (requestedRole ?? "local");
            if (role === "entry") {
                throw new ValidationError("Entry routes are created by joining an announced backend route");
            }
            if (kind === "endpoint" && role !== "local") {
                throw new ValidationError("Endpoint routes always use role local");
            }
        }
        const stack =
            kind === "endpoint"
                ? ""
                : role === "entry" && joinAnnouncement
                  ? joinAnnouncement.stack
                  : record.stack === undefined && existing
                    ? existing.stack
                    : requireNonEmptyString(record.stack, "stack");
        const rawService =
            kind === "endpoint"
                ? record.name !== undefined
                    ? record.name
                    : record.service !== undefined
                      ? record.service
                      : existing?.service
                : role === "entry" && joinAnnouncement
                  ? joinAnnouncement.service
                  : record.service === undefined && existing
                    ? existing.service
                    : record.service;
        const service = requireNonEmptyString(rawService, kind === "endpoint" ? "name" : "service");
        if (service.length > 128) {
            throw new ValidationError((kind === "endpoint" ? "name" : "service") + " must be at most 128 characters");
        }
        if (kind === "endpoint" && record.stack !== undefined && record.stack !== null && record.stack !== "") {
            throw new ValidationError("Endpoint routes do not belong to a stack");
        }
        if (existing && (existing.stack !== stack || existing.service !== service || existing.kind !== kind)) {
            throw new ValidationError(
                kind === "endpoint"
                    ? "The name of an endpoint route cannot be changed"
                    : "The stack and service of a gateway route cannot be changed",
            );
        }
        if (!existing && this.repo.findByStackService(stack, service)) {
            throw new ValidationError(
                kind === "endpoint"
                    ? `A gateway endpoint route named "${service}" already exists`
                    : "A balancing route already exists for this service",
            );
        }
        if (kind === "endpoint") {
            if (record.targetPort !== undefined) {
                throw new ValidationError("targetPort is not used for endpoint routes; include the port in each upstream address");
            }
        } else {
            if (record.upstreams !== undefined) {
                throw new ValidationError("upstreams are only supported on endpoint routes");
            }
            if (stack === GATEWAY_STACK_NAME) {
                throw new ValidationError("The managed gateway stack cannot be balanced");
            }
            if (role === "entry") {
                if (existsSync(path.join(this.stacksDir, stack))) {
                    throw new ValidationError(`Stack "${stack}" exists on this node; manage its local publication instead`);
                }
            } else {
                if (!existsSync(path.join(this.stacksDir, stack))) {
                    throw new ValidationError("Stack not found");
                }
                const stackResult = await this.stackService.getStack(stack).catch((error) => {
                    throw new ValidationError(messageOf(error) || "Stack not found");
                });
                if (stackResult.managedKind) {
                    throw new ValidationError("Managed stacks cannot be balanced");
                }
                if (!composeServiceExists(stackResult.composeYAML, service)) {
                    throw new ValidationError(`Service "${service}" not found in stack "${stack}"`);
                }
            }
        }

        let upstreams: string[] = [];
        let targetPort: number;
        if (kind === "endpoint") {
            const rawUpstreams = record.upstreams === undefined && existing ? existing.upstreams : record.upstreams;
            if (!Array.isArray(rawUpstreams)) {
                throw new ValidationError("upstreams must be an array of host:port addresses");
            }
            if (rawUpstreams.length > GATEWAY_MAX_UPSTREAMS) {
                throw new ValidationError(`At most ${GATEWAY_MAX_UPSTREAMS} upstreams are allowed per route`);
            }
            const normalized = normalizeGatewayUpstreams(rawUpstreams);
            if (normalized.invalid.length > 0) {
                throw new ValidationError(`Invalid upstream address: ${normalized.invalid[0]}`);
            }
            if (normalized.upstreams.length === 0) {
                throw new ValidationError("At least one upstream address is required");
            }
            upstreams = normalized.upstreams;
            targetPort = 0;
        } else {
            targetPort =
                role === "entry" && joinAnnouncement
                    ? joinAnnouncement.targetPort
                    : record.targetPort === undefined && existing
                      ? existing.targetPort
                      : requireInteger(record.targetPort, "targetPort", 1, 65535);
        }
        const ingressRaw = joinAnnouncement
            ? joinAnnouncement.ingressMode
            : record.ingressMode === undefined && existing
              ? existing.ingressMode
              : record.ingressMode;
        if (ingressRaw !== "hostname" && ingressRaw !== "port") {
            throw new ValidationError("ingressMode must be hostname or port");
        }
        const ingressMode: GatewayIngressMode = ingressRaw;
        const enabled = record.enabled === undefined ? (existing?.enabled ?? true) : requireBoolean(record.enabled, "enabled");
        const defaultTls: GatewayTlsMode = defaultGatewayTlsMode(ingressMode);
        const tlsRaw = joinAnnouncement
            ? joinAnnouncement.tlsMode
            : record.tlsMode === undefined
              ? (existing?.tlsMode ?? defaultTls)
              : record.tlsMode;
        if (!isGatewayTlsMode(tlsRaw)) {
            throw new ValidationError("Invalid TLS mode");
        }
        if (ingressMode === "port" && tlsRaw !== "none" && tlsRaw !== "external") {
            throw new ValidationError("Port ingress supports only none or external TLS modes");
        }
        if (role === "backend") {
            if (ingressMode !== "hostname") {
                throw new ValidationError("Backend routes require hostname ingress");
            }
            if (tlsRaw === "static") {
                throw new ValidationError("Static TLS certificates are not supported for backend routes yet");
            }
        }
        const rawTlsCertRef = record.tlsCertRef;
        if (rawTlsCertRef !== undefined && rawTlsCertRef !== null && rawTlsCertRef !== "" && tlsRaw !== "static") {
            throw new ValidationError("TLS certificate references are only derived for static TLS routes");
        }
        if (record.staticCertificate !== undefined && record.staticCertificate !== null) {
            if (tlsRaw !== "static") {
                throw new ValidationError("staticCertificate requires tlsMode static");
            }
            if (!isRecord(record.staticCertificate)) {
                throw new ValidationError("staticCertificate must be an object with certificatePem and privateKeyPem");
            }
        }
        const algorithmRaw = joinAnnouncement
            ? joinAnnouncement.algorithm
            : record.algorithm === undefined
              ? (existing?.algorithm ?? GATEWAY_DEFAULT_ALGORITHM)
              : record.algorithm;
        if (!isGatewayAlgorithm(algorithmRaw)) {
            throw new ValidationError("Invalid load balancing algorithm");
        }
        const healthPathRaw = joinAnnouncement
            ? joinAnnouncement.healthPath
            : record.healthPath === undefined
              ? (existing?.healthPath ?? GATEWAY_DEFAULT_HEALTH_PATH)
              : record.healthPath;
        const healthPath = normalizeGatewayHealthPath(healthPathRaw);
        if (!healthPath) {
            throw new ValidationError("healthPath must be an absolute path without whitespace");
        }
        const healthIntervalMs = joinAnnouncement
            ? joinAnnouncement.healthIntervalMs
            : record.healthIntervalMs === undefined
              ? (existing?.healthIntervalMs ?? GATEWAY_DEFAULT_HEALTH_INTERVAL_MS)
              : requireInteger(record.healthIntervalMs, "healthIntervalMs", GATEWAY_MIN_HEALTH_INTERVAL_MS, GATEWAY_MAX_HEALTH_INTERVAL_MS);
        const healthTimeoutMs = joinAnnouncement
            ? joinAnnouncement.healthTimeoutMs
            : record.healthTimeoutMs === undefined
              ? (existing?.healthTimeoutMs ?? GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS)
              : requireInteger(record.healthTimeoutMs, "healthTimeoutMs", GATEWAY_MIN_HEALTH_TIMEOUT_MS, GATEWAY_MAX_HEALTH_TIMEOUT_MS);
        if (healthTimeoutMs > healthIntervalMs) {
            throw new ValidationError("healthTimeoutMs must not exceed healthIntervalMs");
        }
        const healthChecks = joinAnnouncement
            ? joinAnnouncement.healthChecks
            : record.healthChecks === undefined
              ? (existing?.healthChecks ?? true)
              : requireBoolean(record.healthChecks, "healthChecks");

        const snapshot = await this.inventory({ fresh: true });
        const plannedSettings = await this.planGatewaySettings(settings, allRoutes, snapshot);

        let hostnames: string[] = [];
        if (ingressMode === "hostname") {
            const rawHostnames = joinAnnouncement
                ? joinAnnouncement.hostnames
                : record.hostnames === undefined && existing
                  ? existing.hostnames
                  : record.hostnames;
            const normalized = normalizeGatewayHostnames(rawHostnames);
            if (normalized.invalid.length > 0) {
                throw new ValidationError(`Invalid hostname: ${normalized.invalid[0]}`);
            }
            if (normalized.hostnames.length === 0) {
                throw new ValidationError("At least one hostname is required");
            }
            if (normalized.hostnames.length > GATEWAY_MAX_HOSTNAMES) {
                throw new ValidationError(`At most ${GATEWAY_MAX_HOSTNAMES} hostnames are allowed per route`);
            }
            const otherHostnames: Array<{ host: string; label: string }> = [];
            for (const other of allRoutes) {
                if (existing && other.id === existing.id) {
                    continue;
                }
                for (const host of other.hostnames) {
                    otherHostnames.push({ host: normalizeIngressHost(host), label: routeLabel(other) });
                }
            }
            const ingressOwners: Array<{ host: string; owner: string }> = [];
            for (const entry of snapshot.ingress) {
                // Gateway route hostnames are already checked against every route above;
                // only compose-declared proxy labels participate in this check.
                if (entry.source !== "traefik" && entry.source !== "caddy") {
                    continue;
                }
                const host = normalizeIngressHost(entry.host);
                if (host) {
                    ingressOwners.push({ host, owner: `${entry.stackName}/${entry.service} (${entry.source})` });
                }
            }
            for (const host of normalized.hostnames) {
                const owner =
                    otherHostnames.find((item) => ingressHostsOverlap(host, item.host))?.label ??
                    ingressOwners.find((item) => ingressHostsOverlap(host, item.host))?.owner;
                if (owner) {
                    throw new ValidationError(`Hostname "${host}" is already used by ${owner}`);
                }
            }
            hostnames = normalized.hostnames;
            const httpChallengeAvailable = plannedSettings.httpPort === 80;
            const tlsAlpnAvailable = plannedSettings.httpsPort === 443 && !plannedSettings.acmeDisableTlsAlpn;
            if (tlsRaw === "acme" && role !== "backend" && !httpChallengeAvailable && !tlsAlpnAvailable) {
                throw new ValidationError(
                    "Managed ACME requires the gateway to listen on port 80 (HTTP-01) or port 443 with TLS-ALPN enabled",
                );
            }
        }

        let listenPort: number | null = null;
        if (ingressMode === "port") {
            const usedPorts = new Set<number>();
            for (const other of allRoutes) {
                if (existing && other.id === existing.id) {
                    continue;
                }
                if (other.listenPort !== null) {
                    usedPorts.add(other.listenPort);
                }
            }
            const rawListen = record.listenPort;
            if (rawListen !== undefined && rawListen !== null) {
                if (!isGatewayPort(rawListen)) {
                    throw new ValidationError("listenPort must be an integer between 1 and 65535");
                }
                if (!plannedSettings.portPool.includes(rawListen)) {
                    throw new ValidationError(`Port ${rawListen} is not part of the managed gateway port pool`);
                }
                if (usedPorts.has(rawListen)) {
                    throw new ValidationError(`Port ${rawListen} is already used by another gateway route`);
                }
                listenPort = rawListen;
            } else if (
                existing &&
                existing.ingressMode === "port" &&
                existing.listenPort !== null &&
                !usedPorts.has(existing.listenPort) &&
                plannedSettings.portPool.includes(existing.listenPort)
            ) {
                listenPort = existing.listenPort;
            } else {
                const free = plannedSettings.portPool.find((port) => !usedPorts.has(port) && hostPortOwner(snapshot, port) === null);
                if (free === undefined) {
                    throw new ValidationError(
                        "No free dedicated gateway port is available; remove another port route or free a conflicting host port first",
                    );
                }
                listenPort = free;
            }
            const owner = hostPortOwner(snapshot, listenPort);
            if (owner) {
                throw new ValidationError(`Port ${listenPort} is already used by ${owner}`);
            }
        }

        const routeId = joinAnnouncement
            ? (joinRouteId as string)
            : (existing?.id ?? (options.allowCreateId && id && isSafeGatewayStaticRouteId(id) ? id : randomUUID()));
        if (options.allowCreateId && id && !existing && !isSafeGatewayStaticRouteId(id)) {
            throw new ValidationError("Route id must be a safe identifier of at most 80 characters");
        }
        if (
            rawTlsCertRef !== undefined &&
            rawTlsCertRef !== null &&
            rawTlsCertRef !== "" &&
            (typeof rawTlsCertRef !== "string" || rawTlsCertRef !== routeId)
        ) {
            throw new ValidationError("tlsCertRef must match the route id for static TLS");
        }
        let staticTlsCertRef: string | null = null;
        let staticUpload: { certificatePem: string; privateKeyPem: string } | null = null;
        if (tlsRaw === "static") {
            if (!isSafeGatewayStaticRouteId(routeId)) {
                throw new ValidationError("Static TLS routes require a file-safe route id");
            }
            if (!this.certStore) {
                throw new ValidationError("The certificate store is not available");
            }
            if (record.staticCertificate !== undefined && record.staticCertificate !== null) {
                const certificateInput = record.staticCertificate as Record<string, unknown>;
                const validated = validateStaticCertificate(
                    { certificatePem: certificateInput.certificatePem, privateKeyPem: certificateInput.privateKeyPem },
                    hostnames,
                    this.now(),
                );
                staticUpload = { certificatePem: validated.certificatePem, privateKeyPem: validated.privateKeyPem };
            } else {
                const stored = await this.certStore.loadStaticCertificate(routeId);
                if (!stored) {
                    throw new ValidationError("staticCertificate is required for a static TLS route");
                }
                validateStaticCertificate(stored, hostnames, this.now());
            }
            staticTlsCertRef = routeId;
        }
        const previousStaticCertificate =
            staticTlsCertRef !== null && existing?.tlsMode === "static" && this.certStore
                ? await this.certStore.loadStaticCertificate(routeId)
                : null;
        let storedStaticUpload = false;
        if (staticUpload && this.certStore) {
            await this.certStore.saveStaticCertificate(routeId, staticUpload.certificatePem, staticUpload.privateKeyPem);
            storedStaticUpload = true;
        }

        const nowIso = new Date(this.now()).toISOString();
        const route: GatewayRoute = {
            id: routeId,
            enabled,
            kind,
            role,
            stack,
            service,
            targetPort,
            upstreams,
            healthChecks,
            ingressMode,
            hostnames,
            listenPort,
            healthPath,
            healthIntervalMs,
            healthTimeoutMs,
            algorithm: algorithmRaw,
            tlsMode: tlsRaw,
            tlsCertRef: staticTlsCertRef,
            createdAt: existing?.createdAt ?? nowIso,
            updatedAt: nowIso,
        };
        const candidateRoutes = existing
            ? allRoutes.map((candidate) => (candidate.id === existing.id ? route : candidate))
            : [...allRoutes, route];
        const persistRoute = () => {
            if (existing) {
                this.repo.update(route.id, {
                    enabled: route.enabled,
                    targetPort: route.targetPort,
                    upstreams: JSON.stringify(route.upstreams),
                    healthChecks: route.healthChecks,
                    ingressMode: route.ingressMode,
                    hostnames: JSON.stringify(route.hostnames),
                    listenPort: route.listenPort,
                    healthPath: route.healthPath,
                    healthIntervalMs: route.healthIntervalMs,
                    healthTimeoutMs: route.healthTimeoutMs,
                    algorithm: route.algorithm,
                    tlsMode: route.tlsMode,
                    tlsCertRef: route.tlsCertRef,
                    updatedAt: route.updatedAt,
                });
            } else {
                this.repo.insert({
                    id: route.id,
                    enabled: route.enabled,
                    kind: route.kind,
                    role: route.role,
                    stack: route.stack,
                    service: route.service,
                    targetPort: route.targetPort,
                    upstreams: JSON.stringify(route.upstreams),
                    healthChecks: route.healthChecks,
                    ingressMode: route.ingressMode,
                    hostnames: JSON.stringify(route.hostnames),
                    listenPort: route.listenPort,
                    healthPath: route.healthPath,
                    healthIntervalMs: route.healthIntervalMs,
                    healthTimeoutMs: route.healthTimeoutMs,
                    algorithm: route.algorithm,
                    tlsMode: route.tlsMode,
                    tlsCertRef: route.tlsCertRef,
                    createdAt: route.createdAt,
                    updatedAt: route.updatedAt,
                });
            }
        };
        const restoreRoute = () => {
            if (existing) {
                this.repo.update(existing.id, {
                    enabled: existing.enabled,
                    targetPort: existing.targetPort,
                    upstreams: JSON.stringify(existing.upstreams),
                    healthChecks: existing.healthChecks,
                    ingressMode: existing.ingressMode,
                    hostnames: JSON.stringify(existing.hostnames),
                    listenPort: existing.listenPort,
                    healthPath: existing.healthPath,
                    healthIntervalMs: existing.healthIntervalMs,
                    healthTimeoutMs: existing.healthTimeoutMs,
                    algorithm: existing.algorithm,
                    tlsMode: existing.tlsMode,
                    tlsCertRef: existing.tlsCertRef,
                    updatedAt: existing.updatedAt,
                });
            } else {
                this.repo.delete(route.id);
            }
        };
        // Persist before applying: the certificate-store ACL and route lookups
        // read routes from the database while Caddy starts managing new hosts.
        persistRoute();
        try {
            await this.applyRoutes(candidateRoutes, { plannedSettings, reason: "save-route" });
        } catch (error) {
            try {
                restoreRoute();
            } catch (rollbackError) {
                log.error("gateway", "Failed to roll back gateway route after apply failure: " + messageOf(rollbackError));
            }
            if (storedStaticUpload && this.certStore) {
                try {
                    if (previousStaticCertificate) {
                        await this.certStore.saveStaticCertificate(
                            routeId,
                            previousStaticCertificate.certificatePem,
                            previousStaticCertificate.privateKeyPem,
                        );
                    } else {
                        await this.certStore.deleteStaticCertificates(routeId);
                    }
                } catch (rollbackError) {
                    log.error("gateway", "Failed to roll back static TLS certificate: " + messageOf(rollbackError));
                }
            }
            throw error;
        }
        if (existing && existing.tlsMode === "static" && tlsRaw !== "static" && this.certStore) {
            try {
                await this.certStore.deleteStaticCertificates(routeId);
            } catch (cleanupError) {
                log.error("gateway", "Failed to remove obsolete static TLS certificate: " + messageOf(cleanupError));
            }
        }

        return route;
    }

    async saveRoute(input: unknown): Promise<GatewayRoute> {
        return this.enqueue(() => this.saveRouteInternal(input));
    }

    private async deleteRouteInternal(rawId: unknown, rawStack?: unknown, rawKind?: unknown): Promise<GatewayRoute> {
        if (typeof rawId !== "string" || rawId.trim().length === 0) {
            throw new ValidationError("Route id must be a non-empty string");
        }
        const id = rawId.trim();
        const routes = this.pruneStaleRoutes(this.loadRoutes());
        const existing = routes.find((route) => route.id === id);
        if (!existing) {
            throw new ValidationError("Gateway route not found");
        }
        if (typeof rawStack === "string" && (existing.kind !== "stack" || existing.stack !== rawStack)) {
            throw new ValidationError("Gateway route not found");
        }
        if (rawKind === "endpoint" && existing.kind !== "endpoint") {
            throw new ValidationError("Gateway route not found");
        }
        if (rawKind === "stack" && existing.kind !== "stack") {
            throw new ValidationError("Gateway route not found");
        }
        const settings = await getGatewaySettings(this.settingsService);
        if (settings.enabled) {
            await this.applyRoutes(
                routes.filter((route) => route.id !== id),
                { reason: "delete-route" },
            );
        } else {
            this.appliedRouteIds.delete(id);
        }
        this.repo.delete(id);
        this.probeCache.clear();
        this.runtime.pruneStaticCertificates?.(
            settings.enabled
                ? this.loadRoutes()
                      .filter((route) => route.enabled && route.ingressMode === "hostname" && route.tlsMode === "static")
                      .map((route) => route.id)
                : [],
        );
        if (existing.tlsMode === "static" && this.certStore) {
            try {
                await this.certStore.deleteStaticCertificates(existing.id);
            } catch (cleanupError) {
                log.error("gateway", "Failed to remove static TLS certificate for deleted route: " + messageOf(cleanupError));
            }
        }
        return existing;
    }

    async deleteRoute(id: unknown, stack?: unknown, kind?: unknown): Promise<GatewayRoute> {
        return this.enqueue(() => this.deleteRouteInternal(id, stack, kind));
    }

    /** Enabled stack routes owned by one stack (the routes a gateway-aware move must handle). */
    getEnabledStackRoutes(stackName: string): GatewayRoute[] {
        if (typeof stackName !== "string" || stackName.trim().length === 0) {
            return [];
        }
        return this.loadRoutes()
            .filter((route) => route.kind === "stack" && route.stack === stackName && route.enabled)
            .map((route) => ({ ...route, hostnames: [...route.hostnames], upstreams: [...route.upstreams] }));
    }

    /**
     * Live placement facts for every service of a stack about to be moved.
     * Replicas come from live target discovery; alternative healthy targets come
     * from eligible peer announcements for the service route. Missing routes or
     * discovery failures fail closed (zero alternatives / thrown error).
     */
    async collectMovePlacementFacts(
        stackName: string,
        services: readonly string[],
        routes: readonly GatewayRoute[],
    ): Promise<Record<string, GatewayPlacementHealth>> {
        const facts: Record<string, GatewayPlacementHealth> = {};
        let stack: Awaited<ReturnType<StackService["getStack"]>>;
        try {
            stack = await this.stackService.getStack(stackName);
        } catch (error) {
            throw new Error(`Live facts unavailable for stack ${stackName}: ${messageOf(error) || "Stack not found"}`, {
                cause: error,
            });
        }
        const stackPath = path.resolve(stack.fullPath);
        const announcements = this.getAnnouncements();
        for (const service of Array.from(new Set(services))) {
            const route = routes.find((candidate) => candidate.kind === "stack" && candidate.service === service) ?? null;
            let selection: RouteTargetSelection;
            try {
                selection = await this.discover({
                    stackPath,
                    service,
                    targetPort: route?.targetPort ?? 1,
                });
            } catch (error) {
                throw new Error(`Live facts unavailable for ${stackName}/${service}: ${messageOf(error)}`, {
                    cause: error,
                });
            }
            const alternatives = route && announcements ? announcements.alternativeHealthyTargets(route).healthyTargets : 0;
            facts[service] = {
                replicas: selection.targets.length,
                alternativeHealthyTargets: alternatives,
            };
        }
        return facts;
    }

    /**
     * Retract every enabled stack route of a stack before a move: persist them
     * disabled and apply config/announcements once. Returns snapshots for restore.
     */
    async suspendStackRoutesForMove(stackName: string): Promise<GatewaySuspendedRoute[]> {
        return this.enqueue(async () => {
            const routes = this.loadRoutes();
            const targets = routes.filter((route) => route.kind === "stack" && route.stack === stackName && route.enabled);
            if (targets.length === 0) {
                return [];
            }
            const suspended: GatewaySuspendedRoute[] = [];
            for (const route of targets) {
                let staticCertificate: GatewayStaticCertificateInput | undefined;
                if (route.tlsMode === "static" && this.certStore) {
                    try {
                        const stored = await this.certStore.loadStaticCertificate(route.id);
                        if (stored) {
                            staticCertificate = {
                                certificatePem: stored.certificatePem,
                                privateKeyPem: stored.privateKeyPem,
                            };
                        }
                    } catch (error) {
                        log.debug("gateway", `Failed to read static certificate for route ${route.id}: ${messageOf(error)}`);
                    }
                }
                suspended.push({
                    route: { ...route, hostnames: [...route.hostnames], upstreams: [...route.upstreams] },
                    ...(staticCertificate ? { staticCertificate } : {}),
                });
            }
            const nowIso = new Date(this.now()).toISOString();
            for (const route of targets) {
                this.repo.update(route.id, { enabled: false, updatedAt: nowIso });
            }
            try {
                await this.applyRoutes(this.loadRoutes(), { reason: "move-suspend" });
            } catch (error) {
                for (const route of targets) {
                    this.repo.update(route.id, { enabled: true, updatedAt: route.updatedAt });
                }
                try {
                    await this.applyRoutes(this.loadRoutes(), { reason: "move-suspend-rollback" });
                } catch (rollbackError) {
                    log.error("gateway", `Failed to roll back suspended routes for stack ${stackName}: ${messageOf(rollbackError)}`);
                }
                throw error;
            }
            log.info("gateway", `Retracted gateway route(s) ${targets.map((route) => route.id).join(", ")} for stack ${stackName} move`);
            return suspended;
        });
    }

    /** Re-enable previously suspended routes and re-apply config/announcements. */
    async restoreSuspendedRoutes(routes: readonly GatewaySuspendedRoute[]): Promise<void> {
        if (routes.length === 0) {
            return;
        }
        return this.enqueue(async () => {
            const current = this.loadRoutes();
            const nowIso = new Date(this.now()).toISOString();
            let changed = false;
            for (const entry of routes) {
                const existing = current.find((route) => route.id === entry.route.id);
                if (!existing || existing.enabled || !entry.route.enabled) {
                    continue;
                }
                this.repo.update(existing.id, { enabled: true, updatedAt: nowIso });
                changed = true;
            }
            if (!changed) {
                return;
            }
            try {
                await this.applyRoutes(this.loadRoutes(), { reason: "move-restore" });
            } catch (error) {
                for (const entry of routes) {
                    const existing = this.loadRoutes().find((route) => route.id === entry.route.id);
                    if (existing?.enabled) {
                        this.repo.update(existing.id, { enabled: false, updatedAt: nowIso });
                    }
                }
                throw error;
            }
            log.info("gateway", `Restored gateway route(s) ${routes.map((entry) => entry.route.id).join(", ")} after move`);
        });
    }

    /**
     * Delete the moved stack's retracted source route rows after the stack left
     * this node, mirroring deleteRouteInternal cleanup: clear probe cache, prune
     * local static certificate files and delete static TLS entries unless the
     * destination route keeps using the same replicated route id.
     */
    async removeStackRoutesAfterMove(stackName: string, options: { preserveStaticCertificates?: boolean } = {}): Promise<string[]> {
        return this.enqueue(async () => {
            const routes = this.loadRoutes();
            const removed = routes.filter((route) => route.kind === "stack" && route.stack === stackName);
            if (removed.length === 0) {
                return [];
            }
            const remaining = routes.filter((route) => !(route.kind === "stack" && route.stack === stackName));
            const settings = await getGatewaySettings(this.settingsService);
            if (settings.enabled) {
                await this.applyRoutes(remaining, { reason: "move-cleanup" });
            }
            for (const route of removed) {
                this.repo.delete(route.id);
                this.appliedRouteIds.delete(route.id);
            }
            this.probeCache.clear();
            const activeStaticRouteIds = this.loadRoutes()
                .filter((route) => route.enabled && route.ingressMode === "hostname" && route.tlsMode === "static")
                .map((route) => route.id);
            this.runtime.pruneStaticCertificates?.(activeStaticRouteIds);
            if (options.preserveStaticCertificates !== true) {
                for (const route of removed) {
                    if (route.kind !== "stack" || route.tlsMode !== "static" || !this.certStore) {
                        continue;
                    }
                    try {
                        await this.certStore.deleteStaticCertificates(route.id);
                    } catch (cleanupError) {
                        log.error(
                            "gateway",
                            `Failed to remove static TLS certificate for moved route ${route.id}: ${messageOf(cleanupError)}`,
                        );
                    }
                }
            }
            log.info("gateway", `Removed ${removed.length} gateway route(s) after stack ${stackName} moved away`);
            return removed.map((route) => route.id);
        });
    }

    private async sampleRouteActivity(routeIds: readonly string[]): Promise<{
        inflight: number;
        streams: number;
        inflightAvailable: boolean;
    }> {
        let inflight = 0;
        let streams = 0;
        let inflightAvailable = false;
        if (typeof this.runtime.queryInflight === "function") {
            try {
                const counts = await this.runtime.queryInflight();
                if (counts) {
                    inflightAvailable = true;
                    for (const id of routeIds) {
                        const raw = counts.get(id);
                        if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
                            inflight += Math.trunc(raw);
                        }
                    }
                }
            } catch (error) {
                log.debug("gateway", "Failed to read gateway in-flight request counts: " + messageOf(error));
            }
        }
        try {
            const status = await this.runtime.queryDataPlaneStatus();
            if (status) {
                const byId = new Map(status.routes.map((entry) => [entry.id, entry.activeStreams]));
                for (const id of routeIds) {
                    const raw = byId.get(id) ?? 0;
                    if (Number.isFinite(raw) && raw > 0) {
                        streams += Math.trunc(raw);
                    }
                }
            }
        } catch (error) {
            log.debug("gateway", "Failed to read gateway data-plane status: " + messageOf(error));
        }
        return { inflight, streams, inflightAvailable };
    }

    /**
     * Bounded wait until no request/stream remains active for the retracted
     * routes for a quiet period. Missing in-flight signals and timeouts both
     * fail closed (drained=false) so the caller can roll back the move.
     */
    async waitForRouteDrain(routeIds: readonly string[], options: GatewayDrainWaitOptions = {}): Promise<GatewayDrainWaitResult> {
        const ids = Array.from(new Set(routeIds));
        const timeoutMs = resolvePositiveMs(options.timeoutMs, GATEWAY_MOVE_DRAIN_TIMEOUT_MS);
        const pollMs = resolvePositiveMs(options.pollMs, GATEWAY_MOVE_DRAIN_POLL_MS);
        const quietMs = resolvePositiveMs(options.quietMs, GATEWAY_MOVE_DRAIN_QUIET_MS);
        if (ids.length === 0) {
            return { drained: true, waitedMs: 0, remainingRequests: 0, remainingStreams: 0, timedOut: false };
        }
        const started = this.now();
        let quietSince: number | null = null;
        let lastInflight = 0;
        let lastStreams = 0;
        while (true) {
            const sample = await this.sampleRouteActivity(ids);
            const now = this.now();
            if (!sample.inflightAvailable) {
                return {
                    drained: false,
                    waitedMs: Math.max(0, now - started),
                    remainingRequests: 0,
                    remainingStreams: 0,
                    timedOut: false,
                    reason: "Gateway in-flight request status is unavailable (impila_inflight endpoint missing, failed, or stopped responding); cannot verify the routes drained.",
                };
            }
            lastInflight = sample.inflight;
            lastStreams = sample.streams;
            if (sample.inflight === 0 && sample.streams === 0) {
                if (quietSince === null) {
                    quietSince = now;
                }
                if (now - quietSince >= quietMs) {
                    return {
                        drained: true,
                        waitedMs: Math.max(0, now - started),
                        remainingRequests: 0,
                        remainingStreams: 0,
                        timedOut: false,
                    };
                }
            } else {
                quietSince = null;
            }
            const elapsed = now - started;
            if (elapsed >= timeoutMs) {
                const reason = `Timed out after ${timeoutMs}ms waiting for gateway route(s) ${ids.join(", ")} to drain; ${lastInflight} request(s) and ${lastStreams} stream(s) still active.`;
                return {
                    drained: false,
                    waitedMs: elapsed,
                    remainingRequests: lastInflight,
                    remainingStreams: lastStreams,
                    timedOut: true,
                    reason,
                };
            }
            await delayMs(Math.min(pollMs, Math.max(1, timeoutMs - elapsed)));
        }
    }

    private async checkRouteTargetsHealth(route: GatewayRoute, deadline: number): Promise<GatewayRouteHealthSnapshot> {
        let stack: Awaited<ReturnType<StackService["getStack"]>>;
        try {
            stack = await this.stackService.getStack(route.stack);
        } catch (error) {
            return { healthy: false, targets: [], error: `Stack ${route.stack} not found on this node: ${messageOf(error)}` };
        }
        let selection: RouteTargetSelection;
        try {
            selection = await this.discover({
                stackPath: path.resolve(stack.fullPath),
                service: route.service,
                targetPort: route.targetPort,
            });
        } catch (error) {
            return {
                healthy: false,
                targets: [],
                error: `Failed to discover targets for ${route.stack}/${route.service}: ${messageOf(error)}`,
            };
        }
        if (selection.targets.length === 0) {
            return {
                healthy: false,
                targets: [],
                error: `No running targets found for ${route.stack}/${route.service}`,
            };
        }
        const hostnames = [...route.hostnames].sort((a, b) => a.localeCompare(b));
        const hostHeader = hostnames.length > 0 ? hostnames[0] : undefined;
        const targets: GatewayRouteHealthTarget[] = [];
        let healthy = true;
        for (const target of selection.targets) {
            const remaining = deadline - this.now();
            if (remaining <= 0) {
                return {
                    healthy: false,
                    targets,
                    error: `Gateway health gate deadline reached before probing all targets for ${route.stack}/${route.service}`,
                };
            }
            let probe: GatewayTargetHealth = "unknown";
            try {
                probe = await this.runtime.probe(
                    target.ip,
                    target.port,
                    route.healthPath,
                    Math.max(1, Math.min(route.healthTimeoutMs, remaining)),
                    hostHeader,
                );
            } catch (error) {
                log.debug("gateway", `Failed to probe moved route target ${target.address}: ${messageOf(error)}`);
            }
            const containerHealth = target.health;
            targets.push({ address: target.address, containerHealth, probe });
            if (containerHealth === "unhealthy" || probe !== "healthy") {
                healthy = false;
            }
        }
        if (healthy) {
            return { healthy: true, targets };
        }
        const unhealthy = targets
            .filter((target) => target.containerHealth === "unhealthy" || target.probe !== "healthy")
            .map((target) => `${target.address} (container ${target.containerHealth}, probe ${target.probe})`);
        return {
            healthy: false,
            targets,
            error: `Destination targets are not healthy: ${unhealthy.join("; ")}`,
        };
    }

    /**
     * Deploy one moved stack route on the destination node: create it disabled,
     * poll container + gateway target health until healthy or timeout, then
     * enable it so config and announcements update. Rolls the route back on
     * gate or enable failure.
     */
    async activateMovedRoute(
        stackName: string,
        rawInput: unknown,
        options: { timeoutMs?: number; pollMs?: number } = {},
    ): Promise<GatewayActivateMovedRouteResult> {
        if (typeof stackName !== "string" || stackName.trim().length === 0) {
            throw new ValidationError("Stack name must be a non-empty string");
        }
        const stack = stackName.trim();
        return this.enqueue(async () => {
            const payload = requireRecord(rawInput, "Moved gateway route");
            const routeSpec = requireRecord(payload.route, "Gateway route");
            const id = requireNonEmptyString(routeSpec.id, "id");
            if (routeSpec.role !== "local" && routeSpec.role !== "backend") {
                throw new ValidationError("role must be local or backend");
            }
            if (routeSpec.stack !== undefined && routeSpec.stack !== stack) {
                throw new ValidationError("The route stack does not match the requested stack");
            }
            const spec: Record<string, unknown> = {
                id,
                kind: "stack",
                role: routeSpec.role,
                stack,
                service: routeSpec.service,
                enabled: false,
                targetPort: routeSpec.targetPort,
                ingressMode: routeSpec.ingressMode,
                hostnames: routeSpec.hostnames,
                listenPort: routeSpec.listenPort,
                healthChecks: routeSpec.healthChecks,
                healthPath: routeSpec.healthPath,
                healthIntervalMs: routeSpec.healthIntervalMs,
                healthTimeoutMs: routeSpec.healthTimeoutMs,
                algorithm: routeSpec.algorithm,
                tlsMode: routeSpec.tlsMode,
                tlsCertRef: routeSpec.tlsCertRef,
            };
            if (routeSpec.staticCertificate !== undefined && routeSpec.staticCertificate !== null) {
                spec.staticCertificate = routeSpec.staticCertificate;
            }
            const existing = this.loadRoutes().find((route) => route.id === id) ?? null;
            if (existing && (existing.kind !== "stack" || existing.stack !== stack)) {
                throw new ValidationError(`Gateway route ${id} already exists for a different stack on this node`);
            }
            const route = await this.saveRouteInternal(spec, { allowCreateId: true });
            try {
                const timeoutMs = clampMs(
                    options.timeoutMs ?? payload.timeoutMs,
                    GATEWAY_MOVE_HEALTH_TIMEOUT_MS,
                    GATEWAY_MOVE_HEALTH_TIMEOUT_MIN_MS,
                    GATEWAY_MOVE_HEALTH_TIMEOUT_MAX_MS,
                );
                const pollMs = clampMs(
                    options.pollMs ?? payload.pollMs,
                    GATEWAY_MOVE_HEALTH_POLL_MS,
                    GATEWAY_MOVE_HEALTH_POLL_MIN_MS,
                    GATEWAY_MOVE_HEALTH_POLL_MAX_MS,
                );
                const deadline = this.now() + timeoutMs;
                let health = await this.checkRouteTargetsHealth(route, deadline);
                while (!health.healthy) {
                    const remaining = deadline - this.now();
                    if (remaining <= 0) {
                        break;
                    }
                    await delayMs(Math.min(pollMs, remaining));
                    health = await this.checkRouteTargetsHealth(route, deadline);
                }
                if (!health.healthy) {
                    const deadlineSuffix = this.now() >= deadline ? ` (health gate deadline ${timeoutMs}ms exceeded)` : "";
                    throw new Error(
                        `Gateway health gate failed for moved route ${route.id} on stack ${stack}: ${health.error ?? "destination targets are not healthy"}${deadlineSuffix}`,
                    );
                }
                const enabled = await this.saveRouteInternal({ id: route.id, enabled: true });
                log.info("gateway", `Activated moved gateway route ${route.id} for stack ${stack} after health gate`);
                return { route: enabled, health };
            } catch (error) {
                try {
                    if (existing) {
                        await this.saveRouteInternal({ id: existing.id, enabled: existing.enabled });
                    } else {
                        const remaining = this.loadRoutes().filter((candidate) => candidate.id !== route.id);
                        const settings = await getGatewaySettings(this.settingsService);
                        if (settings.enabled) {
                            await this.applyRoutes(remaining, { reason: "move-route-rollback" });
                        }
                        this.repo.delete(route.id);
                        this.appliedRouteIds.delete(route.id);
                    }
                } catch (rollbackError) {
                    log.error("gateway", `Failed to roll back moved route ${route.id}: ${messageOf(rollbackError)}`);
                }
                throw error instanceof Error ? error : new Error(messageOf(error));
            }
        });
    }

    /** Live status for one stack: services, routes, targets, health and gateway state. */
    /**
     * Read-only traffic snapshot for one stack's enabled gateway routes:
     * active in-flight requests, active downstream streams and cumulative
     * upstream request counters. Any missing signal marks the snapshot
     * unavailable so callers can fail closed instead of guessing idle.
     */
    async getStackTraffic(stackName: string): Promise<GatewayStackTraffic> {
        const routes = this.loadRoutes().filter((route) => route.kind === "stack" && route.stack === stackName && route.enabled);
        const routeIds = routes.map((route) => route.id);
        if (routes.length === 0) {
            return {
                routed: false,
                routes: [],
                activeRequests: 0,
                activeStreams: 0,
                requests: 0,
                available: true,
                reason: null,
            };
        }
        const reasons: string[] = [];

        let activeRequests = 0;
        if (typeof this.runtime.queryInflight === "function") {
            try {
                const counts = await this.runtime.queryInflight();
                if (counts) {
                    for (const id of routeIds) {
                        const raw = counts.get(id);
                        if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
                            activeRequests += Math.trunc(raw);
                        }
                    }
                } else {
                    reasons.push("in-flight request counts are unavailable");
                }
            } catch (error) {
                reasons.push("in-flight request counts are unavailable: " + messageOf(error));
            }
        } else {
            reasons.push("in-flight request counts are unavailable");
        }

        let activeStreams = 0;
        try {
            const status = await this.runtime.queryDataPlaneStatus();
            if (status) {
                const byId = new Map(status.routes.map((entry) => [entry.id, entry.activeStreams]));
                for (const id of routeIds) {
                    const raw = byId.get(id) ?? 0;
                    if (Number.isFinite(raw) && raw > 0) {
                        activeStreams += Math.trunc(raw);
                    }
                }
            } else {
                reasons.push("data-plane stream status is unavailable");
            }
        } catch (error) {
            reasons.push("data-plane stream status is unavailable: " + messageOf(error));
        }

        let requests: number | null = null;
        try {
            const counters = await this.runtime.queryUpstreams();
            let total = 0;
            let complete = true;
            for (const route of routes) {
                if (route.role === "entry") {
                    continue;
                }
                let targets: GatewayTarget[];
                try {
                    const selection = await this.discover({
                        stackPath: path.resolve(this.stacksDir, route.stack),
                        service: route.service,
                        targetPort: route.targetPort,
                    });
                    targets = selection.targets;
                } catch (error) {
                    complete = false;
                    reasons.push("target discovery failed for route " + route.id + ": " + messageOf(error));
                    continue;
                }
                for (const target of targets) {
                    const counter = counters.get(gatewayUpstreamKey(target.address));
                    if (!counter) {
                        complete = false;
                        reasons.push("request counter unavailable for route " + route.id);
                        continue;
                    }
                    total += Math.max(0, Math.trunc(counter.requests));
                }
            }
            if (complete) {
                requests = total;
            }
        } catch (error) {
            reasons.push("upstream request counters are unavailable: " + messageOf(error));
        }

        return {
            routed: true,
            routes: routeIds,
            activeRequests,
            activeStreams,
            requests,
            available: reasons.length === 0,
            reason: reasons.length > 0 ? reasons.join("; ") : null,
        };
    }

    async getStatus(stackName: unknown): Promise<GatewayStatus> {
        if (typeof stackName !== "string" || stackName.trim().length === 0) {
            throw new ValidationError("Stack name must be a non-empty string");
        }
        const stack = stackName.trim();
        const settings = await getGatewaySettings(this.settingsService);
        const stackDir = path.join(this.stacksDir, stack);
        let statusError: string | null = null;
        let services: GatewayServicePorts[] = [];
        let stackObject: Awaited<ReturnType<StackService["getStack"]>> | null = null;
        if (!existsSync(stackDir)) {
            statusError = "Stack not found";
        } else {
            try {
                stackObject = await this.stackService.getStack(stack);
                services = detectComposeServicePorts(stackObject.composeYAML);
            } catch (error) {
                statusError = messageOf(error);
            }
        }
        const routes = this.loadRoutes().filter((route) => route.kind === "stack" && route.stack === stack);
        const stackPath = path.resolve(stackObject?.fullPath ?? stackDir);

        let container: GatewayContainerInfo | null = null;
        let counters = new Map<string, GatewayUpstreamCounters>();
        let dataPlane: GatewayDataPlaneStatus | null = null;
        let compatibilityError: string | null = null;
        let containerError: string | null = null;
        try {
            container = await this.runtime.getContainer();
            if (container?.running) {
                counters = await this.runtime.queryUpstreams();
                const probe = await this.queryCompatibleDataPlaneStatus(settings);
                dataPlane = probe.status;
                compatibilityError = probe.compatibilityError;
            }
        } catch (error) {
            containerError = messageOf(error);
        }
        const gateway: GatewayStackStatus = {
            name: GATEWAY_STACK_NAME,
            present: this.runtime.hasStack(),
            running: container?.running ?? false,
            runningContainers: container?.running ? 1 : 0,
            image: settings.image,
            httpPort: settings.httpPort,
            httpsPort: settings.httpsPort,
            portPool: settings.portPool,
            version: readManagedStackMarker(this.runtime.stackDir)?.version ?? null,
        };

        const counterByKey = new Map<string, GatewayUpstreamCounters>();
        for (const [address, value] of counters) {
            counterByKey.set(gatewayUpstreamKey(address), value);
        }
        const statusRoutes: GatewayRouteStatus[] = [];
        for (const route of routes) {
            let targets: GatewayTarget[] = [];
            let discoveryError: string | null = null;
            try {
                const selection = await this.discover({
                    stackPath,
                    service: route.service,
                    targetPort: route.targetPort,
                });
                targets = selection.targets;
            } catch (error) {
                discoveryError = messageOf(error);
            }
            const applied = route.enabled && settings.enabled && container?.running === true && this.appliedRouteIds.has(route.id);
            for (const target of targets) {
                const counter = counterByKey.get(gatewayUpstreamKey(target.address));
                if (counter) {
                    target.requests = counter.requests;
                    target.fails = counter.fails;
                }
            }
            if (applied && route.healthChecks) {
                await Promise.all(
                    targets.map(async (target) => {
                        const key = `${target.address}|${route.healthPath}`;
                        const cached = this.probeCache.get(key);
                        let health: GatewayTargetHealth;
                        if (cached && this.now() - cached.at < this.probeCacheTtlMs) {
                            health = cached.health;
                        } else {
                            health = await this.runtime.probe(
                                target.ip,
                                target.port,
                                route.healthPath,
                                route.healthTimeoutMs,
                                route.hostnames[0],
                            );
                            this.probeCache.set(key, { at: this.now(), health });
                        }
                        if (health !== "unknown") {
                            target.health = health;
                        }
                    }),
                );
            }
            const serviceMissing =
                stackObject !== null && !services.some((entry) => entry.service === route.service)
                    ? `Service "${route.service}" not found in stack`
                    : null;
            statusRoutes.push({
                ...route,
                targets,
                applied,
                error: discoveryError ?? serviceMissing ?? null,
                participants: this.buildRouteParticipants(route, targets.length),
            });
        }
        return {
            stack,
            enabled: settings.enabled,
            gateway,
            routes: statusRoutes,
            services,
            error: compatibilityError ?? this.gatewayError ?? statusError ?? containerError,
            dataPlane,
        };
    }

    /** Persist a validated admin settings patch and re-apply the current routes. */
    async saveSettings(input: unknown): Promise<GatewaySettings> {
        return this.enqueue(() => this.saveSettingsInternal(input));
    }

    private async saveSettingsInternal(input: unknown): Promise<GatewaySettings> {
        const patch = parseGatewaySettingsPatch(input);
        const previous = await getGatewaySettings(this.settingsService);
        const next = normalizeGatewaySettings({ ...previous, ...patch });
        if (next.acmeTrustedRootPem !== null && next.acmeDirectory === null) {
            throw new ValidationError("acmeTrustedRootPem requires acmeDirectory");
        }
        if (!isImpilaGatewayImage(next.image)) {
            const routes = this.pruneStaleRoutes(this.loadRoutes());
            const hasEntryRoutes = routes.some((route) => route.enabled && this.routeHasEntry(route));
            if (hasEntryRoutes) {
                throw new ValidationError(
                    "Shared gateway routes require the Impila gateway image (" + defaultGatewayImage() + "); keep the custom gateway image",
                );
            }
        }
        await saveGatewaySettings(this.settingsService, next);
        try {
            await this.applyRoutes(this.pruneStaleRoutes(this.loadRoutes()), { previousSettings: previous, reason: "save-settings" });
        } catch (error) {
            const stored = await getGatewaySettings(this.settingsService);
            if (JSON.stringify(stored) !== JSON.stringify(previous)) {
                await saveGatewaySettings(this.settingsService, previous);
                try {
                    await this.applyRoutes(this.pruneStaleRoutes(this.loadRoutes()), { reason: "revert-settings" });
                } catch (revertError) {
                    log.error("gateway", "Failed to restore gateway after settings rollback: " + messageOf(revertError));
                }
            }
            throw error;
        }
        return next;
    }

    private async collectGatewayBase(settings: GatewaySettings): Promise<{
        container: GatewayContainerInfo | null;
        containerError: string | null;
        counterByKey: Map<string, GatewayUpstreamCounters>;
        gateway: GatewayStackStatus;
        dataPlane: GatewayDataPlaneStatus | null;
        compatibilityError: string | null;
    }> {
        let container: GatewayContainerInfo | null = null;
        let counters = new Map<string, GatewayUpstreamCounters>();
        let dataPlane: GatewayDataPlaneStatus | null = null;
        let compatibilityError: string | null = null;
        let containerError: string | null = null;
        try {
            container = await this.runtime.getContainer();
            if (container?.running) {
                counters = await this.runtime.queryUpstreams();
                const probe = await this.queryCompatibleDataPlaneStatus(settings);
                dataPlane = probe.status;
                compatibilityError = probe.compatibilityError;
            }
        } catch (error) {
            containerError = messageOf(error);
        }
        const gateway: GatewayStackStatus = {
            name: GATEWAY_STACK_NAME,
            present: this.runtime.hasStack(),
            running: container?.running ?? false,
            runningContainers: container?.running ? 1 : 0,
            image: settings.image,
            httpPort: settings.httpPort,
            httpsPort: settings.httpsPort,
            portPool: settings.portPool,
            version: readManagedStackMarker(this.runtime.stackDir)?.version ?? null,
        };
        const counterByKey = new Map<string, GatewayUpstreamCounters>();
        for (const [address, value] of counters) {
            counterByKey.set(gatewayUpstreamKey(address), value);
        }
        return { container, containerError, counterByKey, gateway, dataPlane, compatibilityError };
    }

    private async buildRouteStatus(
        route: GatewayRoute,
        ctx: {
            settings: GatewaySettings;
            containerRunning: boolean;
            counterByKey: Map<string, GatewayUpstreamCounters>;
            stackInfo: { stackPath: string; services: GatewayServicePorts[]; hasStackObject: boolean } | null;
        },
    ): Promise<GatewayRouteStatus> {
        let targets: GatewayTarget[] = [];
        let discoveryError: string | null = null;
        if (route.kind === "endpoint") {
            targets = endpointTargets(route);
        } else if (route.role === "entry") {
            // Entry routes have no local containers; their upstream is the
            // backend peer announced for the same route id.
            if (!this.routeHasEntry(route)) {
                discoveryError = "Backend route is not announced by an online peer";
            }
        } else {
            try {
                const selection = await this.discover({
                    stackPath: ctx.stackInfo?.stackPath ?? path.join(this.stacksDir, route.stack),
                    service: route.service,
                    targetPort: route.targetPort,
                });
                targets = selection.targets;
            } catch (error) {
                discoveryError = messageOf(error);
            }
        }
        const applied = route.enabled && ctx.settings.enabled && ctx.containerRunning && this.appliedRouteIds.has(route.id);
        for (const target of targets) {
            const counter = ctx.counterByKey.get(gatewayUpstreamKey(target.address));
            if (counter) {
                target.requests = counter.requests;
                target.fails = counter.fails;
            }
        }
        if (applied && route.healthChecks) {
            await Promise.all(
                targets.map(async (target) => {
                    const key = `${target.address}|${route.healthPath}`;
                    const cached = this.probeCache.get(key);
                    let health: GatewayTargetHealth;
                    if (cached && this.now() - cached.at < this.probeCacheTtlMs) {
                        health = cached.health;
                    } else {
                        health = await this.runtime.probe(
                            target.ip,
                            target.port,
                            route.healthPath,
                            route.healthTimeoutMs,
                            route.hostnames[0],
                        );
                        this.probeCache.set(key, { at: this.now(), health });
                    }
                    if (health !== "unknown") {
                        target.health = health;
                    }
                }),
            );
        }
        if (!route.healthChecks) {
            // No gateway-side probe runs when health checks are disabled; do not
            // surface the container's own Docker health as a gateway verdict.
            for (const target of targets) {
                target.health = "unknown";
            }
        }
        let error = discoveryError;
        if (
            !error &&
            route.kind === "stack" &&
            ctx.stackInfo?.hasStackObject &&
            !ctx.stackInfo.services.some((entry) => entry.service === route.service)
        ) {
            error = `Service "${route.service}" not found in stack`;
        }
        return {
            ...route,
            targets,
            applied,
            error,
            participants: this.buildRouteParticipants(route, targets.length),
        };
    }

    /** Node-wide gateway state for the admin page and MCP overview. */
    async getOverview(): Promise<GatewayOverview> {
        const settings = await getGatewaySettings(this.settingsService);
        const routes = this.loadRoutes();
        const base = await this.collectGatewayBase(settings);
        const stackInfos = new Map<string, { stackPath: string; services: GatewayServicePorts[]; hasStackObject: boolean }>();
        for (const route of routes) {
            if (route.kind !== "stack" || stackInfos.has(route.stack)) {
                continue;
            }
            const stackDir = path.join(this.stacksDir, route.stack);
            let stackObject: Awaited<ReturnType<StackService["getStack"]>> | null = null;
            let services: GatewayServicePorts[] = [];
            if (existsSync(stackDir)) {
                try {
                    stackObject = await this.stackService.getStack(route.stack);
                    services = detectComposeServicePorts(stackObject.composeYAML);
                } catch {
                    // Discovery below reports the missing or unreadable stack on the route.
                }
            }
            stackInfos.set(route.stack, {
                stackPath: path.resolve(stackObject?.fullPath ?? stackDir),
                services,
                hasStackObject: stackObject !== null,
            });
        }
        const statusRoutes: GatewayRouteStatus[] = [];
        for (const route of routes) {
            statusRoutes.push(
                await this.buildRouteStatus(route, {
                    settings,
                    containerRunning: base.container?.running === true,
                    counterByKey: base.counterByKey,
                    stackInfo: route.kind === "stack" ? (stackInfos.get(route.stack) ?? null) : null,
                }),
            );
        }
        const certificates = this.certStore ? this.certStore.getInventory() : [];
        const warnings: GatewayWarning[] = [
            ...(this.getAnnouncements()?.getWarnings(routes) ?? []),
            ...(this.certStore ? certificateExpiryWarnings(certificates, this.now()) : []),
        ];
        return {
            settings,
            gateway: base.gateway,
            routes: statusRoutes,
            error: base.compatibilityError ?? this.gatewayError ?? base.containerError,
            dataPlane: base.dataPlane,
            remoteRoutes: this.getAnnouncements()?.getRemoteRoutes(routes) ?? [],
            warnings,
            certificates,
        };
    }
}
