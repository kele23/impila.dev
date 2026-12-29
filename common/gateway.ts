/**
 * Shared gateway (managed load balancer) contract and pure helpers.
 * Keep this module free of runtime imports: it is used by server services and the web app.
 */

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
export const GATEWAY_DEFAULT_IMAGE = "caddy:2.11.9-alpine";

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

export const GATEWAY_INGRESS_MODES = ["hostname", "port"] as const;
export type GatewayIngressMode = (typeof GATEWAY_INGRESS_MODES)[number];

export const GATEWAY_ALGORITHMS = ["least_conn", "round_robin"] as const;
export type GatewayAlgorithm = (typeof GATEWAY_ALGORITHMS)[number];

export const GATEWAY_TLS_MODES = ["none", "external", "acme", "static"] as const;
export type GatewayTlsMode = (typeof GATEWAY_TLS_MODES)[number];

export const GATEWAY_DEFAULT_ALGORITHM: GatewayAlgorithm = "least_conn";
export const GATEWAY_DEFAULT_TLS_MODE: GatewayTlsMode = "none";

export const GATEWAY_ROUTE_KINDS = ["stack", "endpoint"] as const;
export type GatewayRouteKind = (typeof GATEWAY_ROUTE_KINDS)[number];

export const GATEWAY_MAX_UPSTREAMS = 32;
export const GATEWAY_MAX_UPSTREAM_ADDRESS_LENGTH = 255;

export interface GatewayRoute {
    id: string;
    enabled: boolean;
    kind: GatewayRouteKind;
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
    kind?: GatewayRouteKind;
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
}

/** Node-wide gateway state used by the gateway admin page and MCP overview. */
export interface GatewayOverview {
    settings: GatewaySettings;
    gateway: GatewayStackStatus;
    routes: GatewayRouteStatus[];
    error: string | null;
}

export interface GatewaySettings {
    enabled: boolean;
    image: string;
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
        httpPort: null,
        httpsPort: null,
        portPool: [],
        acmeDirectory: null,
        acmeTrustedRootPem: null,
        acmeDisableTlsAlpn: false,
        dnsServers: [],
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
