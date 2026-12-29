import { GATEWAY_DEFAULT_ALGORITHM, GATEWAY_DEFAULT_HEALTH_PATH, defaultGatewayTlsMode } from "../../../common/gateway";
import type {
    GatewayAlgorithm,
    GatewayIngressMode,
    GatewayRoute,
    GatewayRouteInput,
    GatewayStaticCertificateInput,
    GatewayTlsMode,
} from "../../../common/gateway";

/** Raw values held by the route create/edit form. Numbers are kept as input strings. */
export interface GatewayRouteFormState {
    ingressMode: GatewayIngressMode;
    hostnamesInput: string;
    listenPort: string;
    targetPort: string;
    healthPath: string;
    healthIntervalSeconds: string;
    healthTimeoutSeconds: string;
    algorithm: GatewayAlgorithm;
    tlsMode: GatewayTlsMode;
    certificatePem: string;
    privateKeyPem: string;
    enabled: boolean;
}

export interface GatewayRouteFormContext {
    stack: string;
    service: string;
    id?: string | null;
}

export interface GatewayPortOptionOptions {
    /** Keep the current port of the route being edited selectable (default hides it). */
    includeEditingCurrentPort?: boolean;
}

/** Default form state for a new route, optionally prefilled from detected service ports. */
export function defaultGatewayRouteFormState(containerPorts: readonly number[] = []): GatewayRouteFormState {
    return {
        ingressMode: "hostname",
        hostnamesInput: "",
        listenPort: "",
        targetPort: containerPorts.length > 0 ? String(containerPorts[0]) : "",
        healthPath: GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalSeconds: "5",
        healthTimeoutSeconds: "2",
        algorithm: GATEWAY_DEFAULT_ALGORITHM,
        tlsMode: defaultGatewayTlsMode("hostname"),
        certificatePem: "",
        privateKeyPem: "",
        enabled: true,
    };
}

/** Default TLS mode for a newly created route of the given ingress mode. */
export function defaultGatewayRouteTlsMode(ingressMode: GatewayIngressMode): GatewayTlsMode {
    return defaultGatewayTlsMode(ingressMode);
}

/**
 * TLS mode after an ingress-mode switch: follow the per-ingress default while the user has
 * not overridden it, and always fall back to "none" when dedicated ports cannot use ACME/static.
 */
export function nextGatewayTlsModeAfterIngressChange(
    currentTlsMode: GatewayTlsMode,
    previousIngressMode: GatewayIngressMode,
    nextIngressMode: GatewayIngressMode,
): GatewayTlsMode {
    if (nextIngressMode === "port") {
        return currentTlsMode === "acme" || currentTlsMode === "static" ? "none" : currentTlsMode;
    }
    if (currentTlsMode === defaultGatewayTlsMode(previousIngressMode)) {
        return defaultGatewayTlsMode(nextIngressMode);
    }
    return currentTlsMode;
}

/** Form fields holding a pasted or loaded static certificate pair. */
export interface GatewayStaticCertificateFormState {
    certificatePem: string;
    privateKeyPem: string;
}

/** Translation keys for invalid static certificate fields. */
export interface GatewayStaticCertificateErrors {
    certificatePem?: string;
    privateKeyPem?: string;
}

/** Basic client-side shape check for a PEM certificate. */
export function isValidGatewayCertificatePem(value: string): boolean {
    const pem = String(value ?? "");
    return pem.includes("-----BEGIN CERTIFICATE-----") && pem.includes("-----END CERTIFICATE-----");
}

/** Basic client-side shape check for a PEM private key. */
export function isValidGatewayPrivateKeyPem(value: string): boolean {
    const pem = String(value ?? "");
    return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem) && pem.includes("-----END ");
}

/** True when a static route needs a new certificate upload (create or non-static -> static). */
export function isStaticCertificateUploadRequired(tlsMode: GatewayTlsMode, existingTlsMode: GatewayTlsMode | null | undefined): boolean {
    return tlsMode === "static" && existingTlsMode !== "static";
}

/** Validate the static certificate fields, allowing an empty pair when keeping an existing one. */
export function validateGatewayStaticCertificateInput(
    state: GatewayStaticCertificateFormState,
    options: { required: boolean },
): GatewayStaticCertificateErrors {
    const certificatePem = String(state.certificatePem ?? "");
    const privateKeyPem = String(state.privateKeyPem ?? "");
    const hasCertificate = certificatePem.trim() !== "";
    const hasPrivateKey = privateKeyPem.trim() !== "";
    if (!hasCertificate && !hasPrivateKey) {
        if (options.required) {
            return {
                certificatePem: "gateway.tls.errors.certificateRequired",
                privateKeyPem: "gateway.tls.errors.privateKeyRequired",
            };
        }
        return {};
    }
    const errors: GatewayStaticCertificateErrors = {};
    if (!hasCertificate) {
        errors.certificatePem = "gateway.tls.errors.certificateRequired";
    } else if (!isValidGatewayCertificatePem(certificatePem)) {
        errors.certificatePem = "gateway.tls.errors.certificateInvalid";
    }
    if (!hasPrivateKey) {
        errors.privateKeyPem = "gateway.tls.errors.privateKeyRequired";
    } else if (!isValidGatewayPrivateKeyPem(privateKeyPem)) {
        errors.privateKeyPem = "gateway.tls.errors.privateKeyInvalid";
    }
    return errors;
}

