import {
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_MAX_TRUSTED_PROXIES,
    GATEWAY_STACK_NAME,
    isGatewayAlgorithm,
    isImpilaGatewayImage,
    normalizeGatewayUpstreams,
    normalizeGatewayTrustedProxy,
} from "../../../common/gateway";
import type {
    GatewayAlgorithm,
    GatewayCertificate,
    GatewayCertificateSource,
    GatewayDataPlaneStatus,
    GatewayIngressMode,
    GatewayRemoteRoute,
    GatewayRoute,
    GatewayRouteParticipant,
    GatewaySettings,
    GatewayTlsMode,
    GatewayWarning,
} from "../../../common/gateway";
import type { GatewayEndpointRouteInput, GatewayJoinRouteSaveInput, GatewaySettingsPatch } from "./gateway";
import {
    buildGatewayStaticCertificateInput,
    defaultGatewayRouteTlsMode,
    formatGatewayHostnamesForEdit,
    msToSeconds,
    parseGatewayHostnameInput,
    secondsToMs,
} from "./gateway-form";

/** TLS modes offered for endpoint routes. */
export type GatewayEndpointTlsMode = "none" | "external" | "acme" | "static";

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
    certificatePem: string;
    privateKeyPem: string;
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
    hstsEnabled: boolean;
    dnsServersInput: string;
    trustedProxiesInput: string;
}

export interface GatewayDnsParseResult {
    servers: string[];
    invalid: string[];
}

export interface GatewayTrustedProxiesParseResult {
    proxies: string[];
    invalid: string[];
}

export interface GatewayUpstreamParseResult {
    upstreams: string[];
    invalid: string[];
}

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
        tlsMode: defaultGatewayRouteTlsMode("hostname"),
        certificatePem: "",
        privateKeyPem: "",
    };
}

/** Map a stored TLS mode to one offered by the endpoint form. */
export function endpointTlsModeFromRoute(mode: GatewayTlsMode): GatewayEndpointTlsMode {
    return mode;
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
        certificatePem: "",
        privateKeyPem: "",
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
    if (state.tlsMode === "static") {
        const staticCertificate = buildGatewayStaticCertificateInput(state);
        if (staticCertificate) {
            input.staticCertificate = staticCertificate;
        }
    }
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

/** Return true when the value is an IPv4/IPv6 address or CIDR range accepted as a trusted proxy. */
export function isGatewayTrustedProxy(value: string): boolean {
    return normalizeGatewayTrustedProxy(value) !== null;
}

/** Render stored trusted proxies for a newline-separated editing field. */
export function formatGatewayTrustedProxiesForEdit(proxies: readonly string[] | null | undefined): string {
    return (proxies ?? [])
        .map((proxy) => String(proxy).trim())
        .filter((proxy) => proxy.length > 0)
        .join("\n");
}

/** Split newline or comma separated trusted proxy input into valid entries and invalid ones. */
export function parseGatewayTrustedProxiesInput(value: string): GatewayTrustedProxiesParseResult {
    const proxies: string[] = [];
    const invalid: string[] = [];
    const seen = new Set<string>();
    for (const raw of String(value ?? "").split(/[\n\r,]+/)) {
        const entry = raw.trim();
        if (entry === "") {
            continue;
        }
        const normalized = normalizeGatewayTrustedProxy(entry);
        if (!normalized) {
            if (!invalid.includes(entry)) {
                invalid.push(entry);
            }
            continue;
        }
        if (seen.has(normalized)) {
            continue;
        }
        seen.add(normalized);
        proxies.push(normalized);
    }
    return { proxies, invalid };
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
        hstsEnabled: settings?.hstsEnabled ?? true,
        dnsServersInput: formatGatewayDnsServersForEdit(settings?.dnsServers ?? []),
        trustedProxiesInput: formatGatewayTrustedProxiesForEdit(settings?.trustedProxies ?? []),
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
        hstsEnabled: state.hstsEnabled,
        trustedProxies: parseGatewayTrustedProxiesInput(state.trustedProxiesInput).proxies.slice(0, GATEWAY_MAX_TRUSTED_PROXIES),
    };
}

