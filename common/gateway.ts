/**
 * Shared gateway (managed load balancer) contract and pure helpers.
 * Keep this module free of runtime imports: it is used by server services and the web app.
 */

// Injected by Vite at build time from the Impila release tag (empty for
// local/unreleased builds). Declared locally so direct test imports stay safe.
declare const IMPILA_RELEASE_VERSION: string | undefined;

export const GATEWAY_STACK_NAME = "impila-gateway";
export const GATEWAY_COMPOSE_SERVICE = "gateway";
export const GATEWAY_MARKER_FILE = ".impila-managed.json";
export const GATEWAY_MANAGED_LABEL = "impila.managed";
export const GATEWAY_KIND_LABEL = "impila.kind";
export const GATEWAY_VERSION_LABEL = "impila.version";
export const GATEWAY_KIND = "gateway";

/** Directory (inside the stack dir) mounted at /etc/caddy and holding the generated config. */
export const GATEWAY_CONFIG_DIR = "caddy";
export const GATEWAY_CONFIG_FILE = "caddy.json";
export const GATEWAY_ACME_ROOT_FILE = "acme-root.pem";
export const GATEWAY_ACME_ROOT_PATH = "/etc/caddy/acme-root.pem";
export const GATEWAY_CUSTOM_IMAGE_REPO = "ghcr.io/kele23/impila-gateway";
export const GATEWAY_LEGACY_DEFAULT_IMAGE = GATEWAY_CUSTOM_IMAGE_REPO + ":latest";
/** Release version baked into the Impila build from the git tag, or "". */
export function impilaReleaseVersion(): string {
    const baked = typeof IMPILA_RELEASE_VERSION === "string" ? IMPILA_RELEASE_VERSION.trim() : "";
    if (baked) {
        return baked.replace(/^v/, "");
    }
    if (typeof process !== "undefined" && process.env && typeof process.env.IMPILA_RELEASE_VERSION === "string") {
        return process.env.IMPILA_RELEASE_VERSION.trim().replace(/^v/, "");
    }
    return "";
}
/**
 * Default gateway image tag for an Impila release build. Release builds bake the
 * version from the git tag at image build time and pin the matching Caddy module
 * image; local/unreleased and nightly builds have no matching published tag and
 * keep following latest.
 */
export function defaultGatewayImage(version: string = impilaReleaseVersion()): string {
    const normalized = String(version ?? "")
        .trim()
        .replace(/^v/, "");
    if (/^\d+\.\d+\.\d+$/.test(normalized)) {
        return `${GATEWAY_CUSTOM_IMAGE_REPO}:${normalized}`;
    }
    return GATEWAY_LEGACY_DEFAULT_IMAGE;
}
export const GATEWAY_DEFAULT_IMAGE = defaultGatewayImage();
/** Upstream Caddy image kept for local-only deployments without shared routes. */
export const GATEWAY_UPSTREAM_IMAGE = "caddy:2.11.9-alpine";

/** Config schema version of the apps.impila Caddy app emitted by Impila. */
export const GATEWAY_CONFIG_SCHEMA_VERSION = 1;
/** Minimum gateway module version expected by the status handshake. */
export const GATEWAY_MODULE_MIN_VERSION = "0.1.0";

/** Base port used for the internal loopback listener of entry routes. */
export const GATEWAY_INTERNAL_PORT_BASE = 21000;
/** Admin API port reserved by Caddy inside the gateway container. */
export const GATEWAY_ADMIN_PORT = 2019;

/** Default limits emitted in the apps.impila Caddy app configuration. */
export const GATEWAY_DATA_DEFAULT_LIMITS = {
    max_streams_per_peer: 256,
    max_streams_per_route: 128,
    connection_idle_ms: 120000,
    handshake_timeout_ms: 3000,
} as const;

/** Host ports tried first for the shared hostname listeners. */
export const GATEWAY_DEFAULT_HTTP_PORT = 80;
export const GATEWAY_DEFAULT_HTTPS_PORT = 443;

/** Default size of the published port pool used by dedicated-port routes. */
export const GATEWAY_DEFAULT_PORT_POOL_SIZE = 8;
export const GATEWAY_PORT_POOL_MIN = 8000;
export const GATEWAY_PORT_POOL_MAX = 8999;

export const GATEWAY_DEFAULT_HEALTH_PATH = "/";
export const GATEWAY_DEFAULT_HEALTH_INTERVAL_MS = 5000;
export const GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS = 2000;
export const GATEWAY_HEALTH_FAILS = 2;
export const GATEWAY_HEALTH_PASSES = 2;
export const GATEWAY_PASSIVE_FAIL_DURATION_MS = 30000;
export const GATEWAY_PASSIVE_MAX_FAILS = 2;
export const GATEWAY_PASSIVE_UNHEALTHY_STATUS = [502, 503, 504] as const;

