import type {
    GatewayAlgorithm,
    GatewayCertificate,
    GatewayIngressMode,
    GatewayOverview,
    GatewayRouteKind,
    GatewayRouteRole,
    GatewayRouteStatus,
    GatewayTarget,
    GatewayTargetHealth,
    GatewayTlsMode,
} from "../../../common/gateway";

/** Gateway state of one node (local or paired) in the cluster view. */
export interface GatewayClusterNode {
    endpoint: string;
    name: string;
    isLocal: boolean;
    online: boolean;
    overview: GatewayOverview | null;
    error: string;
}

/** Merge certificates reported by several nodes, deduplicating by identity and joining holders. */
export function mergeGatewayCertificates(nodes: readonly GatewayClusterNode[]): GatewayCertificate[] {
    const map = new Map<string, GatewayCertificate>();
    for (const node of nodes) {
        for (const cert of node.overview?.certificates ?? []) {
            const key = [cert.hostnames.slice().sort().join(","), cert.issuer, cert.notBefore, cert.notAfter, cert.source].join("|");
            const existing = map.get(key);
            if (existing) {
                existing.holders = Array.from(new Set([...existing.holders, ...cert.holders]));
                existing.shared = existing.holders.length > 1;
            } else {
                map.set(key, { ...cert, hostnames: [...cert.hostnames], holders: [...cert.holders] });
            }
        }
    }
    return Array.from(map.values());
}

export interface GatewayPublicationRoute {
    endpoint: string;
    nodeName: string;
    isLocal: boolean;
    role: GatewayRouteRole;
    route: GatewayRouteStatus;
}

export interface GatewayPublicationTarget {
    endpoint: string;
    nodeName: string;
    target: GatewayTarget;
}

/** One logical publication, merged across every node that exposes or hosts it. */
export interface GatewayPublication {
    id: string;
    kind: GatewayRouteKind;
    stack: string;
    service: string;
    label: string;
    hostnames: string[];
    ingressMode: GatewayIngressMode;
    listenPort: number | null;
    tlsMode: GatewayTlsMode;
    algorithm: GatewayAlgorithm;
    healthChecks: boolean;
    healthPath: string;
    healthIntervalMs: number;
    healthTimeoutMs: number;
    enabled: boolean;
    customUpstreams: string[];
    routes: GatewayPublicationRoute[];
    /** Nodes that publish the ingress publicly (role local or entry). */
    entryNodes: GatewayPublicationRoute[];
    /** Nodes that host the service and its targets (role local or backend). */
    backendNodes: GatewayPublicationRoute[];
    targets: GatewayPublicationTarget[];
    targetCount: number;
    healthyCount: number;
    applied: boolean;
    error: string | null;
}

/** Node that owns the editable fields of a publication (backend preferred). */
export function publicationEditorRoute(pub: GatewayPublication): GatewayPublicationRoute | null {
    if (pub.kind === "endpoint") {
        return pub.routes[0] ?? null;
    }
    return (
        pub.routes.find((item) => item.role === "backend") ??
        pub.routes.find((item) => item.role === "local") ??
        pub.routes.find((item) => item.role === "entry") ??
        pub.routes[0] ??
        null
    );
}

/** Node that hosts the compose service of a stack publication. */
export function publicationBackendNode(pub: GatewayPublication): GatewayPublicationRoute | null {
    if (pub.kind !== "stack") {
        return null;
    }
    return pub.routes.find((item) => item.role === "backend") ?? pub.routes.find((item) => item.role === "local") ?? null;
}

/** True when the publication is served through at least one entry node. */
export function publicationIsPublished(pub: GatewayPublication): boolean {
    return pub.kind === "endpoint" || pub.entryNodes.length > 0;
}

function routeLabel(route: Pick<GatewayRouteStatus, "kind" | "stack" | "service">): string {
    return route.kind === "endpoint" ? route.service : route.stack + "/" + route.service;
}

