import {
    GATEWAY_HEALTH_FAILS,
    GATEWAY_HEALTH_PASSES,
    GATEWAY_PASSIVE_FAIL_DURATION_MS,
    GATEWAY_PASSIVE_MAX_FAILS,
    GATEWAY_PASSIVE_UNHEALTHY_STATUS,
    normalizeGatewayHostname,
    type GatewayRoute,
} from "../../common/gateway";

/** One enabled route with the resolved upstream dial addresses (``ip:port``). */
export interface GatewayConfigRoute {
    route: GatewayRoute;
    upstreams: string[];
}

export interface GatewayConfigInput {
    httpPort: number;
    httpsPort: number;
    routes: GatewayConfigRoute[];
    acme?: GatewayConfigAcme;
}

export interface GatewayConfigAcme {
    directory: string | null;
    trustedRootFile: string | null;
    disableTlsAlpn: boolean;
}

export interface CaddyJsonConfig {
    admin: { listen: string };
    apps: {
        http: { servers: Record<string, CaddyServer> };
        tls?: { automation: { policies: CaddyTlsPolicy[] } };
    };
}

export interface CaddyServer {
    listen: string[];
    automatic_https?: { disable: boolean };
    tls_connection_policies?: Record<string, never>[];
    routes: CaddyRoute[];
}

export interface CaddyRoute {
    match?: { host: string[] }[];
    handle: CaddyHandler[];
    terminal?: boolean;
}

export type CaddyHandler = CaddyReverseProxyHandler | CaddyStaticResponseHandler;

export interface CaddyReverseProxyHandler {
    handler: "reverse_proxy";
    upstreams: { dial: string }[];
    load_balancing: { selection_policy: { policy: "least_conn" | "round_robin" } };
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
    headers: { Location: string[] };
}

export interface CaddyTlsPolicy {
    subjects: string[];
    issuers: CaddyAcmeIssuer[];
}

export interface CaddyAcmeIssuer {
    module: "acme";
    ca?: string;
    trusted_roots_pem_files?: string[];
    challenges?: { "tls-alpn"?: { disabled?: boolean } };
}

export const GATEWAY_ADMIN_LISTEN = "localhost:2019";

const NS_PER_MS = 1_000_000;

function sortHostnames(hostnames: string[]): string[] {
    return [...hostnames].sort((a, b) => a.localeCompare(b));
}

function reverseProxyHandler(route: GatewayRoute, upstreams: string[]): CaddyReverseProxyHandler {
    const uniqueUpstreams = Array.from(new Set(upstreams.filter(Boolean))).sort((a, b) => a.localeCompare(b));
    const firstHostname = route.hostnames.length > 0 ? sortHostnames(route.hostnames)[0] : null;
    const handler: CaddyReverseProxyHandler = {
        handler: "reverse_proxy",
        upstreams: uniqueUpstreams.map((dial) => ({ dial })),
        load_balancing: { selection_policy: { policy: route.algorithm } },
    };
    if (route.healthChecks) {
        handler.health_checks = {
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
    return handler;
}

function hostRoute(hostnames: string[], handler: CaddyHandler): CaddyRoute {
    return {
        match: [{ host: hostnames }],
        handle: [handler],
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

/**
 * Render the complete Caddy JSON config for the managed gateway. Pure and deterministic.
 * Routes with ``enabled === false`` are ignored. Throws on ingress collisions/invalid routes
 * so a broken config can never be written.
 */
function acmeIssuer(acme: GatewayConfigAcme | undefined): CaddyAcmeIssuer {
    if (!acme?.directory) {
        return { module: "acme" };
    }
    const issuer: CaddyAcmeIssuer = { module: "acme", ca: acme.directory };
    if (acme.trustedRootFile) {
        issuer.trusted_roots_pem_files = [acme.trustedRootFile];
    }
    if (acme.disableTlsAlpn) {
        issuer.challenges = { "tls-alpn": { disabled: true } };
    }
    return issuer;
}
export function renderGatewayConfig(input: GatewayConfigInput): CaddyJsonConfig {
    const { httpPort, httpsPort } = input;
    const enabled = input.routes.filter(({ route }) => route.enabled);

    const seenHostnames = new Set<string>();
    const seenPorts = new Set<string>();
    const plainHttpHostRoutes: GatewayConfigRoute[] = [];
    const acmeRoutes: GatewayConfigRoute[] = [];
    const acmeRedirectHostnames: string[] = [];
    const portRoutes: { listenPort: number; route: GatewayRoute; upstreams: string[] }[] = [];

    for (const item of enabled) {
        const { route } = item;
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
            portRoutes.push({ listenPort: route.listenPort, route, upstreams: item.upstreams });
            continue;
        }
        throw new Error(`Unknown gateway ingress mode: ${String(route.ingressMode)}`);
    }

    if (acmeRoutes.length > 0 && (httpPort !== 80 || httpsPort !== 443)) {
        throw new Error("Managed ACME requires the gateway to listen on ports 80 and 443");
    }

    const servers: Record<string, CaddyServer> = {};

    const httpRoutes: CaddyRoute[] = [];
    plainHttpHostRoutes
        .sort((a, b) => a.route.hostnames[0].localeCompare(b.route.hostnames[0]))
        .forEach(({ route, upstreams }) => {
            httpRoutes.push(hostRoute(sortHostnames(route.hostnames), reverseProxyHandler(route, upstreams)));
        });
    for (const hostname of acmeRedirectHostnames.sort((a, b) => a.localeCompare(b))) {
        httpRoutes.push(redirectRoute([hostname]));
    }
    if (httpRoutes.length > 0) {
        servers[`http-${httpPort}`] = {
            listen: [`:${httpPort}`],
            automatic_https: { disable: true },
            routes: httpRoutes,
        };
    }

    if (acmeRoutes.length > 0) {
        const httpsRoutes = acmeRoutes
            .sort((a, b) => a.route.hostnames[0].localeCompare(b.route.hostnames[0]))
            .map(({ route, upstreams }) => hostRoute(sortHostnames(route.hostnames), reverseProxyHandler(route, upstreams)));
        servers[`https-${httpsPort}`] = {
            listen: [`:${httpsPort}`],
            routes: httpsRoutes,
        };
    }

    for (const { listenPort, route, upstreams } of portRoutes.sort((a, b) => a.listenPort - b.listenPort)) {
        servers[`port-${listenPort}`] = {
            listen: [`:${listenPort}`],
            automatic_https: { disable: true },
            routes: [
                {
                    handle: [reverseProxyHandler(route, upstreams)],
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

    if (acmeRoutes.length > 0) {
        const subjects = sortHostnames(acmeRoutes.flatMap(({ route }) => route.hostnames));
        config.apps.tls = {
            automation: {
                policies: [{ subjects, issuers: [acmeIssuer(input.acme)] }],
            },
        };
    }

    return config;
}

export function renderGatewayConfigJson(input: GatewayConfigInput): string {
    return JSON.stringify(renderGatewayConfig(input), null, 2) + "\n";
}
