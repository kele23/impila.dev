/**
 * Shared host-port inventory contract and pure helpers for port conflicts.
 * Keep this module free of runtime imports: it is used by server services and the web app.
 */

export type PortProtocol = "tcp" | "udp" | "sctp";

export const PORT_PROTOCOLS: readonly PortProtocol[] = ["tcp", "udp", "sctp"];

/** One host-published port range declared by one compose service. */
export interface PortBinding {
    service: string;
    protocol: PortProtocol;
    /** null means every interface (also normalized from "", "0.0.0.0" and "::"). */
    hostIp: string | null;
    hostStart: number;
    hostEnd: number;
    /** Published host side as text: "8080" or "8080-8085". */
    hostPort: string;
    containerStart?: number;
    containerEnd?: number;
}

export interface PortInventoryEntry extends PortBinding {
    stackName: string;
    /** True when the stack is running on the node that owns the entry. */
    running: boolean;
    /**
     * False when the entry was observed on a running container but is not declared
     * in the compose configuration (for example host-network containers or extra
     * bindings). Absent means declared.
     */
    declared?: boolean;
    /** True when a running container currently binds this host port (live discovery). */
    observed?: boolean;
    /** True when the listener belongs to a host process rather than a managed stack. */
    hostListener?: boolean;
}

export interface PortInventoryWarning {
    stackName: string;
    message: string;
}

export interface PortConflictTarget {
    stackName: string;
    service: string;
    hostPort: string;
    hostIp: string | null;
    running: boolean;
}

export interface PortConflict {
    service: string;
    protocol: PortProtocol;
    hostPort: string;
    hostIp: string | null;
    conflicts: PortConflictTarget[];
    /** Free host port with the same range length suggested on the target, when computable. */
    suggestedPort?: string;
}

/** Where a public ingress hostname comes from. */
export type PortIngressSource = "traefik" | "caddy" | "gateway";

/**
 * Synthetic stack name used for gateway endpoint (custom upstream) ingress rows:
 * endpoint routes have no owning stack, and stack names cannot start with "(".
 */
export const GATEWAY_ENDPOINT_STACK_NAME = "(gateway)";

/** One ingress hostname declared by a compose service or a managed gateway route. */
export interface PortIngressEntry {
    stackName: string;
    service: string;
    /** Lower-case hostname without a trailing dot. */
    host: string;
    source: PortIngressSource;
    running: boolean;
    /** Node that owns the stack (distinguishes same-named stacks on different nodes). */
    nodeId?: string;
    /** Gateway route id, present when source is "gateway". */
    gatewayRouteId?: string;
    /** Gateway route role, present when source is "gateway". Backend routes are not public ingress. */
    gatewayRouteRole?: "local" | "entry" | "backend";
    /** Gateway route kind, present when source is "gateway". */
    gatewayRouteKind?: "stack" | "endpoint";
}

export interface IngressConflictTarget {
    stackName: string;
    service: string;
    host: string;
    running: boolean;
    nodeId?: string;
}

/** Ingress hostname declared by the source stack that another stack also routes. */
export interface IngressConflict {
    /** Stack that declares this ingress hostname. */
    stackName: string;
    /** Node of the declaring stack, when known. */
    nodeId?: string;
    service: string;
    host: string;
    source: PortIngressSource;
    conflicts: IngressConflictTarget[];
}

/** Per-stack remap map accepted by drainNode and the drain UI. */
export type PortRemapMap = Record<string, PortRemapEntry[]>;

/** Maximum number of remap entries accepted for one move. */
export const MAX_PORT_REMAP_ENTRIES = 50;

export interface PortRemapEntry {
    service: string;
    /** Defaults to "tcp" when omitted. */
    protocol?: PortProtocol;
    /** Current published host side, exactly as reported by the preflight. */
    hostPort: string;
    /** New published host side: "9090" or "9090-9095". */
    newHostPort: string;
}

export interface NormalizedPortRemap {
    service: string;
    protocol: PortProtocol;
    hostPort: string;
    newHostPort: string;
    newStart: number;
    newEnd: number;
}

export interface PortsRange {
    start: number;
    end: number;
    /** Canonical text: "8080" or "8080-8085". */
    text: string;
}

/** A binding parsed from a compose port entry; the caller fills the service name. */
export type ParsedPortBinding = Omit<PortBinding, "service">;

const WILDCARD_HOST_IPS = new Set(["", "0.0.0.0", "::"]);

