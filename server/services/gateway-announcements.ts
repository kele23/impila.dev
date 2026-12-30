import {
    GATEWAY_ANNOUNCE_EVENT,
    GATEWAY_MAX_ANNOUNCED_ROUTES,
    GATEWAY_MAX_HEALTHY_TARGETS,
    gatewayAnnouncementsAgree,
    gatewayIngressCompatible,
    parseGatewayAnnouncementSnapshot,
    parseGatewayRouteAnnouncement,
    type GatewayAnnouncementSnapshot,
    type GatewayIngressShape,
    type GatewayRemoteRoute,
    type GatewayRoute,
    type GatewayRouteAnnouncement,
    type GatewayRouteRole,
    type GatewayWarning,
} from "../../common/gateway";
import type { PeerRow } from "../db/repositories";
import { verifyGatewayPeerDescriptor } from "../peer/crypto";
import type { GatewayConfigEntry } from "./gateway-config";
import {
    parseStoredGatewayDescriptor,
    parseStoredPeerCapabilities,
    PEER_CAPABILITY_GATEWAY_CERTSTORE,
    PEER_CAPABILITY_GATEWAY,
    PEER_CAPABILITY_GATEWAY_DATA,
    type PeerService,
    type PeerStatus,
} from "./peers";
import { ValidationError } from "../util";

export { GATEWAY_ANNOUNCE_EVENT };

/** Capabilities a peer must advertise to take part in shared gateway routes. */
export const GATEWAY_PEER_CAPABILITIES = [PEER_CAPABILITY_GATEWAY, PEER_CAPABILITY_GATEWAY_DATA] as const;

/** ACME and static TLS routes need the peer's shared certificate store to be joined. */
function routeRequiresCertStore(tlsMode: unknown): boolean {
    return tlsMode === "acme" || tlsMode === "static";
}

export interface GatewayAnnouncementsOptions {
    nodeId: string;
    peers: Pick<PeerService, "list" | "get">;
    /** Online status lookup; defaults to treating known peers as online (tests). */
    statusOf?: (nodeId: string) => PeerStatus;
    now?: () => number;
    /** Targeted send to one peer (peerManager.call wrapper). */
    sendToPeer?: (nodeId: string, snapshot: GatewayAnnouncementSnapshot) => void;
    /** Fire-and-forget send to every ready peer (peerManager.broadcast wrapper). */
    broadcast?: (snapshot: GatewayAnnouncementSnapshot) => void;
    /** Called whenever stored peer announcements change (triggers reconcile). */
    onChange?: () => void;
}

export interface GatewayPeerGatewayStatus {
    online: boolean;
    capable: boolean;
    descriptorPresent: boolean;
    descriptorValid: boolean;
    eligible: boolean;
    missingCapabilities: string[];
    certstoreCapable: boolean;
}

export interface GatewayAnnouncementUpdateResult {
    accepted: number;
    stored: boolean;
    reason?: "peer-not-eligible" | "invalid-snapshot" | "endpoint-mismatch" | "unavailable";
}

/** Build the announcement for one local stack route (null for disabled or endpoint routes). */
export function buildLocalRouteAnnouncement(route: GatewayRoute, healthyTargets: number): GatewayRouteAnnouncement | null {
    if (route.kind !== "stack" || !route.enabled) {
        return null;
    }
    const targets = Number.isFinite(healthyTargets) ? Math.trunc(healthyTargets) : 0;
    return parseGatewayRouteAnnouncement({
        id: route.id,
        kind: route.kind,
        role: route.role,
        stack: route.stack,
        service: route.service,
        targetPort: route.targetPort,
        ingressMode: route.ingressMode,
        hostnames: route.hostnames,
        listenPort: route.listenPort,
        tlsMode: route.tlsMode,
        tlsCertRef: route.tlsCertRef,
        algorithm: route.algorithm,
        healthChecks: route.healthChecks,
        healthPath: route.healthPath,
        healthIntervalMs: route.healthIntervalMs,
        healthTimeoutMs: route.healthTimeoutMs,
        enabled: route.enabled,
        healthyTargets: Math.max(0, Math.min(GATEWAY_MAX_HEALTHY_TARGETS, targets)),
    });
}

