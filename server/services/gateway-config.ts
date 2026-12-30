import {
    GATEWAY_ADMIN_PORT,
    GATEWAY_CERTSTORE_CACHE_DIR,
    GATEWAY_CERTSTORE_LOCK_TTL_MS,
    GATEWAY_CERTSTORE_REQUEST_TIMEOUT_MS,
    GATEWAY_CONFIG_SCHEMA_VERSION,
    GATEWAY_CONTAINER_STATIC_DIR,
    GATEWAY_DATA_DEFAULT_LIMITS,
    GATEWAY_HEALTH_FAILS,
    GATEWAY_HEALTH_PASSES,
    GATEWAY_HSTS_HEADER,
    GATEWAY_HSTS_VALUE,
    GATEWAY_INTERNAL_PORT_BASE,
    GATEWAY_MAX_TRUSTED_PROXIES,
    GATEWAY_PASSIVE_FAIL_DURATION_MS,
    GATEWAY_PASSIVE_MAX_FAILS,
    GATEWAY_PASSIVE_UNHEALTHY_STATUS,
    isSafeGatewayStaticRouteId,
    normalizeGatewayHostname,
    normalizeGatewayTrustedProxy,
    type GatewayCredential,
    type GatewayPeerDescriptor,
    type GatewayRoute,
} from "../../common/gateway";
import { parseGatewayPeerDescriptorShape, verifyGatewayCredential } from "../peer/crypto";
import { PEER_CAPABILITY_GATEWAY_DATA, PEER_CAPABILITY_GATEWAY_DATA_WS } from "./peers";

export interface GatewayConfigEntryPeer {
    nodeId: string;
    weight: number;
}

/** Entry route participation: local weight plus remote peer weights. */
export interface GatewayConfigEntry {
    localWeight: number;
    peers: GatewayConfigEntryPeer[];
}

/** One enabled route with the resolved upstream dial addresses (``ip:port``). */
export interface GatewayConfigRoute {
    route: GatewayRoute;
    upstreams: string[];
    /** Present when the route participates in a peer-shared entry route. */
    entry?: GatewayConfigEntry;
}

/** A paired node candidate for the gateway data plane peer list. */
export interface GatewayConfigImpilaPeer {
    nodeId: string;
    url: string | null;
    edPublicKey: string;
    capabilities: string[];
    descriptor: GatewayPeerDescriptor | null;
}

/** Local gateway data plane identity and peer context used to render apps.impila. */
export interface GatewayConfigImpila {
    nodeId: string;
    credential: GatewayCredential;
    edPrivateKey: string;
    xPrivateKey: string;
    dataUdpPort: number;
    dataWsPort: number;
    peers: GatewayConfigImpilaPeer[];
}

export interface GatewayConfigInput {
    httpPort: number;
    httpsPort: number;
    routes: GatewayConfigRoute[];
    acme?: GatewayConfigAcme;
    impila?: GatewayConfigImpila;
    /** Present when the shared Impila certificate store backs this gateway. */
    storage?: GatewayConfigStorage;
    /** Emit Strict-Transport-Security on HTTPS hostname routes (default true). */
    hstsEnabled?: boolean;
    /** IP addresses or CIDRs trusted for forwarded headers; empty omits Caddy's option. */
    trustedProxies?: string[];
    /** Emit impila_inflight handlers so active requests can be counted per route (Impila gateway image only). */
    trackInFlight?: boolean;
}

/** Shared certificate store connection written to caddy.json (never sent to browsers). */
export interface GatewayConfigStorage {
    apiUrl: string;
    token: string;
    cacheDir?: string;
    requestTimeoutMs?: number;
    lockTtlMs?: number;
}

export interface GatewayConfigAcme {
    directory: string | null;
    trustedRootFile: string | null;
    disableTlsAlpn: boolean;
}

export interface CaddyJsonConfig {
    admin: { listen: string };
    storage?: CaddyStorageConfig;
    apps: {
        http: { servers: Record<string, CaddyServer> };
        tls?: CaddyTlsConfig;
        impila?: CaddyImpilaApp;
    };
}

