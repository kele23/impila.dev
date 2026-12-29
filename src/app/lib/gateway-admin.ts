import {
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_DEFAULT_TLS_MODE,
    isGatewayAlgorithm,
    normalizeGatewayUpstreams,
} from "../../../common/gateway";
import type { GatewayAlgorithm, GatewayIngressMode, GatewayRoute, GatewaySettings, GatewayTlsMode } from "../../../common/gateway";
import type { GatewayEndpointRouteInput, GatewaySettingsPatch } from "./gateway";
import { formatGatewayHostnamesForEdit, msToSeconds, parseGatewayHostnameInput, secondsToMs } from "./gateway-form";

/** TLS modes offered for endpoint routes (static certificates are not supported yet). */
export type GatewayEndpointTlsMode = "none" | "external" | "acme";

/** Raw values held by the endpoint route create/edit form. Numbers are kept as input strings. */
export interface GatewayEndpointRouteFormState {
    name: string;
    enabled: boolean;
    ingressMode: GatewayIngressMode;
    hostnamesInput: string;
    listenPort: string;
    upstreamsInput: string;
    healthChecks: boolean;
    healthPath: string;
    healthIntervalSeconds: string;
    healthTimeoutSeconds: string;
    algorithm: GatewayAlgorithm;
    tlsMode: GatewayEndpointTlsMode;
}

export interface GatewayEndpointRouteFormContext {
    id?: string | null;
}

export interface GatewaySettingsFormState {
    enabled: boolean;
    image: string;
    acmeDirectory: string;
    acmeTrustedRootPem: string;
    acmeDisableTlsAlpn: boolean;
    dnsServersInput: string;
}

export interface GatewayDnsParseResult {
    servers: string[];
    invalid: string[];
}

export interface GatewayUpstreamParseResult {
    upstreams: string[];
    invalid: string[];
}

const DEFAULT_ENDPOINT_TLS_MODE: GatewayEndpointTlsMode = GATEWAY_DEFAULT_TLS_MODE === "static" ? "none" : GATEWAY_DEFAULT_TLS_MODE;