function cloneSnapshot(snapshot: GatewayAnnouncementSnapshot): GatewayAnnouncementSnapshot {
    return {
        routes: snapshot.routes.map((route) => ({ ...route, hostnames: [...route.hostnames] })),
        ...(snapshot.endpoint ? { endpoint: snapshot.endpoint } : {}),
    };
}

function ingressOverlaps(a: GatewayIngressShape, b: GatewayIngressShape): boolean {
    if (a.ingressMode === "hostname" && b.ingressMode === "hostname") {
        return gatewayIngressCompatible(a, b);
    }
    if (a.ingressMode === "port" && b.ingressMode === "port") {
        return a.listenPort !== null && a.listenPort === b.listenPort;
    }
    return false;
}

function routeLabel(route: GatewayRoute): string {
    return route.kind === "endpoint" ? route.service : `${route.stack}/${route.service}`;
}

/**
 * Ephemeral gateway route announcements exchanged with paired nodes. Local
 * announcements are broadcast after a successful reconcile; each peer's
 * snapshot is replaced atomically and validated before it can affect entries.
 */
export class GatewayAnnouncements {
    private localSnapshot: GatewayAnnouncementSnapshot;
    private lastLocalJson: string;
    private readonly peerSnapshots = new Map<string, GatewayAnnouncementSnapshot>();

    constructor(private readonly options: GatewayAnnouncementsOptions) {
        this.localSnapshot = { routes: [], endpoint: options.nodeId };
        this.lastLocalJson = JSON.stringify(this.localSnapshot);
    }

    get nodeId(): string {
        return this.options.nodeId;
    }

    /** Replace the local snapshot and broadcast it when it changed. */
    setLocalSnapshot(snapshot: GatewayAnnouncementSnapshot): boolean {
        const next: GatewayAnnouncementSnapshot = cloneSnapshot({
            routes: snapshot.routes.slice(0, GATEWAY_MAX_ANNOUNCED_ROUTES),
            endpoint: this.options.nodeId,
        });
        const json = JSON.stringify(next);
        if (json === this.lastLocalJson) {
            return false;
        }
        this.localSnapshot = next;
        this.lastLocalJson = json;
        this.options.broadcast?.(cloneSnapshot(next));
        return true;
    }

    getLocalSnapshot(): GatewayAnnouncementSnapshot {
        return cloneSnapshot(this.localSnapshot);
    }

    /** Announce the current local snapshot to one peer (used on tunnel ready/info changes). */
    sendLocalToPeer(nodeId: string): void {
        this.options.sendToPeer?.(nodeId, cloneSnapshot(this.localSnapshot));
    }

    /** Announce the current local snapshot to every ready peer. */
    broadcastLocal(): void {
        this.options.broadcast?.(cloneSnapshot(this.localSnapshot));
    }

    /** Online status, capabilities and descriptor validity for one paired peer. */
    getPeerGatewayStatus(nodeId: string): GatewayPeerGatewayStatus {
        const row = this.options.peers.get(nodeId);
        if (!row) {
            return {
                online: false,
                capable: false,
                descriptorPresent: false,
                descriptorValid: false,
                eligible: false,
                missingCapabilities: [...GATEWAY_PEER_CAPABILITIES],
                certstoreCapable: false,
            };
        }
        return this.statusForRow(row);
    }

    private statusForRow(row: PeerRow): GatewayPeerGatewayStatus {
        const online = this.options.statusOf ? this.options.statusOf(row.node_id) === "online" : true;
        const capabilities = parseStoredPeerCapabilities(row.capabilities);
        const missingCapabilities = GATEWAY_PEER_CAPABILITIES.filter((capability) => !capabilities.includes(capability));
        const capable = missingCapabilities.length === 0;
        const certstoreCapable = capabilities.includes(PEER_CAPABILITY_GATEWAY_CERTSTORE);
        const raw = typeof row.gateway_data === "string" && row.gateway_data.trim().length > 0;
        let descriptorValid = false;
        if (raw) {
            const descriptor = parseStoredGatewayDescriptor(row.gateway_data);
            if (descriptor) {
                const verified = verifyGatewayPeerDescriptor(descriptor, {
                    expectedNodeId: row.node_id,
                    identityEdPublicKey: row.ed_public_key,
                    now: this.options.now ? this.options.now() : Date.now(),
                });
                descriptorValid = verified.ok;
            }
        }
        return {
            online,
            capable,
            descriptorPresent: raw,
            descriptorValid,
            eligible: online && capable && descriptorValid,
            missingCapabilities,
            certstoreCapable,
        };
    }