/**
 * Canonicalize an IP literal without Node-only APIs: strip brackets, lower-case
 * IPv4 and compress equivalent IPv6 forms through the URL host parser (falling
 * back to the lower-cased literal when the value is not a bracketed address).
 */
function canonicalizeHostIp(value: string): string {
    let trimmed = value.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        trimmed = trimmed.slice(1, -1);
    }
    if (trimmed.length === 0) {
        return "";
    }
    const lower = trimmed.toLowerCase();
    if (!lower.includes(":")) {
        return lower;
    }
    try {
        const host = new URL("http://[" + lower + "]/").hostname;
        if (host.startsWith("[") && host.endsWith("]")) {
            return host.slice(1, -1).toLowerCase();
        }
    } catch {
        // Not a valid IPv6 literal: keep the lower-cased value for comparison.
    }
    return lower;
}

/** Normalize a protocol value; undefined/empty means tcp, unknown protocols are rejected. */
export function normalizePortProtocol(value: unknown): PortProtocol | null {
    if (value === undefined || value === null || value === "") {
        return "tcp";
    }
    if (typeof value !== "string") {
        return null;
    }
    const protocol = value.trim().toLowerCase();
    if (protocol === "") {
        return "tcp";
    }
    return PORT_PROTOCOLS.includes(protocol as PortProtocol) ? (protocol as PortProtocol) : null;
}

/** True for an unspecified bind address (every interface), including IPv6 zero forms. */
export function isWildcardHostIp(hostIp: string | null | undefined): boolean {
    if (hostIp === null || hostIp === undefined) {
        return true;
    }
    if (typeof hostIp !== "string") {
        return false;
    }
    return WILDCARD_HOST_IPS.has(canonicalizeHostIp(hostIp));
}

/** Normalize a bind IP: wildcard and empty become null, brackets are stripped, IP literals are canonicalized. */
export function normalizeHostIp(hostIp: unknown): string | null {
    if (hostIp === null || hostIp === undefined) {
        return null;
    }
    if (typeof hostIp !== "string") {
        return null;
    }
    const canonical = canonicalizeHostIp(hostIp);
    if (WILDCARD_HOST_IPS.has(canonical)) {
        return null;
    }
    return canonical;
}

/** Parse "8080" or "8080-8085" into a bounded range; null when malformed. */
export function parsePortRangeText(value: unknown): PortsRange | null {
    let text: string;
    if (typeof value === "number") {
        if (!Number.isInteger(value)) {
            return null;
        }
        text = String(value);
    } else if (typeof value === "string") {
        text = value.trim();
    } else {
        return null;
    }
    if (!/^[0-9]{1,5}(?:-[0-9]{1,5})?$/.test(text)) {
        return null;
    }
    const dash = text.indexOf("-");
    const start = Number(dash === -1 ? text : text.slice(0, dash));
    const end = Number(dash === -1 ? text : text.slice(dash + 1));
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
        return null;
    }
    return { start, end, text: start === end ? String(start) : start + "-" + end };
}

function formattedRange(start: number, end: number): string {
    return start === end ? String(start) : start + "-" + end;
}

/** Parse the container side of a short mapping (range or single port); undefined when absent. */
function parseContainerRange(value: string): { start: number; end: number } | null {
    const range = parsePortRangeText(value);
    if (!range) {
        return null;
    }
    return { start: range.start, end: range.end };
}

/**
 * Parse a compose short-syntax port string.
 *
 * Accepted: "8080:80", "127.0.0.1:8080:80", "[::1]:8080:80", "8080-8085:80-85",
 * "8080:80/udp", "80" (ephemeral host port -> null), "8080" (ephemeral -> null).
 * Returns null for malformed strings and for container-only mappings with no fixed host port.
 */
