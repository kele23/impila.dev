import { isMap, isScalar, isSeq, parseDocument, type Pair, type YAMLMap } from "yaml";
import {
    MAX_PORT_REMAP_ENTRIES,
    normalizePortProtocol,
    parseLongPortMapping,
    parsePortRangeText,
    parseShortPortMapping,
    validateRemapHostPort,
    type PortBinding,
    type PortProtocol,
    type PortRemapEntry,
} from "../../common/ports";
import { acceptedComposeFileNames } from "../../common/util-common";
import { isCanonicalComposeFile } from "../../common/stack-file-policy";
import { extractComposePortBindings } from "./port-inventory";

const MAX_COMPOSE_PORT_ENTRIES = 4096;
const MAX_SERVICE_NAME_LENGTH = 256;

/** Error raised for an invalid port remap input or compose rewrite. */
export class PortRemapError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PortRemapError";
    }
}

interface NormalizedRemapInput {
    entry: PortRemapEntry;
    newStart: number;
    newEnd: number;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function containsComposeVariable(value: unknown): boolean {
    return typeof value === "string" && /\$(?:\{|[A-Za-z_])/.test(value);
}

function buildRemapEntry(
    serviceValue: unknown,
    protocolValue: unknown,
    hostPortValue: unknown,
    newHostPortValue: unknown,
    label: string,
    seenSource: Set<string>,
    seenTarget: Set<string>,
): NormalizedRemapInput {
    if (typeof serviceValue !== "string" || serviceValue.trim().length === 0 || serviceValue.length > MAX_SERVICE_NAME_LENGTH) {
        throw new PortRemapError(label + " service must be a non-empty string");
    }
    const service = serviceValue.trim();
    let protocol: PortProtocol | null = "tcp";
    if (protocolValue !== undefined) {
        if (typeof protocolValue !== "string" || protocolValue.trim().length === 0) {
            throw new PortRemapError(label + " protocol must be tcp, udp or sctp");
        }
        protocol = normalizePortProtocol(protocolValue);
        if (!protocol) {
            throw new PortRemapError(label + " protocol must be tcp, udp or sctp");
        }
    }
    if (typeof hostPortValue !== "string") {
        throw new PortRemapError(label + " hostPort must be a string");
    }
    if (typeof newHostPortValue !== "string") {
        throw new PortRemapError(label + " newHostPort must be a string");
    }
    const oldRange = parsePortRangeText(hostPortValue);
    if (!oldRange) {
        throw new PortRemapError(label + " hostPort must be a valid port or range (1-65535)");
    }
    const validation = validateRemapHostPort(oldRange.text, newHostPortValue);
    if (!validation.ok) {
        throw new PortRemapError(label + ": " + validation.reason);
    }
    const sourceKey = service + "\u0000" + protocol + "\u0000" + oldRange.text;
    if (seenSource.has(sourceKey)) {
        throw new PortRemapError("Duplicate portRemap entry for service '" + service + "' host port " + oldRange.text);
    }
    seenSource.add(sourceKey);
    const targetKey = service + "\u0000" + protocol + "\u0000" + validation.range.text;
    if (seenTarget.has(targetKey)) {
        throw new PortRemapError("Duplicate portRemap target for service '" + service + "' host port " + validation.range.text);
    }
    seenTarget.add(targetKey);
    return {
        entry: { service, protocol, hostPort: oldRange.text, newHostPort: validation.range.text },
        newStart: validation.range.start,
        newEnd: validation.range.end,
    };
}

/** Strictly parse the portRemap input of a move (array, at most 50 strict objects). */
export function parsePortRemapInput(value: unknown): PortRemapEntry[] {
    if (value === undefined || value === null) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new PortRemapError("portRemap must be an array");
    }
    if (value.length > MAX_PORT_REMAP_ENTRIES) {
        throw new PortRemapError("portRemap accepts at most " + MAX_PORT_REMAP_ENTRIES + " entries");
    }
    const seenSource = new Set<string>();
    const seenTarget = new Set<string>();
    const entries: PortRemapEntry[] = [];
    for (let index = 0; index < value.length; index += 1) {
        const raw = value[index];
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new PortRemapError("portRemap[" + index + "] must be an object");
        }
        const record = raw as Record<string, unknown>;
        for (const key of Object.keys(record)) {
            if (key !== "service" && key !== "protocol" && key !== "hostPort" && key !== "newHostPort") {
                throw new PortRemapError("portRemap[" + index + "] has unknown field '" + key + "'");
            }
        }
        const built = buildRemapEntry(
            record.service,
            record.protocol,
            record.hostPort,
            record.newHostPort,
            "portRemap[" + index + "]",
            seenSource,
            seenTarget,
        );
        entries.push(built.entry);
    }
    return entries;
}