    /** Peers are eligible only when online, gateway-v1 + gateway-data-v1 capable and descriptor-verified. */
    isPeerEligible(nodeId: string): boolean {
        return this.getPeerGatewayStatus(nodeId).eligible;
    }

    /**
     * Validate and atomically store one peer's announcement snapshot. Online peers
     * that advertise gateway-v1 + gateway-data-v1 are accepted even before their
     * gateway descriptor arrives: entry derivation and join still require a valid
     * descriptor (checked on every derivation), so a later descriptor refresh
     * activates the stored snapshot. Offline/incapable peers, invalid payloads
     * and mismatched endpoints are ignored without changing the stored snapshot.
     */
    handlePeerSnapshot(peerNodeId: string, input: unknown): GatewayAnnouncementUpdateResult {
        const status = this.getPeerGatewayStatus(peerNodeId);
        if (!status.online || !status.capable) {
            return { accepted: 0, stored: false, reason: "peer-not-eligible" };
        }
        const snapshot = parseGatewayAnnouncementSnapshot(input);
        if (!snapshot) {
            return { accepted: 0, stored: false, reason: "invalid-snapshot" };
        }
        if (snapshot.endpoint !== undefined && snapshot.endpoint !== peerNodeId) {
            return { accepted: 0, stored: false, reason: "endpoint-mismatch" };
        }
        if (snapshot.routes.length === 0) {
            const existed = this.peerSnapshots.delete(peerNodeId);
            if (existed) {
                this.options.onChange?.();
            }
            return { accepted: 0, stored: true };
        }
        this.peerSnapshots.set(peerNodeId, cloneSnapshot({ routes: snapshot.routes, endpoint: peerNodeId }));
        this.options.onChange?.();
        return { accepted: snapshot.routes.length, stored: true };
    }

    /** Remove a peer's stored announcements (tunnel closed / peer became ineligible). */
    clearPeer(nodeId: string): boolean {
        const existed = this.peerSnapshots.delete(nodeId);
        if (existed) {
            this.options.onChange?.();
        }
        return existed;
    }

    getPeerSnapshot(nodeId: string): GatewayAnnouncementSnapshot | undefined {
        const snapshot = this.peerSnapshots.get(nodeId);
        return snapshot ? cloneSnapshot(snapshot) : undefined;
    }

    /** Eligible, enabled hostname announcements that match a local route's ingress. */
    private compatiblePeerAnnouncements(route: GatewayRoute): { peerNodeId: string; route: GatewayRouteAnnouncement }[] {
        if (route.kind !== "stack" || !route.enabled || route.ingressMode !== "hostname") {
            return [];
        }
        const expectedRole: GatewayRouteRole = route.role === "entry" ? "backend" : route.role === "backend" ? "entry" : "local";
        const matches: { peerNodeId: string; route: GatewayRouteAnnouncement }[] = [];
        for (const peerNodeId of Array.from(this.peerSnapshots.keys()).sort((a, b) => a.localeCompare(b))) {
            if (!this.isPeerEligible(peerNodeId)) {
                continue;
            }
            if (routeRequiresCertStore(route.tlsMode) && !this.getPeerGatewayStatus(peerNodeId).certstoreCapable) {
                continue;
            }
            const snapshot = this.peerSnapshots.get(peerNodeId);
            const announcement = snapshot?.routes.find((candidate) => candidate.id === route.id);
            if (
                !announcement ||
                !announcement.enabled ||
                announcement.role !== expectedRole ||
                announcement.ingressMode !== "hostname" ||
                !gatewayIngressCompatible(route, announcement)
            ) {
                continue;
            }
            matches.push({ peerNodeId, route: announcement });
        }
        return matches;
    }

