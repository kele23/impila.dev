import { GATEWAY_DEFAULT_ALGORITHM, GATEWAY_DEFAULT_HEALTH_PATH, GATEWAY_DEFAULT_TLS_MODE } from "../../../common/gateway";
import type { GatewayAlgorithm, GatewayIngressMode, GatewayRoute, GatewayRouteInput, GatewayTlsMode } from "../../../common/gateway";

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
        tlsMode: GATEWAY_DEFAULT_TLS_MODE,
        enabled: true,
    };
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