/** Raw values held by the join shared-route modal. Numbers are kept as input strings. */
export interface GatewayJoinRouteFormState {
    stack: string;
    service: string;
    targetPort: string;
    enabled: boolean;
}

/** Field errors as translation keys; the modal translates them for display. */
export interface GatewayJoinRouteFormErrors {
    stack?: string;
    service?: string;
    targetPort?: string;
}

/**
 * Default join form state, optionally prefilled from an announcement and from the
 * local stack/service context. Ingress fields are never editable: they follow the peer.
 */
export function defaultGatewayJoinRouteFormState(
    remote?: Pick<GatewayRemoteRoute, "stack" | "service" | "targetPort"> | null,
    prefill?: { stack?: string | null; service?: string | null } | null,
): GatewayJoinRouteFormState {
    return {
        stack: (prefill?.stack ?? remote?.stack ?? "").trim(),
        service: (prefill?.service ?? remote?.service ?? "").trim(),
        targetPort: remote && Number.isFinite(remote.targetPort) && remote.targetPort > 0 ? String(Math.trunc(remote.targetPort)) : "",
        enabled: true,
    };
}

function parsedTargetPort(value: string): number {
    const text = String(value ?? "").trim();
    if (!/^\d+$/.test(text)) {
        return Number.NaN;
    }
    return Number(text);
}

/** Validate the local fields of the join form; returns translation keys by field. */
export function validateGatewayJoinRouteFormState(state: GatewayJoinRouteFormState): GatewayJoinRouteFormErrors {
    const errors: GatewayJoinRouteFormErrors = {};
    const stack = state.stack.trim();
    if (stack === "") {
        errors.stack = "gateway.join.errors.stackRequired";
    } else if (stack === GATEWAY_STACK_NAME) {
        errors.stack = "gateway.join.errors.stackReserved";
    }
    const service = state.service.trim();
    if (service === "") {
        errors.service = "gateway.join.errors.serviceRequired";
    } else if (service.length > 128) {
        errors.service = "gateway.join.errors.serviceTooLong";
    }
    const port = parsedTargetPort(state.targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        errors.targetPort = "gateway.join.errors.targetPort";
    }
    return errors;
}

/** Build the saveGatewayRoute payload for a join; ingress stays with the announcement. */
export function buildGatewayJoinRouteInput(
    state: GatewayJoinRouteFormState,
    remote: Pick<GatewayRemoteRoute, "id">,
): GatewayJoinRouteSaveInput {
    return {
        joinRouteId: remote.id,
        stack: state.stack.trim(),
        service: state.service.trim(),
        targetPort: parsedTargetPort(state.targetPort),
        enabled: state.enabled,
    };
}

/** One participant prepared for rendering: local first, with weight and warning labels. */
export interface GatewayParticipantSummary {
    nodeId: string;
    name: string;
    isLocal: boolean;
    online: boolean;
    capability: boolean;
    healthyTargets: number;
    weight: number;
    hasLocalRow: boolean;
    /** True when this node has a positive effective balancing weight. */
    participating: boolean;
    presenceKey: string;
    weightLabelKey: string;
    weightLabelParams: { weight: number };
    /** Translation key of the capability warning, or null when the peer is capable. */
    warningKey: string | null;
    warningParams: { name: string };
}