    /**
     * Latest eligible backend announcement for a local entry route. Entry rows
     * mirror the backend publication settings; the backend stays the source of
     * truth and the entry row only keeps its local enabled flag.
     */
    entrySourceAnnouncement(route: GatewayRoute): GatewayRouteAnnouncement | undefined {
        if (route.kind !== "stack" || route.role !== "entry") {
            return undefined;
        }
        const matches: GatewayRouteAnnouncement[] = [];
        for (const peerNodeId of Array.from(this.peerSnapshots.keys()).sort((a, b) => a.localeCompare(b))) {
            if (!this.isPeerEligible(peerNodeId)) {
                continue;
            }
            const announcement = this.peerSnapshots.get(peerNodeId)?.routes.find((candidate) => candidate.id === route.id);
            if (
                !announcement ||
                announcement.role !== "backend" ||
                !announcement.enabled ||
                announcement.ingressMode !== "hostname" ||
                announcement.stack !== route.stack ||
                announcement.service !== route.service
            ) {
                continue;
            }
            if (routeRequiresCertStore(announcement.tlsMode) && !this.getPeerGatewayStatus(peerNodeId).certstoreCapable) {
                continue;
            }
            matches.push(announcement);
        }
        if (matches.length === 0) {
            return undefined;
        }
        const [first, ...rest] = matches;
        for (const candidate of rest) {
            if (!gatewayAnnouncementsAgree(first, candidate)) {
                return undefined;
            }
        }
        return first;
    }

    /** True when at least one eligible peer announces the same compatible hostname route. */
    isRouteShared(route: GatewayRoute): boolean {
        return this.compatiblePeerAnnouncements(route).length > 0;
    }

    /**
     * Healthy targets that remain available for the same route on other eligible
     * nodes while this node's targets are withdrawn. Local routes pair with peer
     * local announcements; backend routes pair with peer backend announcements
     * consumed by entry gateways. Port and endpoint routes stay node-local.
     */
    alternativeHealthyTargets(route: GatewayRoute): { healthyTargets: number; peers: string[] } {
        if (route.kind !== "stack" || !route.enabled || route.ingressMode !== "hostname") {
            return { healthyTargets: 0, peers: [] };
        }
        const matches: { peerNodeId: string; announcement: GatewayRouteAnnouncement }[] = [];
        if (route.role === "backend") {
            for (const peerNodeId of Array.from(this.peerSnapshots.keys()).sort((a, b) => a.localeCompare(b))) {
                if (!this.isPeerEligible(peerNodeId)) {
                    continue;
                }
                if (routeRequiresCertStore(route.tlsMode) && !this.getPeerGatewayStatus(peerNodeId).certstoreCapable) {
                    continue;
                }
                const announcement = this.peerSnapshots.get(peerNodeId)?.routes.find((candidate) => candidate.id === route.id);
                if (
                    !announcement ||
                    !announcement.enabled ||
                    announcement.role !== "backend" ||
                    announcement.ingressMode !== "hostname" ||
                    announcement.stack !== route.stack ||
                    announcement.service !== route.service ||
                    !gatewayIngressCompatible(route, announcement)
                ) {
                    continue;
                }
                matches.push({ peerNodeId, announcement });
            }
        } else {
            for (const match of this.compatiblePeerAnnouncements(route)) {
                matches.push({ peerNodeId: match.peerNodeId, announcement: match.route });
            }
        }
        let healthyTargets = 0;
        const peers = new Set<string>();
        for (const match of matches) {
            const count = Number.isFinite(match.announcement.healthyTargets)
                ? Math.max(0, Math.trunc(match.announcement.healthyTargets))
                : 0;
            if (count <= 0) {
                continue;
            }
            healthyTargets += count;
            peers.add(match.peerNodeId);
        }
        return { healthyTargets, peers: Array.from(peers).sort((a, b) => a.localeCompare(b)) };
    }