function normalizeRemapEntries(remap: readonly PortRemapEntry[]): NormalizedRemapInput[] {
    if (!Array.isArray(remap)) {
        throw new PortRemapError("portRemap must be an array");
    }
    if (remap.length > MAX_PORT_REMAP_ENTRIES) {
        throw new PortRemapError("portRemap accepts at most " + MAX_PORT_REMAP_ENTRIES + " entries");
    }
    const seenSource = new Set<string>();
    const seenTarget = new Set<string>();
    const normalized: NormalizedRemapInput[] = [];
    for (let index = 0; index < remap.length; index += 1) {
        const raw = remap[index] as unknown;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new PortRemapError("portRemap[" + index + "] must be an object");
        }
        const record = raw as Record<string, unknown>;
        for (const key of Object.keys(record)) {
            if (key !== "service" && key !== "protocol" && key !== "hostPort" && key !== "newHostPort") {
                throw new PortRemapError("portRemap[" + index + "] has unknown field '" + key + "'");
            }
        }
        normalized.push(
            buildRemapEntry(
                record.service,
                record.protocol,
                record.hostPort,
                record.newHostPort,
                "portRemap[" + index + "]",
                seenSource,
                seenTarget,
            ),
        );
    }
    return normalized;
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
    for (const pair of map.items) {
        if (isScalar(pair.key) && pair.key.value === key) {
            return pair as Pair;
        }
    }
    return undefined;
}

function scalarValue(node: unknown): unknown {
    return isScalar(node) ? node.value : undefined;
}

function rewriteShortHostPort(raw: string, newHostPort: string): string | null {
    const lead = raw.match(/^\s*/)?.[0] ?? "";
    const trail = raw.match(/\s*$/)?.[0] ?? "";
    const core = raw.slice(lead.length, raw.length - trail.length);
    const slash = core.lastIndexOf("/");
    const main = slash === -1 ? core : core.slice(0, slash);
    const suffix = slash === -1 ? "" : core.slice(slash);
    if (main.startsWith("[")) {
        const close = main.indexOf("]");
        if (close === -1) {
            return null;
        }
        const after = main.slice(close + 1);
        if (!after.startsWith(":")) {
            return null;
        }
        const parts = after.slice(1).split(":");
        if (parts.length !== 2) {
            return null;
        }
        return lead + main.slice(0, close + 2) + newHostPort + ":" + parts[1] + suffix + trail;
    }
    const parts = main.split(":");
    if (parts.length === 2) {
        return lead + newHostPort + ":" + parts[1] + suffix + trail;
    }
    if (parts.length === 3) {
        return lead + parts[0] + ":" + newHostPort + ":" + parts[2] + suffix + trail;
    }
    return null;
}

/**
 * Rewrite the host side of matching ports in a compose document. A remap entry
 * applies to every port of that service with the same protocol and published
 * host port, regardless of the bind host IP; every matching ports item is
 * rewritten (only the `published`/short-syntax host field), so comments and
 * unrelated formatting are preserved. Variable-driven entries, invalid ranges
 * and non-matching entries are rejected with PortRemapError. The rewritten
 * document is validated by extracting its bindings again: every new binding
 * must exist and no old host port must remain. The optional env map is
 * accepted for call-site symmetry: entries are matched literally and
 * variable-driven ones are refused rather than expanded.
 */