export function parseShortPortMapping(raw: unknown): ParsedPortBinding | null {
    if (typeof raw !== "string" && typeof raw !== "number") {
        return null;
    }
    const input = String(raw).trim();
    if (input.length === 0) {
        return null;
    }
    const slash = input.lastIndexOf("/");
    let main = input;
    let protocol: PortProtocol | null = "tcp";
    if (slash !== -1) {
        main = input.slice(0, slash);
        protocol = normalizePortProtocol(input.slice(slash + 1));
        if (!protocol) {
            return null;
        }
    }
    let hostIp: string | null = null;
    let rest = main;
    if (rest.startsWith("[")) {
        const close = rest.indexOf("]");
        if (close === -1) {
            return null;
        }
        hostIp = normalizeHostIp(rest.slice(0, close + 1));
        if (rest.charAt(close + 1) !== ":") {
            return null;
        }
        rest = rest.slice(close + 2);
        const parts = rest.split(":");
        if (parts.length !== 2) {
            return null;
        }
        return buildShortBinding(hostIp, parts[0], parts[1], protocol);
    }
    const parts = rest.split(":");
    if (parts.length === 1) {
        // Container port only: Docker picks an ephemeral host port.
        return null;
    }
    if (parts.length === 2) {
        return buildShortBinding(null, parts[0], parts[1], protocol);
    }
    if (parts.length === 3) {
        hostIp = normalizeHostIp(parts[0]);
        return buildShortBinding(hostIp, parts[1], parts[2], protocol);
    }
    return null;
}

function buildShortBinding(
    hostIp: string | null,
    hostText: string,
    containerText: string,
    protocol: PortProtocol,
): ParsedPortBinding | null {
    const host = parsePortRangeText(hostText);
    if (!host) {
        return null;
    }
    const container = parseContainerRange(containerText);
    if (!container) {
        return null;
    }
    return {
        protocol,
        hostIp,
        hostStart: host.start,
        hostEnd: host.end,
        hostPort: host.text,
        containerStart: container.start,
        containerEnd: container.end,
    };
}

/**
 * Parse a compose long-syntax port object (target/published/protocol/host_ip).
 * Returns null when the entry has no published host port or is malformed.
 */
export function parseLongPortMapping(entry: unknown): ParsedPortBinding | null {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return null;
    }
    const record = entry as Record<string, unknown>;
    if (record.published === undefined || record.published === null || record.published === "") {
        return null;
    }
    const protocol = normalizePortProtocol(record.protocol);
    if (!protocol) {
        return null;
    }
    const host = parsePortRangeText(record.published);
    if (!host) {
        return null;
    }
    const hostIp = normalizeHostIp(record.host_ip ?? record.hostIp ?? null);
    const target = parsePortRangeText(record.target);
    if (!target) {
        return null;
    }
    return {
        protocol,
        hostIp,
        hostStart: host.start,
        hostEnd: host.end,
        hostPort: host.text,
        containerStart: target.start,
        containerEnd: target.end,
    };
}

type RangeLike = Pick<PortBinding, "protocol" | "hostIp" | "hostStart" | "hostEnd">;

/** True when two bindings would contend for the same host socket. */
export function bindingsConflict(left: RangeLike, right: RangeLike): boolean {
    if (left.protocol !== right.protocol) {
        return false;
    }
    const leftStart = Math.max(left.hostStart, right.hostStart);
    const leftEnd = Math.min(left.hostEnd, right.hostEnd);
    if (leftStart > leftEnd) {
        return false;
    }
    const leftWildcard = isWildcardHostIp(left.hostIp);
    const rightWildcard = isWildcardHostIp(right.hostIp);
    if (leftWildcard || rightWildcard) {
        return true;
    }
    return normalizeHostIp(left.hostIp) === normalizeHostIp(right.hostIp);
}

/**
 * Validate a proposed new host port/range against the old host range.
 * The new range must have the same number of ports as the old one.
 */
export function validateRemapHostPort(
    oldHostPort: string,
    newHostPort: string,
): { ok: true; range: PortsRange } | { ok: false; reason: string } {
    const oldRange = parsePortRangeText(oldHostPort);
    if (!oldRange) {
        return { ok: false, reason: "Invalid current host port: " + oldHostPort };
    }
    const newRange = parsePortRangeText(newHostPort);
    if (!newRange) {
        return { ok: false, reason: "Invalid new host port (use 1-65535 or a start-end range)" };
    }
    const oldCount = oldRange.end - oldRange.start + 1;
    const newCount = newRange.end - newRange.start + 1;
    if (oldCount !== newCount) {
        return { ok: false, reason: "The new port range must contain the same number of ports as " + oldRange.text };
    }
    return { ok: true, range: newRange };
}

/** Format a host range as canonical text. */
export function formatHostPort(start: number, end: number): string {
    return formattedRange(start, end);
}

/**
 * Pick a free host port/range on the target for a conflicting binding.
 * Scans upward from max(1024, hostStart + 1) and keeps the same range length.
 * Returns null when no candidate is found within the bounded scan.
 */