function nonNegativeWeight(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Summarize one route participant for the UI. */
export function gatewayParticipantSummary(participant: GatewayRouteParticipant): GatewayParticipantSummary {
    const weight = nonNegativeWeight(participant.weight);
    const healthyTargets = nonNegativeWeight(participant.healthyTargets);
    return {
        nodeId: participant.nodeId,
        name: participant.name || participant.nodeId || "—",
        isLocal: participant.isLocal === true,
        online: participant.online !== false,
        capability: participant.capability !== false,
        healthyTargets,
        weight,
        hasLocalRow: participant.hasLocalRow === true,
        participating: weight > 0,
        presenceKey: participant.online === false ? "gateway.participants.offline" : "gateway.participants.online",
        weightLabelKey: weight > 0 ? "gateway.participants.weightValue" : "gateway.participants.weightNone",
        weightLabelParams: { weight },
        warningKey: participant.capability === false ? "gateway.participants.capabilityWarning" : null,
        warningParams: { name: participant.name || participant.nodeId || "—" },
    };
}

/** Summarize route participants in local-first order, then by name and node id. */
export function summarizeGatewayRouteParticipants(
    participants: readonly GatewayRouteParticipant[] | null | undefined,
): GatewayParticipantSummary[] {
    return (participants ?? []).map(gatewayParticipantSummary).sort((a, b) => {
        if (a.isLocal !== b.isLocal) {
            return a.isLocal ? -1 : 1;
        }
        return a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId);
    });
}

/** Translation key for a gateway warning code. */
export function gatewayWarningTitleKey(code: string): string {
    switch (code) {
        case "peer-missing-capability":
            return "gateway.warnings.codes.peerMissingCapability";
        case "peer-missing-descriptor":
            return "gateway.warnings.codes.peerMissingDescriptor";
        case "peer-invalid-descriptor":
            return "gateway.warnings.codes.peerInvalidDescriptor";
        case "route-id-conflict":
            return "gateway.warnings.codes.routeIdConflict";
        case "route-ingress-conflict":
            return "gateway.warnings.codes.routeIngressConflict";
        case "peer-missing-certstore-capability":
            return "gateway.warnings.codes.peerMissingCertstoreCapability";
        case "certificate-expiring":
            return "gateway.warnings.codes.certificateExpiring";
        case "certificate-expired":
            return "gateway.warnings.codes.certificateExpired";
        default:
            return "gateway.warnings.codes.generic";
    }
}

/** A gateway warning prepared for rendering with a localized fallback title. */
export interface GatewayWarningView {
    code: string;
    titleKey: string;
    message: string;
    peerNodeId: string | null;
    routeId: string | null;
}

/** Map overview warnings to display rows; the server message wins, the title key is the fallback. */
export function mapGatewayWarnings(warnings: readonly GatewayWarning[] | null | undefined): GatewayWarningView[] {
    return (warnings ?? []).map((warning) => ({
        code: String(warning.code ?? ""),
        titleKey: gatewayWarningTitleKey(String(warning.code ?? "")),
        message: String(warning.message ?? "").trim(),
        peerNodeId: warning.peerNodeId ?? null,
        routeId: warning.routeId ?? null,
    }));
}

/** Warnings that apply to one local route: by route id or by a participant peer. */
export function gatewayWarningsForRoute(
    warnings: readonly GatewayWarning[] | null | undefined,
    route: { id: string; participants?: readonly GatewayRouteParticipant[] | null },
): GatewayWarningView[] {
    const peerIds = new Set(
        (route.participants ?? []).filter((participant) => !participant.isLocal).map((participant) => participant.nodeId),
    );
    return mapGatewayWarnings(warnings).filter(
        (warning) =>
            warning.routeId === route.id || (warning.routeId === null && warning.peerNodeId !== null && peerIds.has(warning.peerNodeId)),
    );
}

/** Reason code explaining why an announced route cannot be joined from this node. */
export type GatewaySharedRouteBlockedReason =
    | "conflict"
    | "local-row"
    | "port-ingress"
    | "disabled"
    | "peer-offline"
    | "not-eligible"
    | "not-joinable";

export interface GatewaySharedRouteReason {
    code: GatewaySharedRouteBlockedReason;
    /** Translation key describing the reason. */
    key: string;
    /** Backend-provided detail (for example a conflict reason), when available. */
    detail: string | null;
}