export const GATEWAY_MIN_HEALTH_INTERVAL_MS = 1000;
export const GATEWAY_MAX_HEALTH_INTERVAL_MS = 300000;
export const GATEWAY_MIN_HEALTH_TIMEOUT_MS = 500;
export const GATEWAY_MAX_HEALTH_TIMEOUT_MS = 60000;
export const GATEWAY_MAX_HEALTH_PATH_LENGTH = 512;
export const GATEWAY_MAX_HOSTNAMES = 32;
export const GATEWAY_MAX_TRUSTED_PROXIES = 32;
export const GATEWAY_MAX_TRUSTED_PROXY_LENGTH = 64;

export const GATEWAY_INGRESS_MODES = ["hostname", "port"] as const;
export type GatewayIngressMode = (typeof GATEWAY_INGRESS_MODES)[number];

export const GATEWAY_ALGORITHMS = ["least_conn", "round_robin"] as const;
export type GatewayAlgorithm = (typeof GATEWAY_ALGORITHMS)[number];

export const GATEWAY_TLS_MODES = ["none", "external", "acme", "static"] as const;
export type GatewayTlsMode = (typeof GATEWAY_TLS_MODES)[number];

export const GATEWAY_DEFAULT_ALGORITHM: GatewayAlgorithm = "least_conn";
export const GATEWAY_DEFAULT_TLS_MODE: GatewayTlsMode = "none";

/** HSTS value emitted on HTTPS hostname routes (one year, no includeSubDomains/preload). */
export const GATEWAY_HSTS_HEADER = "Strict-Transport-Security";
export const GATEWAY_HSTS_VALUE = "max-age=31536000";

/** Default TLS mode for a newly created route: ACME for hostnames, none for dedicated ports. */
export function defaultGatewayTlsMode(ingressMode: GatewayIngressMode): GatewayTlsMode {
    return ingressMode === "port" ? "none" : "acme";
}

export const GATEWAY_ROUTE_KINDS = ["stack", "endpoint"] as const;
export type GatewayRouteKind = (typeof GATEWAY_ROUTE_KINDS)[number];

/**
 * Role of a stack route row on this node:
 * - local: a normal publication with local targets, exposed on this gateway.
 * - entry: exposes a remote service (backend route announced by a peer) on this gateway.
 * - backend: hosts the service and serves only peer traffic, never the public listener.
 */
export const GATEWAY_ROUTE_ROLES = ["local", "entry", "backend"] as const;
export type GatewayRouteRole = (typeof GATEWAY_ROUTE_ROLES)[number];

export function isGatewayRouteRole(value: unknown): value is GatewayRouteRole {
    return value === "local" || value === "entry" || value === "backend";
}

/** Peer-tunnel event used to exchange ephemeral route announcements between paired nodes. */
export const GATEWAY_ANNOUNCE_EVENT = "gatewayAnnounceRoutes";
/** Peer event that deploys and health-gates one moved stack route on the target node. */
export const GATEWAY_MOVE_ROUTE_EVENT = "gatewayMoveRoute";
/** Maximum number of route announcements accepted in one snapshot. */
export const GATEWAY_MAX_ANNOUNCED_ROUTES = 256;
export const GATEWAY_MAX_ROUTE_ID_LENGTH = 80;
export const GATEWAY_MAX_HEALTHY_TARGETS = 1_000_000;

/** Internal HTTP endpoint the local gateway uses as its Caddy certificate store. */
export const GATEWAY_CERTSTORE_PATH = "/api/internal/gateway/certstore";
/** Peer capability a node advertises when it takes part in the shared certificate store. */
export const GATEWAY_CERTSTORE_CAPABILITY = "gateway-certstore-v1";
/** Peer-tunnel events used to replicate certificate store data and locks. */
export const GATEWAY_CERTSTORE_EVENTS = {
    put: "gatewayCertStorePut",
    get: "gatewayCertStoreGet",
    list: "gatewayCertStoreList",
    sync: "gatewayCertStoreSync",
    lock: "gatewayCertLock",
} as const;
/** Caddy storage module configuration defaults emitted into caddy.json. */
export const GATEWAY_CERTSTORE_CACHE_DIR = "/data/certmagic";
export const GATEWAY_CERTSTORE_REQUEST_TIMEOUT_MS = 10_000;
export const GATEWAY_CERTSTORE_LOCK_TTL_MS = 60_000;
/** Static BYO certificate files live under <stack>/caddy/static and /etc/caddy/static. */
export const GATEWAY_STATIC_CERT_DIR = "static";
export const GATEWAY_CONTAINER_STATIC_DIR = "/etc/caddy/static";