    /**
     * Derive entry participation for a local route: self weight plus every peer
     * announcing the same route id with the same hostname set. Port routes stay
     * local-only.
     */
    deriveEntry(route: GatewayRoute, localHealthyTargets: number): GatewayConfigEntry | undefined {
        const matches = this.compatiblePeerAnnouncements(route);
        if (matches.length === 0) {
            return undefined;
        }
        const localWeight = Number.isFinite(localHealthyTargets) && localHealthyTargets > 0 ? Math.trunc(localHealthyTargets) : 0;
        return {
            localWeight,
            peers: matches
                .map((match) => ({ nodeId: match.peerNodeId, weight: match.route.healthyTargets }))
                .sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
        };
    }

    private analyzeRemoteRoutes(localRoutes: GatewayRoute[]): {
        routes: GatewayRemoteRoute[];
        warnings: GatewayWarning[];
    } {
        const localList = [...localRoutes].sort((a, b) => a.id.localeCompare(b.id));
        const localById = new Map(localList.map((route) => [route.id, route]));
        const entries: Array<{
            peerNodeId: string;
            peerName: string;
            status: GatewayPeerGatewayStatus;
            route: GatewayRouteAnnouncement;
        }> = [];
        for (const peerNodeId of Array.from(this.peerSnapshots.keys()).sort((a, b) => a.localeCompare(b))) {
            const snapshot = this.peerSnapshots.get(peerNodeId);
            if (!snapshot) {
                continue;
            }
            const row = this.options.peers.get(peerNodeId);
            const peerName = row?.name ?? peerNodeId;
            const status = row ? this.statusForRow(row) : this.getPeerGatewayStatus(peerNodeId);
            for (const route of snapshot.routes) {
                entries.push({ peerNodeId, peerName, status, route });
            }
        }
        const remoteRoutes: GatewayRemoteRoute[] = [];
        const warnings: GatewayWarning[] = [];
        for (const entry of entries) {
            const { route, peerNodeId, peerName, status } = entry;
            const localSameId = localById.get(route.id);
            let conflict = false;
            let idConflict = false;
            let ingressConflict = false;
            const reasons: string[] = [];
            if (localSameId) {
                if (
                    route.ingressMode !== "hostname" ||
                    localSameId.ingressMode !== "hostname" ||
                    !gatewayIngressCompatible(localSameId, route)
                ) {
                    conflict = true;
                    idConflict = true;
                    reasons.push(
                        `Route id ${route.id} on peer "${peerName}" uses different ingress than local route ${routeLabel(localSameId)}`,
                    );
                }
            }
            for (const other of localList) {
                if (other.id === route.id) {
                    continue;
                }
                if (ingressOverlaps(other, route)) {
                    conflict = true;
                    ingressConflict = true;
                    reasons.push(`Ingress is already used by local route ${routeLabel(other)}`);
                }
            }
            for (const other of entries) {
                if (other === entry) {
                    continue;
                }
                if (other.route.id === route.id) {
                    if (!gatewayAnnouncementsAgree(other.route, route)) {
                        conflict = true;
                        idConflict = true;
                        reasons.push(`Peer announcements for route id ${route.id} disagree`);
                    }
                } else if (ingressOverlaps(other.route, route)) {
                    conflict = true;
                    ingressConflict = true;
                    reasons.push(`Ingress is also announced by route ${other.route.id} on "${other.peerName}"`);
                }
            }
            const hasLocalRow = localSameId !== undefined;
            const eligible = status.eligible && (!routeRequiresCertStore(route.tlsMode) || status.certstoreCapable);
            const joinable = eligible && route.enabled && route.ingressMode === "hostname" && !conflict && !hasLocalRow;
            const conflictReason = reasons.length > 0 ? Array.from(new Set(reasons)).join("; ") : null;
            remoteRoutes.push({
                ...route,
                peerNodeId,
                peerName,
                peerOnline: status.online,
                eligible,
                conflict,
                conflictReason,
                hasLocalRow,
                joinable,
            });
            if (conflict) {
                const code = idConflict && !ingressConflict ? "route-id-conflict" : "route-ingress-conflict";
                warnings.push({
                    code,
                    message: conflictReason ?? `Route ${route.id} conflicts with another route`,
                    peerNodeId,
                    routeId: route.id,
                });
            }
        }
        remoteRoutes.sort((a, b) => a.id.localeCompare(b.id) || a.peerNodeId.localeCompare(b.peerNodeId));
        return { routes: remoteRoutes, warnings };
    }