export interface CaddyStorageConfig {
    module: "impila_certstore";
    api_url: string;
    token: string;
    cache_dir: string;
    request_timeout_ms: number;
    lock_ttl_ms: number;
}

export interface CaddyLoadedCertificate {
    certificate: string;
    key: string;
}

export interface CaddyTlsConfig {
    automation?: { policies: CaddyTlsPolicy[] };
    certificates?: { load_files: CaddyLoadedCertificate[] };
    /** The ACL rejects certmagic's rw_test_ storage self-check probe. */
    disable_storage_check?: boolean;
    /** Caddy 2.11.9 does not propagate disable_storage_check to automation policies. */
    disable_storage_clean?: boolean;
}

export interface CaddyServer {
    listen: string[];
    automatic_https?: { disable: boolean };
    tls_connection_policies?: Record<string, never>[];
    trusted_proxies?: CaddyTrustedProxies;
    routes: CaddyRoute[];
}

/** Caddy's static IP range source for server-level trusted_proxies. */
export interface CaddyTrustedProxies {
    source: "static";
    ranges: string[];
}

export interface CaddyRoute {
    match?: { host: string[] }[];
    handle: CaddyHandler[];
    terminal?: boolean;
}

export type CaddyHandler = CaddyReverseProxyHandler | CaddyStaticResponseHandler | CaddyHeadersHandler | CaddyInflightHandler;

export type CaddySelectionPolicy = { policy: "least_conn" | "round_robin" } | { policy: "weighted_round_robin"; weights: number[] };

export interface CaddyTransportConfig {
    protocol: "impila_peer";
    route: string;
}

export interface CaddyReverseProxyHandler {
    handler: "reverse_proxy";
    upstreams: { dial: string }[];
    load_balancing: { selection_policy: CaddySelectionPolicy };
    transport?: CaddyTransportConfig;
    health_checks?: CaddyHealthChecks;
}

export interface CaddyHealthChecks {
    active: {
        uri: string;
        interval: number;
        timeout: number;
        fails: number;
        passes: number;
        follow_redirects: boolean;
        headers?: { Host: string[] };
    };
    passive: {
        fail_duration: number;
        max_fails: number;
        unhealthy_status: number[];
    };
}

export interface CaddyStaticResponseHandler {
    handler: "static_response";
    status_code: number;
    headers?: { Location: string[] };
}

export interface CaddyHeadersHandler {
    handler: "headers";
    response: { set: Record<string, string[]> };
}

/** Pass-through request counter used for gateway-aware drain waits. */
export interface CaddyInflightHandler {
    handler: "impila_inflight";
    route_id: string;
}

export interface CaddyImpilaPeer {
    node_id: string;
    identity_ed_public_key: string;
    credential: GatewayCredential;
    udp_host: string;
    udp_port: number;
    ws_url: string;
}

export interface CaddyImpilaRoute {
    id: string;
    listen: string;
    peers: string[];
}

export interface CaddyImpilaLimits {
    max_streams_per_peer: number;
    max_streams_per_route: number;
    connection_idle_ms: number;
    handshake_timeout_ms: number;
}

export interface CaddyImpilaApp {
    schema_version: typeof GATEWAY_CONFIG_SCHEMA_VERSION;
    node_id: string;
    credential: GatewayCredential;
    keys: { ed_private_key: string; x_private_key: string };
    data: { udp_listen: string; ws_listen: string };
    peers: CaddyImpilaPeer[];
    routes: CaddyImpilaRoute[];
    limits: CaddyImpilaLimits;
}

export interface CaddyTlsPolicy {
    subjects: string[];
    issuers: CaddyAcmeIssuer[];
}

export interface CaddyAcmeIssuer {
    module: "acme";
    ca?: string;
    trusted_roots_pem_files?: string[];
    challenges?: Partial<Record<"http" | "tls-alpn" | "dns", { disabled?: boolean }>>;
}

export const GATEWAY_ADMIN_LISTEN = "localhost:2019";