export function suggestHostPort(binding: RangeLike & { hostPort?: string }, occupied: readonly RangeLike[]): string | null {
    const length = binding.hostEnd - binding.hostStart + 1;
    if (length < 1 || length > 1000) {
        return null;
    }
    const first = Math.max(1024, binding.hostStart + 1);
    const lastStart = 65535 - length + 1;
    const maxAttempts = 4096;
    let attempts = 0;
    for (let start = first; start <= lastStart && attempts < maxAttempts; start += 1, attempts += 1) {
        const candidate: RangeLike = {
            protocol: binding.protocol,
            hostIp: binding.hostIp,
            hostStart: start,
            hostEnd: start + length - 1,
        };
        const busy = occupied.some((entry) => bindingsConflict(candidate, entry));
        if (!busy) {
            return formattedRange(candidate.hostStart, candidate.hostEnd);
        }
    }
    return null;
}

/**
 * Compare the source bindings of a stack with the entries already on the target
 * and return one conflict row per conflicting source binding.
 */
export function findPortConflicts(
    source: readonly (PortBinding & { stackName?: string })[],
    target: readonly PortInventoryEntry[],
    options: { excludeStack?: string; suggest?: (binding: PortBinding, occupied: readonly PortInventoryEntry[]) => string | null } = {},
): PortConflict[] {
    const ownStack = options.excludeStack;
    const targetEntries = target.filter((entry) => ownStack === undefined || entry.stackName !== ownStack);
    const consolidated = new Map<string, PortConflict>();
    for (const binding of source) {
        const key = binding.service + "\u0000" + binding.protocol + "\u0000" + binding.hostPort;
        let row = consolidated.get(key);
        if (!row) {
            row = {
                service: binding.service,
                protocol: binding.protocol,
                hostPort: binding.hostPort,
                hostIp: binding.hostIp,
                conflicts: [],
            };
            consolidated.set(key, row);
        }
        for (const entry of targetEntries) {
            if (!bindingsConflict(binding, entry)) {
                continue;
            }
            const seen = row.conflicts.some(
                (conflict) =>
                    conflict.stackName === entry.stackName &&
                    conflict.service === entry.service &&
                    conflict.hostPort === entry.hostPort &&
                    (conflict.hostIp ?? null) === (entry.hostIp ?? null),
            );
            if (!seen) {
                row.conflicts.push({
                    stackName: entry.stackName,
                    service: entry.service,
                    hostPort: entry.hostPort,
                    hostIp: entry.hostIp,
                    running: entry.running === true,
                });
            }
        }
    }
    const conflicts: PortConflict[] = [];
    for (const row of consolidated.values()) {
        if (row.conflicts.length === 0) {
            continue;
        }
        if (options.suggest) {
            const binding = source.find(
                (entry) => entry.service === row.service && entry.protocol === row.protocol && entry.hostPort === row.hostPort,
            );
            const suggested = binding ? options.suggest(binding, targetEntries) : null;
            if (suggested) {
                row.suggestedPort = suggested;
            }
        }
        conflicts.push(row);
    }
    return conflicts;
}

/** True when a conflict involves at least one running target stack (blocks moves). */
export function hasActiveConflict(conflicts: readonly PortConflict[]): boolean {
    return conflicts.some((conflict) => conflict.conflicts.some((target) => target.running));
}

/** Normalize an ingress hostname for comparisons (trim, lower-case, no trailing dot). */
export function normalizeIngressHost(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return value.trim().toLowerCase().replace(/\.$/, "");
}

function splitIngressHost(host: string): { wildcard: boolean; base: string } | null {
    if (host.length === 0) {
        return null;
    }
    if (host.startsWith("*.")) {
        const base = host.slice(2);
        if (base.length === 0 || base.includes("*") || base.startsWith(".") || base.endsWith(".")) {
            return null;
        }
        return { wildcard: true, base };
    }
    if (host.includes("*")) {
        return null;
    }
    return { wildcard: false, base: host };
}

/**
 * True when two normalized ingress hostnames can be matched by the same public
 * request under the proxy rules impila understands.
 *
 * Traefik `Host()` and Caddy host matchers support a single leading wildcard
 * label that matches exactly one subdomain label: `*.example.com` matches
 * `foo.example.com` but neither `example.com` nor `foo.bar.example.com`. Two
 * wildcards overlap only when their bases are equal. This mirrors Caddy's
 * host matcher and Traefik v3.7+ `Host()` (the only wildcard form accepted by
 * ingress hostname validation; `**` and bare `*` are rejected as invalid).
 */