/** True when a route id is safe to use as a static certificate file name. */
export function isSafeGatewayStaticRouteId(id: string): boolean {
    return id.length > 0 && id.length <= GATEWAY_MAX_ROUTE_ID_LENGTH && !id.includes("..") && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

/** True when the image reference points at the custom Impila gateway image. */
export function isImpilaGatewayImage(value: unknown): boolean {
    if (typeof value !== "string") {
        return false;
    }
    const image = value.trim().toLowerCase();
    if (image === GATEWAY_CUSTOM_IMAGE_REPO) {
        return true;
    }
    if (image.startsWith(GATEWAY_CUSTOM_IMAGE_REPO + "@sha256:")) {
        return /^[0-9a-f]{64}$/.test(image.slice((GATEWAY_CUSTOM_IMAGE_REPO + "@sha256:").length));
    }
    if (image.startsWith(GATEWAY_CUSTOM_IMAGE_REPO + ":")) {
        const tag = image.slice((GATEWAY_CUSTOM_IMAGE_REPO + ":").length);
        if (tag.includes("@")) {
            return false;
        }
        return /^[a-z0-9_][a-z0-9_.-]{0,127}$/.test(tag);
    }
    return false;
}

function parseGatewayModuleVersion(value: string): [number, number, number] | null {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    if (!match) {
        return null;
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Check the gateway module status handshake against this Impila release.
 * Returns an actionable error message on mismatch, or null when compatible.
 * Older gateway images without schema_version are treated as schema 1, and
 * non-semver module versions are treated as legacy and only schema-checked.
 */
export function gatewayCompatibilityError(
    status: { schemaVersion?: number | null; schemaVersionError?: string | null; version?: string | null },
    options: { image?: string; expectedSchemaVersion?: number; minModuleVersion?: string } = {},
): string | null {
    const expectedSchema = options.expectedSchemaVersion ?? GATEWAY_CONFIG_SCHEMA_VERSION;
    const minModuleVersion = options.minModuleVersion ?? GATEWAY_MODULE_MIN_VERSION;
    const image = options.image ?? GATEWAY_DEFAULT_IMAGE;
    if (typeof status.schemaVersionError === "string" && status.schemaVersionError) {
        return (
            `Gateway module config schema version ${status.schemaVersionError} is not compatible with this Impila release ` +
            `(requires schema version ${expectedSchema}). Set the gateway image to ${image} in Gateway settings, ` +
            "or upgrade Impila to a release that supports this gateway module. See docs/GATEWAY.md."
        );
    }
    if (status.schemaVersion !== undefined && status.schemaVersion !== null && status.schemaVersion !== expectedSchema) {
        return (
            `Gateway module config schema version ${status.schemaVersion} is not compatible with this Impila release ` +
            `(requires schema version ${expectedSchema}). Set the gateway image to ${image} in Gateway settings, ` +
            "or upgrade Impila to a release that supports this gateway module. See docs/GATEWAY.md."
        );
    }
    const version = typeof status.version === "string" ? status.version.trim() : "";
    const parsed = version ? parseGatewayModuleVersion(version) : null;
    const minimum = parseGatewayModuleVersion(minModuleVersion);
    if (parsed && minimum) {
        const older =
            parsed[0] !== minimum[0] ? parsed[0] < minimum[0] : parsed[1] !== minimum[1] ? parsed[1] < minimum[1] : parsed[2] < minimum[2];
        if (older) {
            return (
                `Gateway module version ${version} is older than the minimum supported version ${minModuleVersion}. ` +
                `Set the gateway image to ${image} in Gateway settings, or upgrade Impila. See docs/GATEWAY.md.`
            );
        }
    }
    return null;
}

export const GATEWAY_MAX_UPSTREAMS = 32;
export const GATEWAY_MAX_UPSTREAM_ADDRESS_LENGTH = 255;

export interface GatewayRoute {
    id: string;
    enabled: boolean;
    kind: GatewayRouteKind;
    /** Publication role on this node; defaults to "local" for existing routes. */
    role: GatewayRouteRole;
    stack: string;
    service: string;
    targetPort: number;
    /** Explicit dial addresses (host:port) for endpoint routes; empty for stack routes. */
    upstreams: string[];
    /** Enabled active/passive checks for stack routes; optional for endpoint routes. */
    healthChecks: boolean;
    ingressMode: GatewayIngressMode;
    hostnames: string[];
    listenPort: number | null;
    healthPath: string;
    healthIntervalMs: number;
    healthTimeoutMs: number;
    algorithm: GatewayAlgorithm;
    tlsMode: GatewayTlsMode;
    tlsCertRef: string | null;
    createdAt: string;
    updatedAt: string;
}

/** Payload accepted when creating or updating a route. */
export interface GatewayRouteInput {
    id?: string;
    /** Announced route id to join: adopts the id and ingress from an online peer. */
    joinRouteId?: string;
    kind?: GatewayRouteKind;
    /** Publication role for new stack routes; cannot be changed later. */
    role?: GatewayRouteRole;
    stack?: string;
    service?: string;
    /** Endpoint route name; stored as the route service name. */
    name?: string;
    enabled?: boolean;
    targetPort?: number;
    upstreams?: string[];
    healthChecks?: boolean;
    ingressMode: GatewayIngressMode;
    hostnames?: string[];
    listenPort?: number | null;
    healthPath?: string;
    healthIntervalMs?: number;
    healthTimeoutMs?: number;
    algorithm?: GatewayAlgorithm;
    tlsMode?: GatewayTlsMode;
    tlsCertRef?: string | null;
    /** BYO certificate upload for hostname routes with tlsMode "static". */
    staticCertificate?: GatewayStaticCertificateInput;
}

/** PEM certificate and private key uploaded for a static TLS route. */
export interface GatewayStaticCertificateInput {
    certificatePem: string;
    privateKeyPem: string;
}

/** Portable description of a stack route moved to another node during a gateway-aware move. */
export interface GatewayMoveRouteInput {
    id: string;
    role: "local" | "backend";
    stack: string;
    service: string;
    targetPort: number;
    ingressMode: GatewayIngressMode;
    hostnames: string[];
    listenPort: number | null;
    healthChecks: boolean;
    healthPath: string;
    healthIntervalMs: number;
    healthTimeoutMs: number;
    algorithm: GatewayAlgorithm;
    tlsMode: GatewayTlsMode;
    tlsCertRef: string | null;
    /** Static TLS material carried from the source route; omitted for other TLS modes. */
    staticCertificate?: GatewayStaticCertificateInput;
}

export type GatewayTargetHealth = "healthy" | "unhealthy" | "unknown";

export interface GatewayTarget {
    containerId: string;
    containerName: string;
    network: string;
    ip: string;
    address: string;
    port: number;
    health: GatewayTargetHealth;
    /** Request counter reported by Caddy for every upstream, when available. */
    requests: number | null;
    /** Failed request counter reported by Caddy for every upstream, when available. */
    fails: number | null;
}

export interface GatewayRouteStatus extends GatewayRoute {
    targets: GatewayTarget[];
    applied: boolean;
    error: string | null;
    /** Local node plus every paired peer and its participation in this route. */
    participants: GatewayRouteParticipant[];
}

/** One node's participation in a local route (self or a paired gateway peer). */
export interface GatewayRouteParticipant {
    nodeId: string;
    name: string;
    isLocal: boolean;
    /** Role of the route row on that node (null when the peer announced nothing). */
    role: GatewayRouteRole | null;
    online: boolean;
    /** Peer advertises gateway-v1 and gateway-data-v1 (always true for the local node). */
    capability: boolean;
    /** Healthy target count announced by this node for the route (0 when unknown/absent). */
    healthyTargets: number;
    /** Effective balancing weight; 0 when the node does not participate compatibly. */
    weight: number;
    /** True when the node has a local row announcing this route id (self always does). */
    hasLocalRow: boolean;
}

export interface GatewayStackStatus {
    name: string;
    present: boolean;
    running: boolean;
    runningContainers: number;
    image: string | null;
    httpPort: number | null;
    httpsPort: number | null;
    portPool: number[];
    version: string | null;
}

export interface GatewayServicePorts {
    service: string;
    containerPorts: number[];
}

export interface GatewayStatus {
    stack: string;
    enabled: boolean;
    gateway: GatewayStackStatus;
    routes: GatewayRouteStatus[];
    services: GatewayServicePorts[];
    error: string | null;
    dataPlane?: GatewayDataPlaneStatus | null;
}

/** Node-wide gateway state used by the gateway admin page and MCP overview. */
export interface GatewayOverview {
    settings: GatewaySettings;
    gateway: GatewayStackStatus;
    routes: GatewayRouteStatus[];
    error: string | null;
    dataPlane?: GatewayDataPlaneStatus | null;
    /** Route announcements currently stored from paired gateway peers. */
    remoteRoutes: GatewayRemoteRoute[];
    /** Capability, descriptor and ingress conflict warnings. */
    warnings: GatewayWarning[];
    /** Certificates held by the shared certificate store (ACME and static). */
    certificates: GatewayCertificate[];
}

export type GatewayImageMode = "default" | "custom";

export interface GatewaySettings {
    enabled: boolean;
    image: string;
    /** "default" follows the release image pin; "custom" preserves an explicit image override. */
    imageMode?: GatewayImageMode;
    /** null means auto-allocate when the gateway stack is first created. */
    httpPort: number | null;
    httpsPort: number | null;
    /** Empty means auto-allocate a pool when the gateway stack is first created. */
    portPool: number[];
    /** Custom ACME directory URL; null uses Caddy's default public ACME directory. */
    acmeDirectory: string | null;
    /** PEM of the root certificate trusted for the ACME directory server. */
    acmeTrustedRootPem: string | null;
    /** Disable TLS-ALPN-01 for CAs that only support HTTP-01. */
    acmeDisableTlsAlpn: boolean;
    /** Resolvers configured for the gateway container (IP addresses only). */
    dnsServers: string[];
    /** Emit Strict-Transport-Security on HTTPS hostname routes. */
    hstsEnabled: boolean;
    /** IP addresses or CIDR ranges whose forwarded headers Caddy trusts. */
    trustedProxies: string[];
    /** Published host port for the peer data plane QUIC listener; null means auto-allocate. */
    dataUdpPort: number | null;
    /** Published host port for the peer data plane WebSocket listener; null means auto-allocate. */
    dataWsPort: number | null;
}

/** Credential issued by a node identity that authorizes one gateway data plane key pair. */
export interface GatewayCredential {
    version: 1;
    nodeId: string;
    gatewayEdPublicKey: string;
    gatewayXPublicKey: string;
    notBefore: string;
    expiresAt: string;
    signature: string;
}

/** Descriptor advertised by a peer in its tunnel info frame. */
export interface GatewayPeerDescriptor {
    credential: GatewayCredential;
    udpPort: number;
    wsPort: number;
}

export interface GatewayPeerConnection {
    nodeId: string;
    mode: "quic" | "ws" | null;
    state: string;
    activeStreams: number;
    lastError: string | null;
}

export interface GatewayDataPlaneStatus {
    /** apps.impila config schema reported by the gateway; absent on legacy payloads. */
    schemaVersion?: number;
    /** Raw malformed schema value reported by the gateway, surfaced by the compatibility check. */
    schemaVersionError?: string;
    nodeId: string;
    version: string;
    ready: boolean;
    peers: GatewayPeerConnection[];
    routes: { id: string; activeStreams: number }[];
    activeStreams: number;
}

/** Ephemeral route announcement sent by a node for every enabled local stack route. */
export interface GatewayRouteAnnouncement {
    id: string;
    kind: GatewayRouteKind;
    /** Role of the announcing row; absent on older peers and treated as "local". */
    role: GatewayRouteRole;
    stack: string;
    service: string;
    targetPort: number;
    ingressMode: GatewayIngressMode;
    hostnames: string[];
    listenPort: number | null;
    tlsMode: GatewayTlsMode;
    tlsCertRef: string | null;
    algorithm: GatewayAlgorithm;
    healthChecks: boolean;
    healthPath: string;
    healthIntervalMs: number;
    healthTimeoutMs: number;
    enabled: boolean;
    /** Current discovered local target count; 0 when unknown. */
    healthyTargets: number;
}

/** Payload of the gatewayAnnounceRoutes peer event. */
export interface GatewayAnnouncementSnapshot {
    routes: GatewayRouteAnnouncement[];
    /** Announcing node id (optional; must match the tunnel caller when present). */
    endpoint?: string;
}

/** An announced peer route enriched for the overview/UI. */
export interface GatewayRemoteRoute extends GatewayRouteAnnouncement {
    peerNodeId: string;
    peerName: string;
    peerOnline: boolean;
    /** Peer advertises gateway-v1 + gateway-data-v1 and a valid gateway descriptor. */
    eligible: boolean;
    /** True when this route conflicts with a local route or another announcement. */
    conflict: boolean;
    conflictReason: string | null;
    /** True when a compatible local route row with the same id exists. */
    hasLocalRow: boolean;
    /** True when the route can be joined from this node (eligible, enabled, no conflict, no local row). */
    joinable: boolean;
}

export type GatewayWarningCode =
    | "peer-missing-capability"
    | "peer-missing-descriptor"
    | "peer-invalid-descriptor"
    | "route-id-conflict"
    | "route-ingress-conflict"
    | "peer-missing-certstore-capability"
    | "certificate-expiring"
    | "certificate-expired";

export type GatewayCertificateSource = "acme" | "static";

/** One certificate known to the shared certificate store, for the overview. */
export interface GatewayCertificate {
    hostnames: string[];
    issuer: string;
    notBefore: string;
    notAfter: string;
    source: GatewayCertificateSource;
    /** Node ids that hold a copy of the certificate (local node plus store members). */
    holders: string[];
    /** True when more than one node holds the certificate. */
    shared: boolean;
}

export interface GatewayWarning {
    code: GatewayWarningCode;
    message: string;
    peerNodeId?: string;
    routeId?: string;
}

/** Canonical string signed by the node identity Ed25519 key to issue a gateway credential. */
export function gatewayCredentialSigningString(
    credential: Pick<GatewayCredential, "nodeId" | "gatewayEdPublicKey" | "gatewayXPublicKey" | "notBefore" | "expiresAt">,
): string {
    return [
        "impila-gateway-credential-v1",
        credential.nodeId,
        credential.gatewayEdPublicKey,
        credential.gatewayXPublicKey,
        credential.notBefore,
        credential.expiresAt,
    ].join("|");
}

/** Marker written in the managed gateway stack directory. */
export interface ManagedStackMarker {
    managed: true;
    kind: "gateway";
    version: string;
    createdAt: string;
}

export function defaultGatewaySettings(): GatewaySettings {
    return {
        enabled: true,
        image: GATEWAY_DEFAULT_IMAGE,
        imageMode: "default",
        httpPort: null,
        httpsPort: null,
        portPool: [],
        acmeDirectory: null,
        acmeTrustedRootPem: null,
        acmeDisableTlsAlpn: false,
        dnsServers: [],
        hstsEnabled: true,
        trustedProxies: [],
        dataUdpPort: null,
        dataWsPort: null,
    };
}

export function isGatewayPort(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Normalize and validate one hostname. Returns null when the value is not a
 * usable lower-case DNS hostname (no scheme, path, port, IP literal or wildcard).
 */
export function normalizeGatewayHostname(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const host = value.trim().toLowerCase().replace(/\.$/, "");
    if (!host || host.length > 253) {
        return null;
    }
    // Reject IPv4 literals; Caddy host matching for IPs is not a use case for ingress.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
        return null;
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)) {
        return null;
    }
    return host;
}

export function normalizeGatewayHostnames(values: unknown): { hostnames: string[]; invalid: string[] } {
    const hostnames: string[] = [];
    const invalid: string[] = [];
    if (!Array.isArray(values)) {
        return { hostnames, invalid };
    }
    for (const value of values) {
        const normalized = normalizeGatewayHostname(value);
        if (!normalized) {
            invalid.push(String(value));
            continue;
        }
        if (!hostnames.includes(normalized)) {
            hostnames.push(normalized);
        }
    }
    return { hostnames, invalid };
}

export function normalizeGatewayHealthPath(value: unknown): string | null {
    const raw = typeof value === "string" ? value.trim() : "";
    const path = raw || GATEWAY_DEFAULT_HEALTH_PATH;
    if (!path.startsWith("/") || path.length > GATEWAY_MAX_HEALTH_PATH_LENGTH) {
        return null;
    }
    if (/\s/.test(path)) {
        return null;
    }
    return path;
}

export function isGatewayAlgorithm(value: unknown): value is GatewayAlgorithm {
    return typeof value === "string" && (GATEWAY_ALGORITHMS as readonly string[]).includes(value);
}

export function isGatewayTlsMode(value: unknown): value is GatewayTlsMode {
    return typeof value === "string" && (GATEWAY_TLS_MODES as readonly string[]).includes(value);
}

/** Format an upstream dial address, bracketing IPv6 literals. */
export function formatGatewayUpstreamAddress(host: string, port: number): string {
    if (host.includes(":") && !host.startsWith("[")) {
        return `[${host}]:${port}`;
    }
    return `${host}:${port}`;
}

/** Canonical upstream key used to match Caddy's admin API addresses. */
export function gatewayUpstreamKey(address: string): string {
    return address
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/$/, "")
        .toLowerCase();
}

export interface ParsedGatewayUpstream {
    host: string;
    port: number;
    address: string;
}

const GATEWAY_HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function isGatewayIpv4(host: string): boolean {
    const parts = host.split(".");
    if (parts.length !== 4) {
        return false;
    }
    return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function isGatewayIpv6(host: string): boolean {
    return host.includes(":") && /^[0-9a-f:]+$/i.test(host) && host.length <= 45;
}

function isGatewayStrictIpv4(value: string): boolean {
    const parts = value.split(".");
    return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isGatewayStrictIpv6(value: string): boolean {
    if (!value.includes(":") || value.length > 45 || !/^[0-9a-f:.]+$/i.test(value)) {
        return false;
    }
    try {
        const url = new URL("http://[" + value + "]/");
        return url.hostname.startsWith("[") && url.hostname.endsWith("]");
    } catch {
        return false;
    }
}

/**
 * Normalize one trusted proxy entry: an IPv4/IPv6 address or CIDR range.
 * Returns null for hostnames, invalid addresses and out-of-range prefixes.
 */
export function normalizeGatewayTrustedProxy(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const raw = value.trim().toLowerCase();
    if (!raw || raw.length > GATEWAY_MAX_TRUSTED_PROXY_LENGTH || /\s/.test(raw)) {
        return null;
    }
    const slash = raw.indexOf("/");
    let address = raw;
    let prefix: number | null = null;
    if (slash !== -1) {
        if (raw.indexOf("/", slash + 1) !== -1) {
            return null;
        }
        address = raw.slice(0, slash);
        const prefixText = raw.slice(slash + 1);
        if (!/^\d{1,3}$/.test(prefixText)) {
            return null;
        }
        prefix = Number(prefixText);
    }
    const family = isGatewayStrictIpv4(address) ? 4 : isGatewayStrictIpv6(address) ? 6 : 0;
    if (family === 0) {
        return null;
    }
    if (prefix !== null) {
        const max = family === 4 ? 32 : 128;
        if (prefix < 0 || prefix > max) {
            return null;
        }
        return address + "/" + prefix;
    }
    return address;
}

/**
 * Parse and canonicalize one explicit upstream address. Accepts IP literals and
 * DNS hostnames with a numeric port; schemes, paths and whitespace are rejected.
 */
export function parseGatewayUpstream(value: unknown): ParsedGatewayUpstream | null {
    if (typeof value !== "string") {
        return null;
    }
    const raw = value.trim();
    if (!raw || raw.length > GATEWAY_MAX_UPSTREAM_ADDRESS_LENGTH || /[\s/@?#]/.test(raw)) {
        return null;
    }
    let host: string;
    let portText: string;
    if (raw.startsWith("[")) {
        const end = raw.indexOf("]");
        if (end <= 1 || raw[end + 1] !== ":") {
            return null;
        }
        host = raw.slice(1, end);
        portText = raw.slice(end + 2);
        if (!isGatewayIpv6(host)) {
            return null;
        }
    } else {
        const colon = raw.lastIndexOf(":");
        if (colon <= 0) {
            return null;
        }
        host = raw.slice(0, colon);
        portText = raw.slice(colon + 1);
        if (host.includes(":") || host.includes("[")) {
            return null;
        }
        host = host.toLowerCase().replace(/\.$/, "");
        const looksLikeIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
        if (looksLikeIpv4 ? !isGatewayIpv4(host) : !GATEWAY_HOSTNAME_RE.test(host)) {
            return null;
        }
    }
    if (!/^\d{1,5}$/.test(portText)) {
        return null;
    }
    const port = Number(portText);
    if (!isGatewayPort(port)) {
        return null;
    }
    return { host, port, address: formatGatewayUpstreamAddress(host, port) };
}

export function normalizeGatewayUpstreams(values: unknown): { upstreams: string[]; invalid: string[] } {
    const upstreams: string[] = [];
    const invalid: string[] = [];
    if (!Array.isArray(values)) {
        return { upstreams, invalid };
    }
    for (const value of values) {
        const parsed = parseGatewayUpstream(value);
        if (!parsed) {
            invalid.push(String(value));
            continue;
        }
        if (!upstreams.includes(parsed.address)) {
            upstreams.push(parsed.address);
        }
    }
    return { upstreams, invalid };
}

/** Configuration files generated by Impila inside the gateway stack directory. */
export const GATEWAY_COMPOSE_FILE = "compose.yaml";

/** Shape of the ingress fields used to compare routes and announcements. */
export interface GatewayIngressShape {
    ingressMode: GatewayIngressMode;
    hostnames: string[];
    listenPort: number | null;
}

function normalizedHostnameSet(hostnames: string[]): string[] {
    const normalized: string[] = [];
    for (const host of hostnames) {
        const value = normalizeGatewayHostname(host);
        if (value && !normalized.includes(value)) {
            normalized.push(value);
        }
    }
    return normalized.sort((a, b) => a.localeCompare(b));
}

/**
 * True when two routes describe the same shareable hostname ingress. Port
 * ingress is local-only in this phase and never compatible for entry sharing.
 */
export function gatewayIngressCompatible(a: GatewayIngressShape, b: GatewayIngressShape): boolean {
    if (a.ingressMode !== "hostname" || b.ingressMode !== "hostname") {
        return false;
    }
    const left = normalizedHostnameSet(a.hostnames);
    const right = normalizedHostnameSet(b.hostnames);
    if (left.length === 0 || left.length !== right.length) {
        return false;
    }
    return left.every((host, index) => host === right[index]);
}

/** True when two announcements for the same route id agree on ingress and tuning. */
export function gatewayAnnouncementsAgree(a: GatewayRouteAnnouncement, b: GatewayRouteAnnouncement): boolean {
    return (
        a.id === b.id &&
        a.ingressMode === b.ingressMode &&
        gatewayIngressCompatible(a, b) === (a.ingressMode === "hostname") &&
        a.listenPort === b.listenPort &&
        a.tlsMode === b.tlsMode &&
        a.tlsCertRef === b.tlsCertRef &&
        a.algorithm === b.algorithm &&
        a.healthChecks === b.healthChecks &&
        a.healthPath === b.healthPath &&
        a.healthIntervalMs === b.healthIntervalMs &&
        a.healthTimeoutMs === b.healthTimeoutMs
    );
}

function announcementString(value: unknown, max: number): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > max) {
        return null;
    }
    return trimmed;
}

function announcementInteger(value: unknown, min: number, max: number): number | null {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        return null;
    }
    return value;
}

/**
 * Validate and canonicalize one route announcement received from a peer.
 * Returns null when any required field is missing, malformed or out of range.
 */
export function parseGatewayRouteAnnouncement(value: unknown): GatewayRouteAnnouncement | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    const id = announcementString(record.id, GATEWAY_MAX_ROUTE_ID_LENGTH);
    const stack = announcementString(record.stack, 128);
    const service = announcementString(record.service, 128);
    if (!id || !stack || !service) {
        return null;
    }
    if (record.kind !== "stack") {
        return null;
    }
    const targetPort = announcementInteger(record.targetPort, 1, 65535);
    if (targetPort === null) {
        return null;
    }
    if (record.ingressMode !== "hostname" && record.ingressMode !== "port") {
        return null;
    }
    const ingressMode: GatewayIngressMode = record.ingressMode;
    let role: GatewayRouteRole = "local";
    if (record.role !== undefined) {
        if (!isGatewayRouteRole(record.role)) {
            return null;
        }
        role = record.role;
    }
    if (role !== "local" && ingressMode !== "hostname") {
        return null;
    }
    if (!Array.isArray(record.hostnames) || record.hostnames.length > GATEWAY_MAX_HOSTNAMES) {
        return null;
    }
    const normalizedHostnames = normalizeGatewayHostnames(record.hostnames);
    if (normalizedHostnames.invalid.length > 0 || normalizedHostnames.hostnames.length > GATEWAY_MAX_HOSTNAMES) {
        return null;
    }
    if (ingressMode === "hostname" && normalizedHostnames.hostnames.length === 0) {
        return null;
    }
    if (ingressMode === "port" && record.hostnames.length > 0) {
        return null;
    }
    let listenPort: number | null = null;
    if (ingressMode === "port") {
        if (!isGatewayPort(record.listenPort)) {
            return null;
        }
        listenPort = record.listenPort;
    } else if (record.listenPort !== null) {
        return null;
    }
    if (!isGatewayTlsMode(record.tlsMode)) {
        return null;
    }
    if (ingressMode === "port" && record.tlsMode !== "none" && record.tlsMode !== "external") {
        return null;
    }
    let tlsCertRef: string | null = null;
    if (record.tlsCertRef !== undefined && record.tlsCertRef !== null) {
        if (typeof record.tlsCertRef !== "string") {
            return null;
        }
        const trimmed = record.tlsCertRef.trim();
        if (trimmed.length === 0 || trimmed.length > 512) {
            return null;
        }
        tlsCertRef = trimmed;
    }
    if (!isGatewayAlgorithm(record.algorithm)) {
        return null;
    }
    if (typeof record.healthChecks !== "boolean" || typeof record.enabled !== "boolean") {
        return null;
    }
    const healthPath = normalizeGatewayHealthPath(record.healthPath);
    if (!healthPath || typeof record.healthPath !== "string") {
        return null;
    }
    const healthIntervalMs = announcementInteger(record.healthIntervalMs, GATEWAY_MIN_HEALTH_INTERVAL_MS, GATEWAY_MAX_HEALTH_INTERVAL_MS);
    const healthTimeoutMs = announcementInteger(record.healthTimeoutMs, GATEWAY_MIN_HEALTH_TIMEOUT_MS, GATEWAY_MAX_HEALTH_TIMEOUT_MS);
    if (healthIntervalMs === null || healthTimeoutMs === null || healthTimeoutMs > healthIntervalMs) {
        return null;
    }
    const healthyTargets = announcementInteger(record.healthyTargets, 0, GATEWAY_MAX_HEALTHY_TARGETS);
    if (healthyTargets === null) {
        return null;
    }
    return {
        id,
        kind: "stack",
        role,
        stack,
        service,
        targetPort,
        ingressMode,
        hostnames: normalizedHostnames.hostnames,
        listenPort,
        tlsMode: record.tlsMode,
        tlsCertRef,
        algorithm: record.algorithm,
        healthChecks: record.healthChecks,
        healthPath,
        healthIntervalMs,
        healthTimeoutMs,
        enabled: record.enabled,
        healthyTargets,
    };
}

/** Validate a complete announcement snapshot atomically (all routes or nothing). */
export function parseGatewayAnnouncementSnapshot(value: unknown): GatewayAnnouncementSnapshot | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.routes) || record.routes.length > GATEWAY_MAX_ANNOUNCED_ROUTES) {
        return null;
    }
    const routes: GatewayRouteAnnouncement[] = [];
    const seen = new Set<string>();
    for (const raw of record.routes) {
        const route = parseGatewayRouteAnnouncement(raw);
        if (!route || seen.has(route.id)) {
            return null;
        }
        seen.add(route.id);
        routes.push(route);
    }
    let endpoint: string | undefined;
    if (record.endpoint !== undefined && record.endpoint !== null) {
        const parsed = announcementString(record.endpoint, GATEWAY_MAX_ROUTE_ID_LENGTH);
        if (!parsed) {
            return null;
        }
        endpoint = parsed;
    }
    return { routes, ...(endpoint ? { endpoint } : {}) };
}