const NS_PER_MS = 1_000_000;
const ENTRY_WEIGHT_POLICY = "weighted_round_robin";

function sortHostnames(hostnames: string[]): string[] {
    return [...hostnames].sort((a, b) => a.localeCompare(b));
}

function buildHealthChecks(route: GatewayRoute): CaddyHealthChecks {
    const firstHostname = route.hostnames.length > 0 ? sortHostnames(route.hostnames)[0] : null;
    return {
        active: {
            uri: route.healthPath,
            interval: route.healthIntervalMs * NS_PER_MS,
            timeout: route.healthTimeoutMs * NS_PER_MS,
            fails: GATEWAY_HEALTH_FAILS,
            passes: GATEWAY_HEALTH_PASSES,
            follow_redirects: true,
            ...(firstHostname ? { headers: { Host: [firstHostname] } } : {}),
        },
        passive: {
            fail_duration: GATEWAY_PASSIVE_FAIL_DURATION_MS * NS_PER_MS,
            max_fails: GATEWAY_PASSIVE_MAX_FAILS,
            unhealthy_status: [...GATEWAY_PASSIVE_UNHEALTHY_STATUS],
        },
    };
}

function reverseProxyHandler(route: GatewayRoute, upstreams: string[]): CaddyHandler {
    const uniqueUpstreams = Array.from(new Set(upstreams.filter(Boolean))).sort((a, b) => a.localeCompare(b));
    if (uniqueUpstreams.length === 0) {
        return { handler: "static_response", status_code: 503 };
    }
    const handler: CaddyReverseProxyHandler = {
        handler: "reverse_proxy",
        upstreams: uniqueUpstreams.map((dial) => ({ dial })),
        load_balancing: { selection_policy: { policy: route.algorithm } },
    };
    if (route.healthChecks) {
        handler.health_checks = buildHealthChecks(route);
    }
    return handler;
}

function entryWeight(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(`Gateway entry ${label} must be a non-negative integer`);
    }
    return value;
}

function normalizeEntryPeers(entry: GatewayConfigEntry): GatewayConfigEntryPeer[] {
    if (!Array.isArray(entry.peers)) {
        throw new Error("Gateway entry peers must be an array");
    }
    const seen = new Set<string>();
    const peers: GatewayConfigEntryPeer[] = [];
    for (const peer of entry.peers) {
        if (typeof peer.nodeId !== "string" || peer.nodeId.length === 0) {
            throw new Error("Gateway entry peer node id is required");
        }
        if (seen.has(peer.nodeId)) {
            throw new Error(`Duplicate gateway entry peer: ${peer.nodeId}`);
        }
        seen.add(peer.nodeId);
        peers.push({ nodeId: peer.nodeId, weight: entryWeight(peer.weight, "peer weight") });
    }
    return peers.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
}

function entryReverseProxyHandler(route: GatewayRoute, entry: GatewayConfigEntry): CaddyHandler {
    const localWeight = entryWeight(entry.localWeight, "local weight");
    const peers = normalizeEntryPeers(entry);
    const upstreams: { dial: string }[] = [];
    const weights: number[] = [];
    if (localWeight > 0) {
        upstreams.push({ dial: "impila/local:0" });
        weights.push(localWeight);
    }
    for (const peer of peers) {
        if (peer.weight > 0) {
            upstreams.push({ dial: `impila/${peer.nodeId}:0` });
            weights.push(peer.weight);
        }
    }
    if (weights.length === 0) {
        return { handler: "static_response", status_code: 503 };
    }
    const handler: CaddyReverseProxyHandler = {
        handler: "reverse_proxy",
        upstreams,
        transport: { protocol: "impila_peer", route: route.id },
        load_balancing: { selection_policy: { policy: ENTRY_WEIGHT_POLICY, weights } },
    };
    if (route.healthChecks) {
        handler.health_checks = buildHealthChecks(route);
    }
    return handler;
}

function routeHandler(item: GatewayConfigRoute, route: GatewayRoute): CaddyHandler {
    return item.entry ? entryReverseProxyHandler(route, item.entry) : reverseProxyHandler(route, item.upstreams);
}

