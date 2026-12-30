import type {
    GatewayAlgorithm,
    GatewayIngressMode,
    GatewayOverview,
    GatewayRoute,
    GatewayRouteInput,
    GatewaySettings,
    GatewayStaticCertificateInput,
    GatewayStatus,
    GatewayTlsMode,
} from "../../../common/gateway";
import { agentAck } from "./socket";
import type { BaseRes } from "./types";

export interface GatewayStatusRes extends BaseRes {
    status?: GatewayStatus;
}

export interface SaveGatewayRouteRes extends BaseRes {
    route?: GatewayRoute;
    status?: GatewayStatus;
}

export interface DeleteGatewayRouteRes extends BaseRes {
    route?: GatewayRoute;
    status?: GatewayStatus;
}

export interface GatewayOverviewRes extends BaseRes {
    overview?: GatewayOverview;
}

export interface SaveGatewayEndpointRouteRes extends BaseRes {
    route?: GatewayRoute;
    overview?: GatewayOverview;
}

export interface DeleteGatewayEndpointRouteRes extends BaseRes {
    route?: GatewayRoute;
    overview?: GatewayOverview;
}

export interface SaveGatewaySettingsRes extends BaseRes {
    settings?: GatewaySettings;
    overview?: GatewayOverview;
}

/** Full create payload for a node-wide endpoint route. */
export interface GatewayEndpointRouteInput {
    id?: string;
    name: string;
    upstreams: string[];
    ingressMode: GatewayIngressMode;
    hostnames?: string[];
    listenPort?: number | null;
    healthPath?: string;
    healthIntervalMs?: number;
    healthTimeoutMs?: number;
    healthChecks?: boolean;
    algorithm?: GatewayAlgorithm;
    tlsMode?: GatewayTlsMode;
    /** BYO certificate upload for hostname routes with tlsMode "static". */
    staticCertificate?: GatewayStaticCertificateInput;
    enabled?: boolean;
}

/** Partial update payload accepted by saveGatewayEndpointRoute for an existing route. */
export type GatewayEndpointRouteUpdateInput = { id: string } & Partial<Omit<GatewayEndpointRouteInput, "id">>;

/** Full create payload or a partial update carrying the route id. */
export type GatewayEndpointRouteSaveInput = GatewayEndpointRouteInput | GatewayEndpointRouteUpdateInput;

/** Editable fields accepted by saveGatewaySettings; ports are allocated by the server. */
export interface GatewaySettingsPatch {
    enabled?: boolean;
    image?: string;
    acmeDirectory?: string | null;
    acmeTrustedRootPem?: string | null;
    acmeDisableTlsAlpn?: boolean;
    dnsServers?: string[];
    hstsEnabled?: boolean;
    trustedProxies?: string[];
}

/** Partial update payload accepted by saveGatewayRoute for an existing route. */
export type GatewayRouteUpdateInput = { id: string } & Partial<GatewayRouteInput>;

/** Payload used to join an announced peer route: ingress is adopted from the announcement. */
export interface GatewayJoinRouteSaveInput {
    joinRouteId: string;
    /** "entry" publishes a remote backend service; omit or "local" joins a shared local route. */
    role?: "local" | "entry";
    stack: string;
    service: string;
    targetPort: number;
    enabled?: boolean;
}

/** Full create payload, a partial update carrying the route id, or a join payload. */
export type GatewayRouteSaveInput = GatewayRouteInput | GatewayRouteUpdateInput | GatewayJoinRouteSaveInput;

export function getGatewayStatus(stack: string, endpoint = ""): Promise<GatewayStatusRes> {
    return agentAck<GatewayStatusRes>(endpoint, "getGatewayStatus", stack);
}

export function saveGatewayRoute(stack: string, input: GatewayRouteSaveInput, endpoint = ""): Promise<SaveGatewayRouteRes> {
    return agentAck<SaveGatewayRouteRes>(endpoint, "saveGatewayRoute", stack, input);
}

export function deleteGatewayRoute(stack: string, id: string, endpoint = ""): Promise<DeleteGatewayRouteRes> {
    return agentAck<DeleteGatewayRouteRes>(endpoint, "deleteGatewayRoute", stack, id);
}

/** Read the node-wide gateway state: settings, stack status and all routes. */
export function getGatewayOverview(endpoint = ""): Promise<GatewayOverviewRes> {
    return agentAck<GatewayOverviewRes>(endpoint, "getGatewayOverview");
}

export function saveGatewayEndpointRoute(input: GatewayEndpointRouteSaveInput, endpoint = ""): Promise<SaveGatewayEndpointRouteRes> {
    return agentAck<SaveGatewayEndpointRouteRes>(endpoint, "saveGatewayEndpointRoute", input);
}

export function deleteGatewayEndpointRoute(id: string, endpoint = ""): Promise<DeleteGatewayEndpointRouteRes> {
    return agentAck<DeleteGatewayEndpointRouteRes>(endpoint, "deleteGatewayEndpointRoute", id);
}

export function saveGatewaySettings(patch: GatewaySettingsPatch, endpoint = ""): Promise<SaveGatewaySettingsRes> {
    return agentAck<SaveGatewaySettingsRes>(endpoint, "saveGatewaySettings", patch);
}