export function ingressHostsOverlap(left: unknown, right: unknown): boolean {
    const a = normalizeIngressHost(left);
    const b = normalizeIngressHost(right);
    if (a.length === 0 || b.length === 0) {
        return false;
    }
    const parsedA = splitIngressHost(a);
    const parsedB = splitIngressHost(b);
    if (!parsedA || !parsedB) {
        // Malformed wildcard spellings are compared literally and never expanded.
        return a === b;
    }
    if (parsedA.wildcard && parsedB.wildcard) {
        return parsedA.base === parsedB.base;
    }
    if (!parsedA.wildcard && !parsedB.wildcard) {
        return parsedA.base === parsedB.base;
    }
    const wildcardBase = parsedA.wildcard ? parsedA.base : parsedB.base;
    const exact = parsedA.wildcard ? parsedB.base : parsedA.base;
    if (!exact.endsWith("." + wildcardBase)) {
        return false;
    }
    const label = exact.slice(0, exact.length - wildcardBase.length - 1);
    return label.length > 0 && !label.includes(".");
}

/**
 * True when an ingress entry represents public ingress. Gateway backend routes are
 * internal (served only to paired entry gateways) and never participate as public ingress.
 */
export function isPublicIngressEntry(entry: Pick<PortIngressEntry, "source" | "gatewayRouteRole">): boolean {
    return !(entry.source === "gateway" && entry.gatewayRouteRole === "backend");
}

/** True when an ingress conflict involves at least one running target stack. */
export function hasActiveIngressConflict(conflicts: readonly IngressConflict[]): boolean {
    return conflicts.some((conflict) => conflict.conflicts.some((target) => target.running));
}

/**
 * Compare the ingress hostnames of a stack with the ingress entries already on the
 * target and return one row per overlapping host declaration. Exact hosts overlap
 * when equal; a single-label wildcard (`*.example.com`) overlaps exact subdomains
 * one label below it and wildcards with the same base, symmetrically in both
 * directions (see ingressHostsOverlap).
 */
export function findIngressConflicts(
    source: readonly PortIngressEntry[],
    occupied: readonly PortIngressEntry[],
    options: { excludeStack?: string; excludeNodeId?: string } = {},
): IngressConflict[] {
    const targets = occupied.filter((entry) => {
        if (!isPublicIngressEntry(entry)) {
            return false;
        }
        if (entry.nodeId !== undefined) {
            return true;
        }
        if (options.excludeStack === undefined || entry.stackName !== options.excludeStack) {
            return true;
        }
        return options.excludeNodeId !== undefined;
    });
    const consolidated = new Map<string, IngressConflict>();
    for (const entry of source) {
        if (!isPublicIngressEntry(entry)) {
            continue;
        }
        const host = normalizeIngressHost(entry.host);
        if (!host) {
            continue;
        }
        const key = [entry.nodeId ?? "", entry.stackName, entry.service, entry.source, host].join("\u0000");
        let row = consolidated.get(key);
        if (!row) {
            row = { stackName: entry.stackName, service: entry.service, host, source: entry.source, conflicts: [] };
            if (entry.nodeId !== undefined) {
                row.nodeId = entry.nodeId;
            }
            consolidated.set(key, row);
        }
        for (const target of targets) {
            if (target.stackName === entry.stackName && (target.nodeId ?? "") === (entry.nodeId ?? "")) {
                continue;
            }
            const targetHost = normalizeIngressHost(target.host);
            if (!ingressHostsOverlap(host, targetHost)) {
                continue;
            }
            const seen = row.conflicts.some(
                (item) =>
                    item.stackName === target.stackName &&
                    (item.nodeId ?? "") === (target.nodeId ?? "") &&
                    item.service === target.service &&
                    item.host === targetHost,
            );
            if (!seen) {
                const conflict: IngressConflictTarget = {
                    stackName: target.stackName,
                    service: target.service,
                    host: targetHost,
                    running: target.running === true,
                };
                if (target.nodeId !== undefined) {
                    conflict.nodeId = target.nodeId;
                }
                row.conflicts.push(conflict);
            }
        }
    }
    return [...consolidated.values()].filter((row) => row.conflicts.length > 0);
}