function inflightHandler(route: GatewayRoute): CaddyInflightHandler {
    return { handler: "impila_inflight", route_id: route.id };
}

function hstsHandler(): CaddyHeadersHandler {
    return {
        handler: "headers",
        response: { set: { [GATEWAY_HSTS_HEADER]: [GATEWAY_HSTS_VALUE] } },
    };
}

function hostRoute(hostnames: string[], handler: CaddyHandler, leadingHandlers: CaddyHandler[] = []): CaddyRoute {
    return {
        match: [{ host: hostnames }],
        handle: [...leadingHandlers, handler],
        terminal: true,
    };
}

function redirectRoute(hostnames: string[]): CaddyRoute {
    return hostRoute(hostnames, {
        handler: "static_response",
        status_code: 308,
        headers: { Location: ["https://{http.request.host}{http.request.uri}"] },
    });
}

function acmeIssuer(acme: GatewayConfigAcme | undefined, challenges: { disableHttp01: boolean; disableTlsAlpn: boolean }): CaddyAcmeIssuer {
    const issuer: CaddyAcmeIssuer = acme?.directory ? { module: "acme", ca: acme.directory } : { module: "acme" };
    if (acme?.trustedRootFile) {
        issuer.trusted_roots_pem_files = [acme.trustedRootFile];
    }
    const disabled: Partial<Record<"http" | "tls-alpn", { disabled?: boolean }>> = {};
    if (challenges.disableHttp01) {
        disabled["http"] = { disabled: true };
    }
    if (challenges.disableTlsAlpn) {
        disabled["tls-alpn"] = { disabled: true };
    }
    if (Object.keys(disabled).length > 0) {
        issuer.challenges = disabled;
    }
    return issuer;
}

function internalPortFor(index: number): number {
    const port = GATEWAY_INTERNAL_PORT_BASE + index;
    if (port > 65535) {
        throw new Error("Gateway internal listener port exceeds 65535");
    }
    if (port === GATEWAY_ADMIN_PORT) {
        throw new Error(`Gateway internal listener port ${port} collides with the Caddy admin port`);
    }
    return port;
}