    /** Announced routes from peers, enriched with peer info and conflict/eligible flags. */
    getRemoteRoutes(localRoutes: GatewayRoute[]): GatewayRemoteRoute[] {
        return this.analyzeRemoteRoutes(localRoutes).routes;
    }

    /** Capability, descriptor and ingress conflict warnings for the overview. */
    getWarnings(localRoutes: GatewayRoute[]): GatewayWarning[] {
        const warnings: GatewayWarning[] = [];
        const rows = [...this.options.peers.list()].sort((a, b) => a.node_id.localeCompare(b.node_id));
        for (const row of rows) {
            const status = this.statusForRow(row);
            if (status.missingCapabilities.length > 0) {
                warnings.push({
                    code: "peer-missing-capability",
                    message: `Peer "${row.name}" does not advertise ${status.missingCapabilities.join(", ")}; shared routes will not include it`,
                    peerNodeId: row.node_id,
                });
                continue;
            }
            if (!status.descriptorPresent) {
                warnings.push({
                    code: "peer-missing-descriptor",
                    message: `Peer "${row.name}" has no gateway data plane descriptor; shared routes will not include it`,
                    peerNodeId: row.node_id,
                });
                continue;
            }
            if (!status.descriptorValid) {
                warnings.push({
                    code: "peer-invalid-descriptor",
                    message: `Peer "${row.name}" advertises an invalid or expired gateway descriptor`,
                    peerNodeId: row.node_id,
                });
            }
            if (!status.certstoreCapable) {
                const needsCertStore =
                    localRoutes.some(
                        (route) =>
                            route.enabled &&
                            route.kind === "stack" &&
                            route.ingressMode === "hostname" &&
                            routeRequiresCertStore(route.tlsMode),
                    ) ||
                    Array.from(this.peerSnapshots.values()).some((snapshot) =>
                        snapshot.routes.some((route) => routeRequiresCertStore(route.tlsMode)),
                    );
                if (needsCertStore) {
                    warnings.push({
                        code: "peer-missing-certstore-capability",
                        message: `Peer "${row.name}" does not advertise gateway-certstore-v1; ACME/static shared routes will not include it`,
                        peerNodeId: row.node_id,
                    });
                }
            }
        }
        warnings.push(...this.analyzeRemoteRoutes(localRoutes).warnings);
        return warnings;
    }

    /**
     * Resolve the announcement a local route joins by id. Throws a ValidationError
     * when there is no eligible online announcement or the announcements disagree.
     */
    resolveJoinAnnouncement(joinRouteId: string, peerRole: GatewayRouteRole = "local"): GatewayRouteAnnouncement {
        const candidates: GatewayRouteAnnouncement[] = [];
        for (const peerNodeId of Array.from(this.peerSnapshots.keys()).sort((a, b) => a.localeCompare(b))) {
            if (!this.isPeerEligible(peerNodeId)) {
                continue;
            }
            const announcement = this.peerSnapshots.get(peerNodeId)?.routes.find((route) => route.id === joinRouteId);
            if (!announcement || !announcement.enabled || announcement.role !== peerRole) {
                continue;
            }
            if (routeRequiresCertStore(announcement.tlsMode) && !this.getPeerGatewayStatus(peerNodeId).certstoreCapable) {
                continue;
            }
            candidates.push(announcement);
        }
        if (candidates.length === 0) {
            throw new ValidationError(`No online peer announces gateway route ${joinRouteId} as ${peerRole}`);
        }
        const [first, ...rest] = candidates;
        for (const candidate of rest) {
            if (!gatewayAnnouncementsAgree(first, candidate)) {
                throw new ValidationError(`Peer announcements for gateway route ${joinRouteId} disagree`);
            }
        }
        return first;
    }
}