export function applyPortRemapToCompose(composeText: string, remap: readonly PortRemapEntry[], _env?: Record<string, string>): string {
    const entries = normalizeRemapEntries(remap);
    if (entries.length === 0) {
        return composeText;
    }
    let doc: ReturnType<typeof parseDocument>;
    try {
        doc = parseDocument(composeText);
    } catch (error) {
        throw new PortRemapError("Unable to parse the compose file: " + messageOf(error));
    }
    if (doc.errors.length > 0) {
        throw new PortRemapError("Unable to parse the compose file: " + doc.errors[0].message);
    }
    const root = doc.contents;
    if (!isMap(root)) {
        throw new PortRemapError("The compose file has no services section");
    }
    const servicesPair = findPair(root, "services");
    const services = servicesPair?.value;
    if (!isMap(services)) {
        throw new PortRemapError("The compose file has no services section");
    }
    const byService = new Map<string, NormalizedRemapInput[]>();
    for (const item of entries) {
        const list = byService.get(item.entry.service) ?? [];
        list.push(item);
        byService.set(item.entry.service, list);
    }
    for (const [serviceName, serviceEntries] of byService) {
        const servicePair = findPair(services, serviceName);
        const serviceNode = servicePair?.value;
        if (!isMap(serviceNode)) {
            throw new PortRemapError("portRemap service '" + serviceName + "' was not found in the compose file");
        }
        const portsPair = findPair(serviceNode, "ports");
        const ports = portsPair?.value;
        if (!isSeq(ports)) {
            throw new PortRemapError("portRemap service '" + serviceName + "' has no ports to change");
        }
        if (ports.items.length > MAX_COMPOSE_PORT_ENTRIES) {
            throw new PortRemapError("Service '" + serviceName + "' has too many port entries to remap");
        }
        const rewritten = new Set<unknown>();
        for (const { entry, newStart, newEnd } of serviceEntries) {
            let matched = false;
            let variableDriven = false;
            for (const item of ports.items) {
                if (rewritten.has(item)) {
                    continue;
                }
                if (isScalar(item)) {
                    const rawValue = item.value;
                    if (typeof rawValue !== "string" && typeof rawValue !== "number") {
                        continue;
                    }
                    if (containsComposeVariable(rawValue)) {
                        variableDriven = true;
                        continue;
                    }
                    const parsed = parseShortPortMapping(rawValue);
                    if (!parsed) {
                        continue;
                    }
                    if (parsed.protocol !== entry.protocol || parsed.hostPort !== entry.hostPort) {
                        continue;
                    }
                    const rewrittenValue = rewriteShortHostPort(String(rawValue), entry.newHostPort);
                    if (rewrittenValue === null) {
                        continue;
                    }
                    item.value = rewrittenValue;
                    rewritten.add(item);
                    matched = true;
                }
                if (isMap(item)) {
                    const publishedPair = findPair(item, "published");
                    const publishedNode = publishedPair?.value;
                    if (!isScalar(publishedNode)) {
                        continue;
                    }
                    const publishedValue = publishedNode.value;
                    if (publishedValue === undefined || publishedValue === null || publishedValue === "") {
                        continue;
                    }
                    const targetValue = scalarValue(findPair(item, "target")?.value);
                    const protocolValue = scalarValue(findPair(item, "protocol")?.value);
                    const hostIpValue = scalarValue(findPair(item, "host_ip")?.value) ?? scalarValue(findPair(item, "hostIp")?.value);
                    if (
                        containsComposeVariable(publishedValue) ||
                        containsComposeVariable(targetValue) ||
                        containsComposeVariable(protocolValue) ||
                        containsComposeVariable(hostIpValue)
                    ) {
                        variableDriven = true;
                        continue;
                    }
                    const parsed = parseLongPortMapping({
                        published: publishedValue,
                        target: targetValue,
                        protocol: protocolValue,
                        host_ip: hostIpValue,
                    });
                    if (!parsed) {
                        continue;
                    }
                    if (parsed.protocol !== entry.protocol || parsed.hostPort !== entry.hostPort) {
                        continue;
                    }
                    const nextValue: string | number =
                        typeof publishedValue === "number" && newStart === newEnd ? Number(entry.newHostPort) : entry.newHostPort;
                    publishedNode.value = nextValue;
                    rewritten.add(item);
                    matched = true;
                }
            }
            if (!matched) {
                if (variableDriven) {
                    throw new PortRemapError(
                        "The port mapping of service '" +
                            serviceName +
                            "' for host port " +
                            entry.hostPort +
                            " is defined through a compose variable; edit the compose file to change it",
                    );
                }
                throw new PortRemapError(
                    "portRemap entry for service '" +
                        serviceName +
                        "' host port " +
                        entry.hostPort +
                        " does not match any port in the compose file",
                );
            }
        }
    }
    let output: string;
    try {
        output = doc.toString();
    } catch (error) {
        throw new PortRemapError("Unable to serialize the remapped compose file: " + messageOf(error));
    }
    let extracted: { bindings: PortBinding[] };
    try {
        extracted = extractComposePortBindings(output);
    } catch (error) {
        throw new PortRemapError("The remapped compose file is invalid: " + messageOf(error));
    }
    for (const { entry } of entries) {
        const found = extracted.bindings.some(
            (binding) => binding.service === entry.service && binding.protocol === entry.protocol && binding.hostPort === entry.newHostPort,
        );
        if (!found) {
            throw new PortRemapError(
                "The portRemap for service '" +
                    entry.service +
                    "' host port " +
                    entry.newHostPort +
                    " did not produce a valid port binding",
            );
        }
        if (entry.newHostPort === entry.hostPort) {
            continue;
        }
        const otherTargets = new Set(
            entries
                .filter(
                    (other) => other.entry.service === entry.service && other.entry.protocol === entry.protocol && other.entry !== entry,
                )
                .map((other) => other.entry.newHostPort),
        );
        if (otherTargets.has(entry.hostPort)) {
            // Another entry legitimately creates this host port as its new value.
            continue;
        }
        const leftover = extracted.bindings.some(
            (binding) => binding.service === entry.service && binding.protocol === entry.protocol && binding.hostPort === entry.hostPort,
        );
        if (leftover) {
            throw new PortRemapError(
                "The portRemap for service '" +
                    entry.service +
                    "' host port " +
                    entry.hostPort +
                    " left an old port binding in the compose file",
            );
        }
    }
    return output;
}

/**
 * Apply a port remap to a collected stack text file map: only the root compose
 * file (canonical compose file name at the stack root) is rewritten.
 */
export function applyPortRemapToFiles(
    files: Record<string, string>,
    remap: readonly PortRemapEntry[],
    env?: Record<string, string>,
): Record<string, string> {
    const entries = normalizeRemapEntries(remap);
    if (entries.length === 0) {
        return files;
    }
    const rootName = acceptedComposeFileNames.find(
        (name) => Object.prototype.hasOwnProperty.call(files, name) && isCanonicalComposeFile(name),
    );
    if (!rootName) {
        throw new PortRemapError("The stack has no root compose file to remap");
    }
    const rewritten = applyPortRemapToCompose(
        files[rootName],
        entries.map((item) => item.entry),
        env,
    );
    return { ...files, [rootName]: rewritten };
}