function buildImpilaApp(impila: GatewayConfigImpila, entries: { item: GatewayConfigRoute; port: number }[]): CaddyImpilaApp {
    if (!impila.nodeId || !impila.credential || !impila.edPrivateKey || !impila.xPrivateKey) {
        throw new Error("Gateway Impila data plane context is incomplete");
    }
    if (!Number.isInteger(impila.dataUdpPort) || impila.dataUdpPort < 1 || impila.dataUdpPort > 65535) {
        throw new Error("Gateway data UDP port is not allocated");
    }
    if (!Number.isInteger(impila.dataWsPort) || impila.dataWsPort < 1 || impila.dataWsPort > 65535) {
        throw new Error("Gateway data WebSocket port is not allocated");
    }
    const peers: CaddyImpilaPeer[] = [];
    const candidates = [...impila.peers].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    for (const peer of candidates) {
        if (!peer.capabilities.includes(PEER_CAPABILITY_GATEWAY_DATA) && !peer.capabilities.includes(PEER_CAPABILITY_GATEWAY_DATA_WS)) {
            continue;
        }
        if (!peer.url) {
            continue;
        }
        let parsed: URL;
        try {
            parsed = new URL(peer.url);
        } catch {
            continue;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            continue;
        }
        const descriptor = parseGatewayPeerDescriptorShape(peer.descriptor);
        if (!descriptor) {
            continue;
        }
        const verified = verifyGatewayCredential(descriptor.credential, peer.edPublicKey, {
            expectedNodeId: peer.nodeId,
        });
        if (!verified.ok) {
            continue;
        }
        const hostname = parsed.hostname;
        const udpHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
        const wsProtocol = parsed.protocol === "https:" ? "wss" : "ws";
        peers.push({
            node_id: peer.nodeId,
            identity_ed_public_key: peer.edPublicKey,
            credential: descriptor.credential,
            udp_host: udpHost,
            udp_port: descriptor.udpPort,
            ws_url: `${wsProtocol}://${hostname}:${descriptor.wsPort}/peer-data`,
        });
    }
    const routes: CaddyImpilaRoute[] = entries
        .map(({ item, port }) => {
            const participants = new Set<string>();
            for (const peer of item.entry?.peers ?? []) {
                if (peer.nodeId !== impila.nodeId) {
                    participants.add(peer.nodeId);
                }
            }
            return {
                id: item.route.id,
                listen: `127.0.0.1:${port}`,
                peers: [...participants].sort((a, b) => a.localeCompare(b)),
            };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
    return {
        schema_version: GATEWAY_CONFIG_SCHEMA_VERSION,
        node_id: impila.nodeId,
        credential: impila.credential,
        keys: { ed_private_key: impila.edPrivateKey, x_private_key: impila.xPrivateKey },
        data: { udp_listen: `:${impila.dataUdpPort}`, ws_listen: `:${impila.dataWsPort}` },
        peers,
        routes,
        limits: { ...GATEWAY_DATA_DEFAULT_LIMITS },
    };
}

function resolveTrustedProxies(values: string[] | undefined): string[] {
    if (!values || values.length === 0) {
        return [];
    }
    if (!Array.isArray(values)) {
        throw new Error("Gateway trusted proxies must be an array");
    }
    const proxies: string[] = [];
    for (const value of values) {
        const normalized = normalizeGatewayTrustedProxy(value);
        if (!normalized) {
            throw new Error(`Invalid gateway trusted proxy: ${String(value)}`);
        }
        if (!proxies.includes(normalized)) {
            proxies.push(normalized);
        }
    }
    if (proxies.length > GATEWAY_MAX_TRUSTED_PROXIES) {
        throw new Error(`Too many gateway trusted proxies (at most ${GATEWAY_MAX_TRUSTED_PROXIES})`);
    }
    return proxies;
}

/**
 * Render the complete Caddy JSON config for the managed gateway. Pure and deterministic.
 * Routes with ``enabled === false`` are ignored. Throws on ingress collisions/invalid routes
 * so a broken config can never be written.
 */
export function renderGatewayConfig(input: GatewayConfigInput): CaddyJsonConfig {
    const { httpPort, httpsPort } = input;
    const enabled = input.routes.filter(({ route }) => route.enabled);
    const hstsEnabled = input.hstsEnabled ?? true;
    const trackInFlight = input.trackInFlight === true;
    const inflight = (route: GatewayRoute): CaddyHandler[] => (trackInFlight ? [inflightHandler(route)] : []);
    const trustedProxies = resolveTrustedProxies(input.trustedProxies);
    const trustedProxiesConfig: Pick<CaddyServer, "trusted_proxies"> =
        trustedProxies.length > 0 ? { trusted_proxies: { source: "static", ranges: trustedProxies } } : {};

    const seenHostnames = new Set<string>();
    const seenPorts = new Set<string>();
    const plainHttpHostRoutes: GatewayConfigRoute[] = [];
    const acmeRoutes: GatewayConfigRoute[] = [];
    const staticRoutes: GatewayConfigRoute[] = [];
    const acmeRedirectHostnames: string[] = [];
    const portRoutes: { listenPort: number; item: GatewayConfigRoute; route: GatewayRoute }[] = [];

    for (const item of enabled) {
        const { route } = item;
        // Backend routes only serve paired entry gateways through the internal
        // loopback listener; they never own a public listener or TLS automation.
        if (route.role === "backend") {
            continue;
        }
        if (route.ingressMode === "hostname") {
            if (route.hostnames.length === 0) {
                throw new Error(`Gateway route ${route.id} has no hostname`);
            }
            const normalizedHostnames: string[] = [];
            for (const raw of route.hostnames) {
                const hostname = normalizeGatewayHostname(raw);
                if (!hostname) {
                    throw new Error(`Invalid gateway hostname: ${raw}`);
                }
                if (seenHostnames.has(hostname)) {
                    throw new Error(`Duplicate gateway hostname: ${hostname}`);
                }
                seenHostnames.add(hostname);
                normalizedHostnames.push(hostname);
            }
            const normalizedItem: GatewayConfigRoute = {
                ...item,
                route: { ...route, hostnames: normalizedHostnames },
            };
            if (route.tlsMode === "acme") {
                acmeRoutes.push(normalizedItem);
                acmeRedirectHostnames.push(...normalizedHostnames);
            } else if (route.tlsMode === "static") {
                if (!isSafeGatewayStaticRouteId(route.id)) {
                    throw new Error(`Gateway route ${route.id} is not a valid static certificate file name`);
                }
                if (route.tlsCertRef !== null && route.tlsCertRef !== route.id) {
                    throw new Error(`Gateway route ${route.id} static certificate reference must match the route id`);
                }
                staticRoutes.push(normalizedItem);
                acmeRedirectHostnames.push(...normalizedHostnames);
            } else if (route.tlsMode === "none" || route.tlsMode === "external") {
                plainHttpHostRoutes.push(normalizedItem);
            } else {
                throw new Error(`Gateway TLS mode ${route.tlsMode} is not supported for hostname routes yet`);
            }
            continue;
        }
        if (route.ingressMode === "port") {
            if (route.listenPort === null) {
                throw new Error(`Gateway route ${route.id} has no listen port`);
            }
            if (route.listenPort === httpPort || route.listenPort === httpsPort) {
                throw new Error(`Gateway route ${route.id} listen port ${route.listenPort} collides with the shared listener`);
            }
            if (seenPorts.has(String(route.listenPort))) {
                throw new Error(`Duplicate gateway listen port: ${route.listenPort}`);
            }
            if (route.tlsMode !== "none" && route.tlsMode !== "external") {
                throw new Error(`Gateway TLS mode ${route.tlsMode} is not supported for port routes yet`);
            }
            seenPorts.add(String(route.listenPort));
            portRoutes.push({ listenPort: route.listenPort, item, route });
            continue;
        }
        throw new Error(`Unknown gateway ingress mode: ${String(route.ingressMode)}`);
    }

    const entryRoutes = enabled
        .filter((item) => item.entry !== undefined)
        .map((item) => ({ item, route: item.route }))
        .sort((a, b) => a.route.id.localeCompare(b.route.id));
    if (entryRoutes.length > 0 && !input.impila) {
        throw new Error("Gateway entry routes require the Impila gateway data plane configuration");
    }
    const internalEntries = entryRoutes.map((entry, index) => ({
        item: entry.item,
        route: entry.route,
        port: internalPortFor(index),
    }));

    const servers: Record<string, CaddyServer> = {};

    const httpRoutes: CaddyRoute[] = [];
    plainHttpHostRoutes
        .sort((a, b) => a.route.hostnames[0].localeCompare(b.route.hostnames[0]))
        .forEach((item) => {
            httpRoutes.push(hostRoute(sortHostnames(item.route.hostnames), routeHandler(item, item.route), inflight(item.route)));
        });
    for (const hostname of acmeRedirectHostnames.sort((a, b) => a.localeCompare(b))) {
        httpRoutes.push(redirectRoute([hostname]));
    }
    if (httpRoutes.length > 0) {
        servers[`http-${httpPort}`] = {
            listen: [`:${httpPort}`],
            automatic_https: { disable: true },
            ...trustedProxiesConfig,
            routes: httpRoutes,
        };
    }

    if (acmeRoutes.length > 0 || staticRoutes.length > 0) {
        const httpsRoutes = [...acmeRoutes, ...staticRoutes]
            .sort((a, b) => a.route.hostnames[0].localeCompare(b.route.hostnames[0]))
            .map((item) =>
                hostRoute(sortHostnames(item.route.hostnames), routeHandler(item, item.route), [
                    ...(hstsEnabled ? [hstsHandler()] : []),
                    ...inflight(item.route),
                ]),
            );
        servers[`https-${httpsPort}`] = {
            listen: [`:${httpsPort}`],
            ...trustedProxiesConfig,
            routes: httpsRoutes,
        };
    }

    for (const { listenPort, item, route } of portRoutes.sort((a, b) => a.listenPort - b.listenPort)) {
        servers[`port-${listenPort}`] = {
            listen: [`:${listenPort}`],
            automatic_https: { disable: true },
            ...trustedProxiesConfig,
            routes: [
                {
                    handle: [...inflight(route), routeHandler(item, route)],
                    terminal: true,
                },
            ],
        };
    }

    for (const { item, route, port } of internalEntries) {
        servers[`internal-${route.id}`] = {
            listen: [`127.0.0.1:${port}`],
            automatic_https: { disable: true },
            ...trustedProxiesConfig,
            routes: [
                {
                    handle: [...inflight(route), reverseProxyHandler(route, item.upstreams)],
                    terminal: true,
                },
            ],
        };
    }

    const config: CaddyJsonConfig = {
        admin: { listen: GATEWAY_ADMIN_LISTEN },
        apps: {
            http: { servers },
        },
    };

    const tlsConfig: CaddyTlsConfig = {};
    if (acmeRoutes.length > 0) {
        // HTTP-01 validation always reaches port 80; TLS-ALPN-01 reaches port 443.
        // Each challenge can only be advertised when the matching listener is bound.
        const httpChallenge = httpPort === 80;
        const tlsAlpnChallenge = httpsPort === 443 && input.acme?.disableTlsAlpn !== true;
        if (!httpChallenge && !tlsAlpnChallenge) {
            throw new Error("Managed ACME requires the gateway to listen on port 80 (HTTP-01) or port 443 with TLS-ALPN enabled");
        }
        const subjects = sortHostnames(acmeRoutes.flatMap((item) => item.route.hostnames));
        tlsConfig.automation = {
            policies: [
                {
                    subjects,
                    issuers: [
                        acmeIssuer(input.acme, {
                            disableHttp01: !httpChallenge,
                            disableTlsAlpn: !tlsAlpnChallenge,
                        }),
                    ],
                },
            ],
        };
    }
    if (staticRoutes.length > 0) {
        const loadFiles = [...staticRoutes]
            .sort((a, b) => a.route.id.localeCompare(b.route.id))
            .map((item) => ({
                certificate: `${GATEWAY_CONTAINER_STATIC_DIR}/${item.route.id}.crt`,
                key: `${GATEWAY_CONTAINER_STATIC_DIR}/${item.route.id}.key`,
            }));
        tlsConfig.certificates = { load_files: loadFiles };
    }
    if (input.storage) {
        // The namespace ACL rejects certmagic's rw_test_ storage self-check key.
        tlsConfig.disable_storage_check = true;
        // Caddy 2.11.9 does not propagate disable_storage_check to automation policies;
        // the storage maintenance (last_clean.json) must be disabled explicitly.
        tlsConfig.disable_storage_clean = true;
    }
    if (Object.keys(tlsConfig).length > 0) {
        config.apps.tls = tlsConfig;
    }

    if (input.storage) {
        if (!input.storage.apiUrl || !input.storage.token) {
            throw new Error("Gateway certificate store storage requires an API URL and token");
        }
        config.storage = {
            module: "impila_certstore",
            api_url: input.storage.apiUrl,
            token: input.storage.token,
            cache_dir: input.storage.cacheDir ?? GATEWAY_CERTSTORE_CACHE_DIR,
            request_timeout_ms: input.storage.requestTimeoutMs ?? GATEWAY_CERTSTORE_REQUEST_TIMEOUT_MS,
            lock_ttl_ms: input.storage.lockTtlMs ?? GATEWAY_CERTSTORE_LOCK_TTL_MS,
        };
    }

    if (entryRoutes.length > 0 && input.impila) {
        config.apps.impila = buildImpilaApp(
            input.impila,
            internalEntries.map(({ item, port }) => ({ item, port })),
        );
    }

    return config;
}

export function renderGatewayConfigJson(input: GatewayConfigInput): string {
    return JSON.stringify(renderGatewayConfig(input), null, 2) + "\n";
}