function finitePositive(value: number, fallback: number): number {
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Default state for a new endpoint route. */
export function defaultGatewayEndpointRouteFormState(): GatewayEndpointRouteFormState {
    return {
        name: "",
        enabled: true,
        ingressMode: "hostname",
        hostnamesInput: "",
        listenPort: "",
        upstreamsInput: "",
        healthChecks: true,
        healthPath: GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalSeconds: String(msToSeconds(GATEWAY_DEFAULT_HEALTH_INTERVAL_MS)),
        healthTimeoutSeconds: String(msToSeconds(GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS)),
        algorithm: GATEWAY_DEFAULT_ALGORITHM,
        tlsMode: DEFAULT_ENDPOINT_TLS_MODE,
    };
}

/** Map a stored TLS mode to one offered by the endpoint form (static is not supported). */
export function endpointTlsModeFromRoute(mode: GatewayTlsMode): GatewayEndpointTlsMode {
    return mode === "static" ? "none" : mode;
}

/** Build the endpoint form state from an existing route. */
export function gatewayEndpointRouteFormStateFromRoute(
    route: Pick<
        GatewayRoute,
        | "service"
        | "enabled"
        | "ingressMode"
        | "hostnames"
        | "listenPort"
        | "upstreams"
        | "healthChecks"
        | "healthPath"
        | "healthIntervalMs"
        | "healthTimeoutMs"
        | "algorithm"
        | "tlsMode"
    >,
): GatewayEndpointRouteFormState {
    let tlsMode = endpointTlsModeFromRoute(route.tlsMode);
    if (route.ingressMode === "port" && tlsMode === "acme") {
        tlsMode = "none";
    }
    const listenPort =
        route.ingressMode === "port" && route.listenPort !== null && route.listenPort !== undefined ? String(route.listenPort) : "";
    return {
        name: route.service,
        enabled: route.enabled,
        ingressMode: route.ingressMode,
        hostnamesInput: formatGatewayHostnamesForEdit(route.hostnames),
        listenPort,
        upstreamsInput: formatGatewayUpstreamsForEdit(route.upstreams),
        healthChecks: route.healthChecks !== false,
        healthPath: route.healthPath || GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalSeconds: String(msToSeconds(finitePositive(route.healthIntervalMs, GATEWAY_DEFAULT_HEALTH_INTERVAL_MS))),
        healthTimeoutSeconds: String(msToSeconds(finitePositive(route.healthTimeoutMs, GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS))),
        algorithm: isGatewayAlgorithm(route.algorithm) ? route.algorithm : GATEWAY_DEFAULT_ALGORITHM,
        tlsMode,
    };
}

/** Render stored hostnames/upstreams for a newline-separated editing field. */
export function formatGatewayUpstreamsForEdit(values: readonly string[] | null | undefined): string {
    return (values ?? [])
        .map((value) => String(value).trim())
        .filter((value) => value.length > 0)
        .join("\n");
}

/**
 * Split newline or comma separated upstream input, canonicalize every address and
 * collect entries that are not valid host:port dial addresses.
 */
export function parseGatewayUpstreamInput(value: string): GatewayUpstreamParseResult {
    const entries = String(value ?? "")
        .split(/[\n\r,]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    return normalizeGatewayUpstreams(entries);
}

function formNumber(value: string | number): number {
    const text = String(value ?? "").trim();
    return text === "" ? Number.NaN : Number(text);
}

/** Build the saveGatewayEndpointRoute create/update payload from the form state. */
export function buildGatewayEndpointRouteInput(
    state: GatewayEndpointRouteFormState,
    context: GatewayEndpointRouteFormContext = {},
): GatewayEndpointRouteInput {
    const hostnames = state.ingressMode === "hostname" ? parseGatewayHostnameInput(state.hostnamesInput) : [];
    const { upstreams } = parseGatewayUpstreamInput(state.upstreamsInput);
    const input: GatewayEndpointRouteInput = {
        name: state.name.trim(),
        enabled: state.enabled,
        upstreams,
        healthChecks: state.healthChecks,
        ingressMode: state.ingressMode,
        hostnames,
        healthPath: state.healthPath.trim() || GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalMs: secondsToMs(formNumber(state.healthIntervalSeconds)),
        healthTimeoutMs: secondsToMs(formNumber(state.healthTimeoutSeconds)),
        algorithm: state.algorithm,
        tlsMode: state.tlsMode,
        listenPort: null,
    };
    if (context.id) {
        input.id = context.id;
    }
    if (state.ingressMode === "port") {
        const listenPort = formNumber(state.listenPort);
        if (Number.isInteger(listenPort) && listenPort >= 1 && listenPort <= 65535) {
            input.listenPort = listenPort;
        }
    }
    return input;
}

function isGatewayIpv4(value: string): boolean {
    const parts = value.split(".");
    return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function isGatewayIpv6(value: string): boolean {
    if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) {
        return false;
    }
    try {
        return new URL("http://[" + value + "]").hostname.length > 0;
    } catch {
        return false;
    }
}

/** Return true when the value is a plain IPv4 or IPv6 address accepted as a DNS resolver. */
export function isGatewayDnsServer(value: string): boolean {
    const raw = String(value ?? "").trim();
    return isGatewayIpv4(raw) || isGatewayIpv6(raw);
}

/** Render stored DNS servers for a newline-separated editing field. */
export function formatGatewayDnsServersForEdit(servers: readonly string[] | null | undefined): string {
    return (servers ?? [])
        .map((server) => String(server).trim())
        .filter((server) => server.length > 0)
        .join("\n");
}

/** Split newline or comma separated DNS server input into valid IP addresses and invalid entries. */
export function parseGatewayDnsServersInput(value: string): GatewayDnsParseResult {
    const servers: string[] = [];
    const invalid: string[] = [];
    const seen = new Set<string>();
    for (const raw of String(value ?? "").split(/[\n\r,]+/)) {
        const entry = raw.trim();
        if (entry === "" || seen.has(entry)) {
            continue;
        }
        seen.add(entry);
        if (isGatewayDnsServer(entry)) {
            servers.push(entry);
        } else {
            invalid.push(entry);
        }
    }
    return { servers, invalid };
}

/** An empty ACME directory means "use the public default"; otherwise it must be an HTTPS URL. */
export function isValidGatewayAcmeDirectoryUrl(value: string): boolean {
    const raw = String(value ?? "").trim();
    if (raw === "") {
        return true;
    }
    if (/\s/.test(raw)) {
        return false;
    }
    try {
        const url = new URL(raw);
        return url.protocol === "https:" && url.hostname.length > 0;
    } catch {
        return false;
    }
}

/** A gateway image reference must be non-empty. */
export function isValidGatewayImage(value: string): boolean {
    return String(value ?? "").trim().length > 0;
}

/** Build the settings form state from the overview settings (or defaults when unavailable). */
export function defaultGatewaySettingsFormState(settings?: GatewaySettings | null): GatewaySettingsFormState {
    return {
        enabled: settings?.enabled ?? true,
        image: settings?.image ?? GATEWAY_DEFAULT_IMAGE,
        acmeDirectory: settings?.acmeDirectory ?? "",
        acmeTrustedRootPem: settings?.acmeTrustedRootPem ?? "",
        acmeDisableTlsAlpn: settings?.acmeDisableTlsAlpn ?? false,
        dnsServersInput: formatGatewayDnsServersForEdit(settings?.dnsServers ?? []),
    };
}

/** Build the saveGatewaySettings patch from the settings form state. */
export function buildGatewaySettingsPatch(state: GatewaySettingsFormState): GatewaySettingsPatch {
    const acmeDirectory = state.acmeDirectory.trim();
    const acmeTrustedRootPem = state.acmeTrustedRootPem.trim();
    return {
        enabled: state.enabled,
        image: state.image.trim(),
        acmeDirectory: acmeDirectory === "" ? null : acmeDirectory,
        acmeTrustedRootPem: acmeTrustedRootPem === "" ? null : acmeTrustedRootPem,
        acmeDisableTlsAlpn: state.acmeDisableTlsAlpn,
        dnsServers: parseGatewayDnsServersInput(state.dnsServersInput).servers,
    };
}