/** Translation key for a blocked shared-route reason code. */
export function gatewaySharedRouteReasonKey(code: GatewaySharedRouteBlockedReason): string {
    switch (code) {
        case "conflict":
            return "gateway.shared.reasons.conflict";
        case "local-row":
            return "gateway.shared.reasons.localRow";
        case "port-ingress":
            return "gateway.shared.reasons.portIngress";
        case "disabled":
            return "gateway.shared.reasons.disabled";
        case "peer-offline":
            return "gateway.shared.reasons.peerOffline";
        case "not-eligible":
            return "gateway.shared.reasons.notEligible";
        default:
            return "gateway.shared.reasons.notJoinable";
    }
}

/** Explain why an announced peer route is not joinable; null when it can be joined. */
export function gatewaySharedRouteBlockedReason(
    remote: Pick<
        GatewayRemoteRoute,
        "joinable" | "conflict" | "conflictReason" | "hasLocalRow" | "enabled" | "ingressMode" | "peerOnline" | "eligible"
    >,
): GatewaySharedRouteReason | null {
    if (remote.joinable === true) {
        return null;
    }
    let code: GatewaySharedRouteBlockedReason;
    if (remote.conflict === true) {
        code = "conflict";
    } else if (remote.hasLocalRow === true) {
        code = "local-row";
    } else if (remote.ingressMode !== "hostname") {
        code = "port-ingress";
    } else if (remote.enabled === false) {
        code = "disabled";
    } else if (remote.peerOnline === false) {
        code = "peer-offline";
    } else if (remote.eligible === false) {
        code = "not-eligible";
    } else {
        code = "not-joinable";
    }
    const detail = code === "conflict" ? String(remote.conflictReason ?? "").trim() || null : null;
    return { code, key: gatewaySharedRouteReasonKey(code), detail };
}

/** Node id to display name lookup built from participants and remote announcements. */
export function buildGatewayPeerNameMap(
    overview:
        | {
              routes?: readonly { id?: string; participants?: readonly GatewayRouteParticipant[] | null }[] | null;
              remoteRoutes?: readonly Pick<GatewayRemoteRoute, "peerNodeId" | "peerName">[] | null;
              dataPlane?: { peers?: readonly { nodeId?: string; name?: string }[] | null } | null;
          }
        | null
        | undefined,
): Record<string, string> {
    const names: Record<string, string> = {};
    for (const route of overview?.routes ?? []) {
        for (const participant of route.participants ?? []) {
            if (participant.nodeId && participant.name && names[participant.nodeId] === undefined) {
                names[participant.nodeId] = participant.name;
            }
        }
    }
    for (const remote of overview?.remoteRoutes ?? []) {
        if (remote.peerNodeId && remote.peerName && names[remote.peerNodeId] === undefined) {
            names[remote.peerNodeId] = remote.peerName;
        }
    }
    for (const peer of overview?.dataPlane?.peers ?? []) {
        if (peer.nodeId && peer.name && names[peer.nodeId] === undefined) {
            names[peer.nodeId] = peer.name;
        }
    }
    return names;
}

/** Short node id shown when no display name is known. */
export function shortGatewayNodeId(nodeId: string): string {
    const text = String(nodeId ?? "").trim();
    return text.slice(0, 12);
}

/** Translate a certificate holder node id to its display name, falling back to a short id. */
export function gatewayCertificateHolderName(nodeId: string, peerNames?: Readonly<Record<string, string>> | null): string {
    const id = String(nodeId ?? "").trim();
    const resolved = peerNames?.[id];
    if (typeof resolved === "string" && resolved.trim() !== "") {
        return resolved.trim();
    }
    return shortGatewayNodeId(id) || "—";
}

export type GatewayCertificateTone = "ok" | "warn" | "err" | "neutral";

/** Certificates expiring inside this window are highlighted as expiring soon. */
export const GATEWAY_CERTIFICATE_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