/** Build the upload payload only when both PEM fields are present. */
export function buildGatewayStaticCertificateInput(state: GatewayStaticCertificateFormState): GatewayStaticCertificateInput | undefined {
    const certificatePem = String(state.certificatePem ?? "").trim();
    const privateKeyPem = String(state.privateKeyPem ?? "").trim();
    if (certificatePem === "" || privateKeyPem === "") {
        return undefined;
    }
    return { certificatePem, privateKeyPem };
}

/** Split comma/newline separated hostname input, lower-case it and remove duplicates. */
export function parseGatewayHostnameInput(value: string): string[] {
    const hostnames: string[] = [];
    const seen = new Set<string>();
    for (const raw of String(value ?? "").split(/[,\n\r]+/)) {
        const hostname = raw.trim().toLowerCase().replace(/\.$/, "");
        if (!hostname || seen.has(hostname)) {
            continue;
        }
        seen.add(hostname);
        hostnames.push(hostname);
    }
    return hostnames;
}

/** Render stored hostnames for a comma-separated editing field. */
export function formatGatewayHostnamesForEdit(hostnames: readonly string[] | null | undefined): string {
    return (hostnames ?? [])
        .map((hostname) => String(hostname).trim())
        .filter((hostname) => hostname.length > 0)
        .join(", ");
}

/** Seconds (possibly fractional) to milliseconds as stored by the API. */
export function secondsToMs(seconds: number): number {
    return Math.round(seconds * 1000);
}

/** Milliseconds from the API to seconds for the form fields. */
export function msToSeconds(ms: number): number {
    return ms / 1000;
}

/**
 * Port-pool ports that can be assigned without colliding with another route.
 * By default the current port of the route being edited is hidden too; pass
 * includeEditingCurrentPort to keep it selectable while editing.
 */
export function availableGatewayPortOptions(
    portPool: readonly number[],
    routes: readonly Pick<GatewayRoute, "id" | "listenPort">[],
    editingRouteId: string | null = null,
    options: GatewayPortOptionOptions = {},
): number[] {
    const used = new Set<number>();
    for (const route of routes) {
        if (route.listenPort === null || route.listenPort === undefined) {
            continue;
        }
        if (editingRouteId !== null && route.id === editingRouteId) {
            if (options.includeEditingCurrentPort !== true) {
                used.add(route.listenPort);
            }
            continue;
        }
        used.add(route.listenPort);
    }
    const seen = new Set<number>();
    const result: number[] = [];
    for (const port of portPool) {
        if (!Number.isInteger(port) || used.has(port) || seen.has(port)) {
            continue;
        }
        seen.add(port);
        result.push(port);
    }
    return result.sort((a, b) => a - b);
}

function formNumber(value: string | number): number {
    const text = String(value ?? "").trim();
    return text === "" ? Number.NaN : Number(text);
}

/** Build the saveGatewayRoute payload from the form state. */
export function buildGatewayRouteInput(state: GatewayRouteFormState, context: GatewayRouteFormContext): GatewayRouteInput {
    const hostnames = state.ingressMode === "hostname" ? parseGatewayHostnameInput(state.hostnamesInput) : [];
    const input: GatewayRouteInput = {
        stack: context.stack,
        service: context.service,
        enabled: state.enabled,
        targetPort: formNumber(state.targetPort),
        ingressMode: state.ingressMode,
        hostnames,
        healthPath: state.healthPath.trim() || GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalMs: secondsToMs(formNumber(state.healthIntervalSeconds)),
        healthTimeoutMs: secondsToMs(formNumber(state.healthTimeoutSeconds)),
        algorithm: state.algorithm,
        tlsMode: state.tlsMode,
        tlsCertRef: null,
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
        const rawListenPort = String(state.listenPort ?? "").trim();
        if (rawListenPort !== "") {
            const listenPort = Number(rawListenPort);
            if (Number.isInteger(listenPort) && listenPort >= 1 && listenPort <= 65535) {
                input.listenPort = listenPort;
            }
        }
    }
    return input;
}
