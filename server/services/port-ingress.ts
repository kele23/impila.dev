import { parseDocument } from "yaml";
import { isGatewayRouteRole, type GatewayRouteKind, type GatewayRouteRole } from "../../common/gateway";
import { GATEWAY_ENDPOINT_STACK_NAME, normalizeIngressHost, type PortIngressEntry } from "../../common/ports";

const MAX_INGRESS_SERVICES = 2048;
const MAX_LABELS_PER_SERVICE = 4096;
const TRAEFIK_ROUTER_RULE_KEY = /^traefik\.http\.routers\..+\.rule$/i;
const CADDY_HOST_KEY = /^caddy(?:_\d+)?$/i;
const HOSTNAME_PATTERN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;
const VARIABLE_PATTERN = /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:\?|\?|:\+|\+)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

export interface IngressExtractionOptions {
    stackName: string;
    running?: boolean;
    /** Node that owns the stack, when known (written on every extracted entry). */
    nodeId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the normalized ingress hostname contains only safe DNS label characters. */
export function isValidIngressHost(host: unknown): host is string {
    if (typeof host !== "string") {
        return false;
    }
    const normalized = normalizeIngressHost(host);
    if (normalized.length === 0 || normalized.length > 253) {
        return false;
    }
    return HOSTNAME_PATTERN.test(normalized);
}

function unquoteTraefikHost(raw: string): string | null {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return null;
    }
    const first = trimmed.charAt(0);
    const last = trimmed.charAt(trimmed.length - 1);
    if (first === "`" || first === "'" || first === '"') {
        if (trimmed.length < 2 || last !== first) {
            return null;
        }
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

/**
 * Extract hostnames from a Traefik router rule label value. Every Host(...) matcher
 * in the rule is read, including rules combining several matchers with || or &&;
 * backtick, single-quoted and double-quoted arguments are supported, and a Host
 * call with several arguments contributes every hostname.
 */
export function parseTraefikRuleHosts(rule: unknown): string[] {
    if (typeof rule !== "string" || rule.length === 0) {
        return [];
    }
    const hosts: string[] = [];
    const seen = new Set<string>();
    for (const match of rule.matchAll(/\bHost\s*\(([^)]*)\)/g)) {
        const args = match[1];
        for (const part of args.split(",")) {
            const value = unquoteTraefikHost(part);
            if (value === null) {
                continue;
            }
            const host = normalizeIngressHost(value);
            if (!isValidIngressHost(host) || seen.has(host)) {
                continue;
            }
            seen.add(host);
            hosts.push(host);
        }
    }
    return hosts;
}

/**
 * Extract hostnames from a Caddy docker-proxy label value: a comma-separated host
 * list, optionally carrying schemes or paths that are stripped. Wildcard hosts are kept.
 */
export function parseCaddyLabelHosts(value: unknown): string[] {
    if (typeof value !== "string" || value.trim().length === 0) {
        return [];
    }
    const hosts: string[] = [];
    const seen = new Set<string>();
    for (const raw of value.split(",")) {
        let token = raw.trim();
        if (token.length === 0) {
            continue;
        }
        token = token.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
        const pathIndex = token.search(/[/?#]/);
        if (pathIndex !== -1) {
            token = token.slice(0, pathIndex);
        }
        const host = normalizeIngressHost(token);
        if (!isValidIngressHost(host) || seen.has(host)) {
            continue;
        }
        seen.add(host);
        hosts.push(host);
    }
    return hosts;
}

interface LabelPair {
    key: string;
    value: string;
}

function labelPairs(labels: unknown, expand?: (text: string) => string): LabelPair[] {
    const pairs: LabelPair[] = [];
    if (Array.isArray(labels)) {
        const limit = Math.min(labels.length, MAX_LABELS_PER_SERVICE);
        for (let index = 0; index < limit; index += 1) {
            const raw = labels[index];
            if (typeof raw !== "string") {
                continue;
            }
            const text = expand ? expand(raw) : raw;
            const equals = text.indexOf("=");
            if (equals <= 0) {
                continue;
            }
            const key = text.slice(0, equals).trim();
            if (key.length > 0) {
                pairs.push({ key, value: text.slice(equals + 1) });
            }
        }
        return pairs;
    }
    if (!isPlainObject(labels)) {
        return pairs;
    }
    const keys = Object.keys(labels);
    const limit = Math.min(keys.length, MAX_LABELS_PER_SERVICE);
    for (let index = 0; index < limit; index += 1) {
        const rawKey = keys[index];
        const rawValue = labels[rawKey];
        if (typeof rawValue !== "string") {
            continue;
        }
        const key = (expand ? expand(rawKey) : rawKey).trim();
        const value = expand ? expand(rawValue) : rawValue;
        if (key.length > 0) {
            pairs.push({ key, value });
        }
    }
    return pairs;
}

function ingressFromLabels(
    labels: unknown,
    stackName: string,
    service: string,
    running: boolean,
    nodeId: string | undefined,
    expand?: (text: string) => string,
): PortIngressEntry[] {
    const entries: PortIngressEntry[] = [];
    const seen = new Set<string>();
    const add = (hosts: readonly string[], source: "traefik" | "caddy") => {
        for (const host of hosts) {
            const key = (nodeId ?? "") + "\u0000" + stackName + "\u0000" + service + "\u0000" + host + "\u0000" + source;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            const entry: PortIngressEntry = { stackName, service, host, source, running };
            if (nodeId !== undefined && nodeId.length > 0) {
                entry.nodeId = nodeId;
            }
            entries.push(entry);
        }
    };
    for (const { key, value } of labelPairs(labels, expand)) {
        if (TRAEFIK_ROUTER_RULE_KEY.test(key)) {
            add(parseTraefikRuleHosts(value), "traefik");
        } else if (CADDY_HOST_KEY.test(key)) {
            add(parseCaddyLabelHosts(value), "caddy");
        }
    }
    return entries;
}

function extractIngressFromServices(
    services: unknown,
    options: IngressExtractionOptions,
    expand?: (text: string) => string,
): PortIngressEntry[] {
    const entries: PortIngressEntry[] = [];
    if (!isPlainObject(services)) {
        return entries;
    }
    const running = options.running === true;
    const nodeId = options.nodeId !== undefined && options.nodeId.length > 0 ? options.nodeId : undefined;
    const names = Object.keys(services);
    const limit = Math.min(names.length, MAX_INGRESS_SERVICES);
    const seen = new Set<string>();
    for (let index = 0; index < limit; index += 1) {
        const serviceName = names[index];
        const service = services[serviceName];
        if (!isPlainObject(service)) {
            continue;
        }
        for (const entry of ingressFromLabels(service.labels, options.stackName, serviceName, running, nodeId, expand)) {
            const key =
                (entry.nodeId ?? "") +
                "\u0000" +
                entry.stackName +
                "\u0000" +
                entry.service +
                "\u0000" +
                entry.host +
                "\u0000" +
                entry.source;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            entries.push(entry);
        }
    }
    return entries;
}

/**
 * Extract ingress hostnames from a resolved compose configuration object
 * (docker compose config --format json). Labels map and list forms are both accepted.
 */
export function extractIngressFromComposeConfig(config: unknown, options: IngressExtractionOptions): PortIngressEntry[] {
    if (!isPlainObject(config)) {
        return [];
    }
    return extractIngressFromServices(config.services, options, undefined);
}

function expandComposeLabelValue(input: string, env: Record<string, string>): string {
    return input.replace(VARIABLE_PATTERN, (match, bracedName, operator, operand, bareName) => {
        if (match === "$$") {
            return "$";
        }
        const name = typeof bracedName === "string" ? bracedName : bareName;
        const value = typeof name === "string" ? env[name] : undefined;
        if (typeof bracedName === "string") {
            const op = typeof operator === "string" ? operator : "";
            const arg = typeof operand === "string" ? operand : "";
            switch (op) {
                case ":-":
                    return value !== undefined && value !== "" ? value : arg;
                case "-":
                    return value !== undefined ? value : arg;
                case ":?":
                case "?":
                    if (value === undefined || (op === ":?" && value === "")) {
                        return match;
                    }
                    return value;
                case ":+":
                    return value !== undefined && value !== "" ? arg : "";
                case "+":
                    return value !== undefined ? arg : "";
                default:
                    return value !== undefined ? value : match;
            }
        }
        return value !== undefined ? value : match;
    });
}

/**
 * Extract ingress hostnames from compose YAML text as a fallback when the resolved
 * configuration cannot be read. Labels may be a map or a list and have compose-style
 * variables expanded from the given environment.
 */
export function extractIngressFromComposeText(
    composeText: string,
    env: Record<string, string> = {},
    options: IngressExtractionOptions,
): PortIngressEntry[] {
    if (typeof composeText !== "string" || composeText.trim().length === 0) {
        return [];
    }
    let value: unknown;
    try {
        const doc = parseDocument(composeText);
        if (doc.errors.length > 0) {
            return [];
        }
        value = doc.toJS();
    } catch {
        return [];
    }
    if (!isPlainObject(value)) {
        return [];
    }
    return extractIngressFromServices(value.services, options, (text) => expandComposeLabelValue(text, env));
}

/**
 * Extract public ingress entries from managed gateway route rows. Only hostname
 * routes with role "local" or "entry" are public: backend routes have no public
 * listener and are skipped so they never produce false public conflicts. A disabled
 * route keeps its reserved hostnames with running: false. Endpoint routes (custom
 * upstreams) have no stack and are grouped under GATEWAY_ENDPOINT_STACK_NAME.
 */
export function extractIngressFromGatewayRoutes(rows: unknown, options: { nodeId?: string } = {}): PortIngressEntry[] {
    if (!Array.isArray(rows)) {
        return [];
    }
    const entries: PortIngressEntry[] = [];
    const seen = new Set<string>();
    for (const raw of rows) {
        if (!isPlainObject(raw)) {
            continue;
        }
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        if (id.length === 0 || id.length > 256) {
            continue;
        }
        const role: GatewayRouteRole = isGatewayRouteRole(raw.role) ? raw.role : "local";
        if (role === "backend") {
            continue;
        }
        if (raw.ingress_mode !== "hostname") {
            continue;
        }
        const kind: GatewayRouteKind = raw.kind === "endpoint" ? "endpoint" : "stack";
        const service = typeof raw.service === "string" ? raw.service.trim() : "";
        if (service.length === 0 || service.length > 256) {
            continue;
        }
        const rawStack = typeof raw.stack === "string" ? raw.stack.trim() : "";
        const stackName = kind === "endpoint" || rawStack.length === 0 ? GATEWAY_ENDPOINT_STACK_NAME : rawStack;
        if (stackName.length > 256) {
            continue;
        }
        let hostnames: unknown = raw.hostnames;
        if (typeof hostnames === "string") {
            try {
                hostnames = JSON.parse(hostnames);
            } catch {
                hostnames = [];
            }
        }
        if (!Array.isArray(hostnames)) {
            continue;
        }
        // Stored SQLite rows carry enabled as 0/1 (mapped to booleans by
        // gatewayRouteFromRow); accept both forms so inventory rows read directly
        // from the repository report the right running/declared state.
        const running = raw.enabled === true || raw.enabled === 1;
        for (const rawHost of hostnames) {
            if (typeof rawHost !== "string") {
                continue;
            }
            const host = normalizeIngressHost(rawHost);
            if (!isValidIngressHost(host)) {
                continue;
            }
            const key = (options.nodeId ?? "") + "\u0000" + stackName + "\u0000" + service + "\u0000" + host + "\u0000" + id;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            const entry: PortIngressEntry = {
                stackName,
                service,
                host,
                source: "gateway",
                running,
                gatewayRouteId: id,
                gatewayRouteRole: role,
                gatewayRouteKind: kind,
            };
            if (options.nodeId !== undefined && options.nodeId.length > 0) {
                entry.nodeId = options.nodeId;
            }
            entries.push(entry);
        }
    }
    return entries;
}