/** Visual tone for a certificate expiry timestamp. */
export function gatewayCertificateExpiryTone(notAfter: string, nowMs: number = Date.now()): GatewayCertificateTone {
    const expiryMs = Date.parse(String(notAfter ?? ""));
    if (!Number.isFinite(expiryMs)) {
        return "neutral";
    }
    if (expiryMs <= nowMs) {
        return "err";
    }
    if (expiryMs - nowMs <= GATEWAY_CERTIFICATE_EXPIRY_WARNING_MS) {
        return "warn";
    }
    return "ok";
}

/** Locale-aware display date for a certificate timestamp. */
export function formatGatewayCertificateDate(value: string, locale?: string): string {
    const date = new Date(String(value ?? ""));
    if (Number.isNaN(date.getTime())) {
        return "";
    }
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}

/** Translation key for a certificate expiry tone. */
export function gatewayCertificateExpiryStatusKey(tone: GatewayCertificateTone): string {
    if (tone === "err") {
        return "gateway.certificates.status.expired";
    }
    if (tone === "warn") {
        return "gateway.certificates.status.expiring";
    }
    return "gateway.certificates.status.valid";
}

/** Translation key for a certificate source. */
export function gatewayCertificateSourceKey(source: GatewayCertificateSource): string {
    return source === "static" ? "gateway.certificates.sources.static" : "gateway.certificates.sources.acme";
}

export interface GatewayCertificateHolderView {
    nodeId: string;
    name: string;
}

/** One certificate prepared for rendering. */
export interface GatewayCertificateView {
    key: string;
    hostnames: string[];
    hostnamesLabel: string;
    issuer: string;
    source: GatewayCertificateSource;
    sourceLabelKey: string;
    notBefore: string;
    notAfter: string;
    expiryLabel: string;
    expiryTone: GatewayCertificateTone;
    expiryStatusKey: string;
    holders: GatewayCertificateHolderView[];
    holderCount: number;
    holderNamesLabel: string;
    shared: boolean;
}

/** Map overview certificates to display rows with formatted expiry and holder names. */
export function mapGatewayCertificates(
    certificates: readonly GatewayCertificate[] | null | undefined,
    peerNames?: Readonly<Record<string, string>> | null,
    options: { locale?: string; now?: number } = {},
): GatewayCertificateView[] {
    const nowMs = options.now ?? Date.now();
    return (certificates ?? []).map((certificate) => {
        const hostnames = (certificate.hostnames ?? [])
            .map((hostname) => String(hostname).trim())
            .filter((hostname) => hostname.length > 0);
        const seen = new Set<string>();
        const holders: GatewayCertificateHolderView[] = [];
        for (const rawNodeId of certificate.holders ?? []) {
            const nodeId = String(rawNodeId ?? "").trim();
            if (nodeId === "" || seen.has(nodeId)) {
                continue;
            }
            seen.add(nodeId);
            holders.push({ nodeId, name: gatewayCertificateHolderName(nodeId, peerNames) });
        }
        holders.sort((a, b) => a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId));
        const expiryTone = gatewayCertificateExpiryTone(certificate.notAfter, nowMs);
        const source: GatewayCertificateSource = certificate.source === "static" ? "static" : "acme";
        const issuer = String(certificate.issuer ?? "").trim();
        return {
            key: hostnames.join(",") + "|" + source + "|" + String(certificate.notAfter ?? ""),
            hostnames,
            hostnamesLabel: hostnames.join(", ") || "—",
            issuer: issuer || "—",
            source,
            sourceLabelKey: gatewayCertificateSourceKey(source),
            notBefore: String(certificate.notBefore ?? ""),
            notAfter: String(certificate.notAfter ?? ""),
            expiryLabel: formatGatewayCertificateDate(certificate.notAfter, options.locale) || "—",
            expiryTone,
            expiryStatusKey: gatewayCertificateExpiryStatusKey(expiryTone),
            holders,
            holderCount: holders.length,
            holderNamesLabel: holders.map((holder) => holder.name).join(", ") || "—",
            shared: certificate.shared === true || holders.length > 1,
        };
    });
}