function publicationOrder(pub: GatewayPublication): string {
    return pub.hostnames[0] ?? pub.listenPort?.toString() ?? pub.label;
}

/** Merge per-node overviews into logical publications keyed by route id. */
export function buildGatewayPublications(nodes: readonly GatewayClusterNode[]): GatewayPublication[] {
    const grouped = new Map<string, GatewayPublicationRoute[]>();
    for (const node of nodes) {
        for (const route of node.overview?.routes ?? []) {
            const item: GatewayPublicationRoute = {
                endpoint: node.endpoint,
                nodeName: node.name,
                isLocal: node.isLocal,
                role: route.role,
                route,
            };
            const existing = grouped.get(route.id);
            if (existing) {
                existing.push(item);
            } else {
                grouped.set(route.id, [item]);
            }
        }
    }
    const publications: GatewayPublication[] = [];
    for (const [id, routes] of grouped) {
        const sorted = [...routes].sort((a, b) => {
            const roleOrder: Record<GatewayRouteRole, number> = { entry: 0, backend: 1, local: 2 };
            return roleOrder[a.role] - roleOrder[b.role] || a.nodeName.localeCompare(b.nodeName);
        });
        const first = sorted[0];
        const base = first.route;
        const entryNodes = sorted.filter((item) => item.route.kind === "endpoint" || item.role === "entry" || item.role === "local");
        const backendNodes = base.kind === "stack" ? sorted.filter((item) => item.role === "backend" || item.role === "local") : [];
        const hostnames = Array.from(new Set(sorted.flatMap((item) => item.route.hostnames))).sort((a, b) => a.localeCompare(b));
        const targets: GatewayPublicationTarget[] = [];
        for (const item of sorted) {
            for (const target of item.route.targets ?? []) {
                targets.push({ endpoint: item.endpoint, nodeName: item.nodeName, target });
            }
        }
        const errors = Array.from(new Set(sorted.map((item) => item.route.error).filter((value): value is string => Boolean(value))));
        const enabled =
            base.kind === "endpoint"
                ? base.enabled
                : entryNodes.length > 0
                  ? entryNodes.every((item) => item.route.enabled) && backendNodes.every((item) => item.route.enabled)
                  : backendNodes.every((item) => item.route.enabled);
        publications.push({
            id,
            kind: base.kind,
            stack: base.stack,
            service: base.service,
            label: routeLabel(base),
            hostnames,
            ingressMode: base.ingressMode,
            listenPort: base.listenPort,
            tlsMode: base.tlsMode,
            algorithm: base.algorithm,
            healthChecks: base.healthChecks,
            healthPath: base.healthPath,
            healthIntervalMs: base.healthIntervalMs,
            healthTimeoutMs: base.healthTimeoutMs,
            enabled,
            customUpstreams: base.kind === "endpoint" ? [...base.upstreams] : [],
            routes: sorted,
            entryNodes,
            backendNodes,
            targets,
            targetCount: targets.length,
            healthyCount: targets.filter((item) => item.target.health === "healthy").length,
            applied: (base.kind === "endpoint" ? sorted : entryNodes.length > 0 ? entryNodes : backendNodes).every(
                (item) => item.route.applied,
            ),
            error: errors.length > 0 ? errors.join("; ") : null,
        });
    }
    return publications.sort((a, b) => {
        return publicationOrder(a).localeCompare(publicationOrder(b)) || a.label.localeCompare(b.label);
    });
}

/** Publications that target one stack, grouped for the read-only stack view. */
export function publicationsForStack(publications: readonly GatewayPublication[], stack: string): GatewayPublication[] {
    return publications.filter((pub) => pub.kind === "stack" && pub.stack === stack);
}

export function healthTone(health: GatewayTargetHealth): "ok" | "err" | "neutral" {
    if (health === "healthy") {
        return "ok";
    }
    if (health === "unhealthy") {
        return "err";
    }
    return "neutral";
}