export interface GatewayDataPlanePeerView {
    nodeId: string;
    name: string;
    mode: "quic" | "ws" | "none";
    modeKey: string;
    state: string;
    /** Translation key for known states; empty when the server reports an unknown state. */
    stateKey: string;
    stateTone: "neutral" | "ok" | "warn" | "err";
    activeStreams: number;
    lastError: string | null;
}

export interface GatewayDataPlaneView {
    nodeId: string;
    version: string;
    ready: boolean;
    readyKey: string;
    activeStreams: number;
    peers: GatewayDataPlanePeerView[];
    routes: { id: string; activeStreams: number }[];
}

/** Format a peer data-plane mode label as a translation key. */
export function gatewayDataPlaneModeKey(mode: "quic" | "ws" | "none"): string {
    switch (mode) {
        case "quic":
            return "gateway.dataPlane.modes.quic";
        case "ws":
            return "gateway.dataPlane.modes.ws";
        default:
            return "gateway.dataPlane.modes.none";
    }
}

/** Format a peer data-plane state for display. */
export function gatewayDataPlaneStateView(state: string): {
    stateKey: string;
    stateTone: "neutral" | "ok" | "warn" | "err";
} {
    switch (
        String(state ?? "")
            .trim()
            .toLowerCase()
    ) {
        case "connected":
            return { stateKey: "gateway.dataPlane.states.connected", stateTone: "ok" };
        case "connecting":
            return { stateKey: "gateway.dataPlane.states.connecting", stateTone: "warn" };
        case "idle":
            return { stateKey: "gateway.dataPlane.states.idle", stateTone: "neutral" };
        case "error":
            return { stateKey: "gateway.dataPlane.states.error", stateTone: "err" };
        default:
            return { stateKey: "", stateTone: "neutral" };
    }
}

/** Map the gateway data plane status for display, resolving peer names when known. */
export function mapGatewayDataPlaneStatus(
    dataPlane: GatewayDataPlaneStatus | null | undefined,
    peerNames?: Readonly<Record<string, string>> | null,
): GatewayDataPlaneView | null {
    if (!dataPlane) {
        return null;
    }
    return {
        nodeId: dataPlane.nodeId,
        version: dataPlane.version,
        ready: dataPlane.ready === true,
        readyKey: dataPlane.ready === true ? "gateway.dataPlane.ready" : "gateway.dataPlane.notReady",
        activeStreams: Number.isFinite(dataPlane.activeStreams) ? dataPlane.activeStreams : 0,
        peers: (dataPlane.peers ?? []).map((peer) => {
            const mode: "quic" | "ws" | "none" = peer.mode === "quic" || peer.mode === "ws" ? peer.mode : "none";
            const stateView = gatewayDataPlaneStateView(peer.state);
            const resolved = peerNames?.[peer.nodeId];
            return {
                nodeId: peer.nodeId,
                name: (typeof resolved === "string" && resolved.trim()) || peer.nodeId,
                mode,
                modeKey: gatewayDataPlaneModeKey(mode),
                state: peer.state,
                stateKey: stateView.stateKey,
                stateTone: stateView.stateTone,
                activeStreams: Number.isFinite(peer.activeStreams) ? peer.activeStreams : 0,
                lastError: peer.lastError ? String(peer.lastError) : null,
            };
        }),
        routes: (dataPlane.routes ?? []).map((route) => ({
            id: route.id,
            activeStreams: Number.isFinite(route.activeStreams) ? route.activeStreams : 0,
        })),
    };
}

/** True when the custom gateway image is in use but no data plane status was reported. */
export function isGatewayDataPlaneUnavailable(
    dataPlane: GatewayDataPlaneStatus | null | undefined,
    image: string | null | undefined,
): boolean {
    return (dataPlane === null || dataPlane === undefined) && isImpilaGatewayImage(image);
}
