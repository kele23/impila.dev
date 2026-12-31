import { isMap, isScalar, isSeq, parseDocument, type Pair, type YAMLMap } from "yaml";
import {
    MAX_PORT_REMAP_ENTRIES,
    normalizePortProtocol,
    parsePortRangeText,
    validateRemapHostPort,
    type PortProtocol,
    type PortRemapEntry,
} from "../../common/ports";
import { STACK_ENV_FILE_NAME, isCanonicalComposeFile } from "../../common/stack-file-policy";
import { acceptedComposeFileNames } from "../../common/util-common";
import { parseDotenv } from "./dotenv";
import { expandComposeValue } from "./port-inventory";

const MAX_COMPOSE_PORT_ENTRIES = 4096;
const MAX_SERVICES = 2048;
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

/** Options controlling how a port remap resolves variables and updates the stack .env. */
export interface PortRemapApplyOptions {
    /** Current stack .env text; updated (or created) when a variable-driven host port is remapped. */
    envText?: string | null;
    /** global.env text: lower precedence than the stack .env and the process environment. */
    globalEnvText?: string | null;
    /** Process environment used for variable resolution; defaults to process.env. */
    processEnvironment?: Record<string, string | undefined>;
    /** Additional resolution-only source environment values (e.g. carried source resolution). */
    environment?: Record<string, string>;
    /** Process environment checked for locked variables; defaults to processEnvironment. */
    lockEnvironment?: Record<string, string | undefined>;
    /**
     * Rewrite variable-driven host port bindings to the literal new host port in the
     * compose document (the stack .env is still updated) instead of relying on a
     * target-side .env rewrite. Used for old legacy peers that ignore the import
     * remap argument: a literal binding cannot be overridden by the target process
     * environment, so the remap applies without target-side validation.
     */
    literalHostPorts?: boolean;
}

/** Result of applying a remap to a compose document, including the updated .env text. */
export interface PortRemapApplyResult {
    compose: string;
    env: string | null;
    envChanged: boolean;
    /** Resolved source values of the variables touched by this remap (for carrying to a target node). */
    carriedEnv: Record<string, string>;
}

interface ShortSyntaxSegments {
    parts: string[];
    suffix: string;
}

interface PortUsageInspection {
    kind: "usage";
    service: string;
    protocol: PortProtocol;
    hostPort: string;
    variableName: string | null;
    item: unknown;
    short: boolean;
}

interface PortErrorInspection {
    kind: "error";
    service: string;
    message: string;
    fatal: boolean;
}

type PortInspection = PortUsageInspection | PortErrorInspection;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function containsComposeVariable(value: unknown): boolean {
    return typeof value === "string" && /\$(?:\{|[A-Za-z_])/.test(value);
}

// Compose escapes a literal dollar as $$; consume those pairs before matching
// real ${VAR} / $VAR references so escaped literals are not reported as uses.
const VARIABLE_REFERENCE_PATTERN = /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}|\$(?!\$)([A-Za-z_][A-Za-z0-9_]*)/g;

function extractVariableNames(value: unknown): string[] {
    if (typeof value !== "string") {
        return [];
    }
    const names: string[] = [];
    VARIABLE_REFERENCE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = VARIABLE_REFERENCE_PATTERN.exec(value)) !== null) {
        if (match[0] === "$$") {
            continue;
        }
        const name = typeof match[1] === "string" ? match[1] : match[2];
        if (typeof name === "string") {
            names.push(name);
        }
    }
    return names;
}

const HOST_VARIABLE_PATTERNS = [
    /^\$([A-Za-z_][A-Za-z0-9_]*)$/,
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/,
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|-)([^{}$]*)\}$/,
];

function parseHostVariableExpression(value: string): { name: string } | null {
    const trimmed = value.trim();
    for (const pattern of HOST_VARIABLE_PATTERNS) {
        const match = pattern.exec(trimmed);
        if (match) {
            return { name: match[1] };
        }
    }
    return null;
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

const MAX_REMAP_ENV_KEYS = 200;
const MAX_REMAP_ENV_VALUE_LENGTH = 4096;
const ENV_VARIABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Validate a bounded environment map carried with a remap across a peer tunnel. */
export function parsePortRemapEnvironment(value: unknown): Record<string, string> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new PortRemapError("port remap environment must be a plain object of variable names to string values");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > MAX_REMAP_ENV_KEYS) {
        throw new PortRemapError("port remap environment accepts at most " + MAX_REMAP_ENV_KEYS + " variables");
    }
    const env: Record<string, string> = {};
    for (const key of keys) {
        if (!ENV_VARIABLE_NAME_RE.test(key)) {
            throw new PortRemapError("Invalid variable name in port remap environment: '" + key + "'");
        }
        const item = record[key];
        if (typeof item !== "string" || item.length > MAX_REMAP_ENV_VALUE_LENGTH) {
            throw new PortRemapError("Invalid value for variable '" + key + "' in port remap environment");
        }
        env[key] = item;
    }
    return env;
}

/** Optional remap payload accepted by target-side legacy import and migration restore. */
export interface PortRemapTransfer {
    portRemap: PortRemapEntry[];
    env: Record<string, string>;
}

/** Parse a target-side legacy import remap argument (array or strict { portRemap, env } object). */
export function parsePortRemapTransfer(value: unknown): PortRemapTransfer | null {
    if (value === undefined || value === null) {
        return null;
    }
    if (Array.isArray(value)) {
        const portRemap = parsePortRemapInput(value);
        return portRemap.length > 0 ? { portRemap, env: {} } : null;
    }
    if (typeof value !== "object") {
        throw new PortRemapError("port remap argument must be an object or an array of remap entries");
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (key !== "portRemap" && key !== "env") {
            throw new PortRemapError("Unknown field '" + key + "' in port remap argument");
        }
    }
    const portRemap = parsePortRemapInput(record.portRemap);
    const env = parsePortRemapEnvironment(record.env);
    if (portRemap.length === 0 && Object.keys(env).length === 0) {
        return null;
    }
    return { portRemap, env };
}

/** Parse the optional carried source environment argument of migration restore ({ env } or a direct map). */
export function parsePortRemapCarriedEnvironment(value: unknown): Record<string, string> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new PortRemapError("port remap environment must be a plain object of variable names to string values");
    }
    const record = value as Record<string, unknown>;
    if (
        Object.prototype.hasOwnProperty.call(record, "env") &&
        (record.env === null || typeof record.env === "object") &&
        !Array.isArray(record.env)
    ) {
        for (const key of Object.keys(record)) {
            if (key !== "env") {
                throw new PortRemapError("Unknown field '" + key + "' in port remap environment argument");
            }
        }
        return parsePortRemapEnvironment(record.env);
    }
    return parsePortRemapEnvironment(record);
}

/**
 * Resolve the environment used by a remap with the same precedence as the inventory:
 * global.env < stack .env < additional overrides < process environment.
 */
export function resolvePortRemapEnvironment(
    envText?: string | null,
    globalEnvText?: string | null,
    processEnvironment?: Record<string, string | undefined>,
    environment?: Record<string, string>,
): Record<string, string> {
    const resolved: Record<string, string> = {};
    if (globalEnvText) {
        Object.assign(resolved, parseDotenv(globalEnvText));
    }
    if (envText) {
        Object.assign(resolved, parseDotenv(envText));
    }
    if (environment) {
        Object.assign(resolved, environment);
    }
    const processSource = processEnvironment ?? process.env;
    for (const [key, value] of Object.entries(processSource)) {
        if (typeof value === "string") {
            resolved[key] = value;
        }
    }
    return resolved;
}

function normalizeApplyOptions(input?: PortRemapApplyOptions | Record<string, string>): PortRemapApplyOptions {
    if (!input) {
        return {};
    }
    const record = input as Record<string, unknown>;
    if (
        "envText" in record ||
        "globalEnvText" in record ||
        "processEnvironment" in record ||
        "environment" in record ||
        "lockEnvironment" in record ||
        "literalHostPorts" in record
    ) {
        return input as PortRemapApplyOptions;
    }
    return { environment: input as Record<string, string> };
}

function hasProcessEnvVariable(processEnvironment: Record<string, string | undefined>, name: string): boolean {
    return Object.prototype.hasOwnProperty.call(processEnvironment, name) && typeof processEnvironment[name] === "string";
}

interface EnvLineParts {
    prefix: string;
    key: string;
    separator: string;
    value: string;
}

function parseEnvLineAssignment(line: string): EnvLineParts | null {
    const match = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/.exec(line);
    if (!match) {
        return null;
    }
    return { prefix: match[1], key: match[2], separator: match[3], value: match[4] };
}

function formatEnvLineValue(rawValue: string, newValue: string): string {
    const quote = rawValue.charAt(0);
    if ((quote === '"' || quote === "'") && rawValue.length >= 2) {
        let close = -1;
        for (let index = 1; index < rawValue.length; index += 1) {
            if (rawValue.charAt(index) === quote && rawValue.charAt(index - 1) !== "\\") {
                close = index;
                break;
            }
        }
        if (close !== -1) {
            return quote + newValue + quote + rawValue.slice(close + 1);
        }
    }
    const commentMatch = /\s+#/.exec(rawValue);
    if (commentMatch && commentMatch.index >= 0) {
        return newValue + rawValue.slice(commentMatch.index);
    }
    const trailing = /\s*$/.exec(rawValue)?.[0] ?? "";
    return newValue + trailing;
}

function updateEnvText(envText: string | null, updates: Map<string, string>): string | null {
    if (updates.size === 0) {
        return envText;
    }
    const original = envText ?? "";
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = original.endsWith("\n");
    const sourceLines = original.length === 0 ? [] : original.split(/\r?\n/);
    if (sourceLines.length > 0 && sourceLines[sourceLines.length - 1] === "") {
        sourceLines.pop();
    }
    const seen = new Set<string>();
    const lines = sourceLines.map((line) => {
        const parsed = parseEnvLineAssignment(line);
        if (!parsed || !updates.has(parsed.key)) {
            return line;
        }
        seen.add(parsed.key);
        return parsed.prefix + parsed.key + parsed.separator + formatEnvLineValue(parsed.value, updates.get(parsed.key) as string);
    });
    let appended = 0;
    for (const [key, value] of updates) {
        if (!seen.has(key)) {
            lines.push(key + "=" + value);
            appended += 1;
        }
    }
    let text = lines.join(eol);
    if (original.length === 0) {
        if (lines.length > 0) {
            text += eol;
        }
    } else if (hadTrailingNewline) {
        text += eol;
    } else if (appended > 0) {
        text += eol;
    }
    return text;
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

function splitTopLevelSegments(text: string, delimiter: string): string[] {
    const parts: string[] = [];
    let current = "";
    let braceDepth = 0;
    let bracketDepth = 0;
    for (const char of text) {
        if (char === "{") {
            braceDepth += 1;
        } else if (char === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (char === "[") {
            bracketDepth += 1;
        } else if (char === "]") {
            bracketDepth = Math.max(0, bracketDepth - 1);
        }
        if (char === delimiter && braceDepth === 0 && bracketDepth === 0) {
            parts.push(current);
            current = "";
        } else {
            current += char;
        }
    }
    parts.push(current);
    return parts;
}

function splitShortSyntax(raw: string): ShortSyntaxSegments | null {
    const input = raw.trim();
    if (input.length === 0) {
        return null;
    }
    let braceDepth = 0;
    let bracketDepth = 0;
    let slashIndex = -1;
    for (let index = 0; index < input.length; index += 1) {
        const char = input.charAt(index);
        if (char === "{") {
            braceDepth += 1;
        } else if (char === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (char === "[") {
            bracketDepth += 1;
        } else if (char === "]") {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (char === "/" && braceDepth === 0 && bracketDepth === 0) {
            slashIndex = index;
        }
    }
    const main = slashIndex === -1 ? input : input.slice(0, slashIndex);
    const suffix = slashIndex === -1 ? "" : input.slice(slashIndex);
    return { parts: splitTopLevelSegments(main, ":"), suffix };
}

function rewriteShortHostPort(raw: string, newHostPort: string): string | null {
    const lead = raw.match(/^\s*/)?.[0] ?? "";
    const trail = raw.match(/\s*$/)?.[0] ?? "";
    const core = raw.slice(lead.length, raw.length - trail.length);
    const split = splitShortSyntax(core);
    if (!split) {
        return null;
    }
    const hostIndex = split.parts.length === 2 ? 0 : split.parts.length === 3 ? 1 : -1;
    if (hostIndex === -1) {
        return null;
    }
    if (split.parts[0].startsWith("[") && !split.parts[0].endsWith("]")) {
        return null;
    }
    const parts = [...split.parts];
    parts[hostIndex] = newHostPort;
    return lead + parts.join(":") + split.suffix + trail;
}

function errorInspection(service: string, message: string, fatal: boolean): PortErrorInspection {
    return { kind: "error", service, message, fatal };
}

function inspectShortPortItem(serviceName: string, item: unknown, raw: string, env: Record<string, string>): PortInspection | null {
    const split = splitShortSyntax(raw);
    if (!split) {
        return null;
    }
    const hostIndex = split.parts.length === 2 ? 0 : split.parts.length === 3 ? 1 : -1;
    if (hostIndex === -1) {
        return null;
    }
    if (split.parts[0].startsWith("[") && !split.parts[0].endsWith("]")) {
        return null;
    }
    const hostRaw = split.parts[hostIndex];
    if (hostRaw.length === 0) {
        return null;
    }
    let variableName: string | null = null;
    if (containsComposeVariable(hostRaw)) {
        const expression = parseHostVariableExpression(hostRaw);
        if (!expression) {
            return errorInspection(
                serviceName,
                "Unsupported compose variable expression in the host port of service '" +
                    serviceName +
                    "'; only ${VAR}, ${VAR:-default}, ${VAR-default} and $VAR are supported",
                true,
            );
        }
        variableName = expression.name;
        if (extractVariableNames(raw).filter((name) => name === variableName).length > 1) {
            return errorInspection(
                serviceName,
                "The compose variable '" +
                    variableName +
                    "' is also referenced elsewhere in the port mapping of service '" +
                    serviceName +
                    "'; edit the compose file to change it",
                true,
            );
        }
    }
    const protocolRaw = split.suffix.startsWith("/") ? split.suffix.slice(1) : "";
    const protocolExpanded = protocolRaw.length > 0 ? expandComposeValue(protocolRaw, env) : "";
    if (containsComposeVariable(protocolExpanded)) {
        return null;
    }
    const protocol = normalizePortProtocol(protocolExpanded);
    if (!protocol) {
        return null;
    }
    const expandedHost = expandComposeValue(hostRaw, env);
    const range = parsePortRangeText(expandedHost);
    if (!range || containsComposeVariable(expandedHost)) {
        if (variableName) {
            return errorInspection(
                serviceName,
                "The host port of service '" +
                    serviceName +
                    "' uses the compose variable '" +
                    variableName +
                    "' which is not set or invalid; set it in the stack .env or process environment before remapping",
                false,
            );
        }
        return null;
    }
    return { kind: "usage", service: serviceName, protocol, hostPort: range.text, variableName, item, short: true };
}

function inspectLongPortItem(serviceName: string, item: YAMLMap, env: Record<string, string>): PortInspection | null {
    const publishedPair = findPair(item, "published");
    const publishedNode = publishedPair?.value;
    if (!isScalar(publishedNode)) {
        return null;
    }
    const publishedRaw = publishedNode.value;
    if (publishedRaw === undefined || publishedRaw === null || publishedRaw === "") {
        return null;
    }
    if (typeof publishedRaw !== "string" && typeof publishedRaw !== "number") {
        return null;
    }
    let variableName: string | null = null;
    if (typeof publishedRaw === "string" && containsComposeVariable(publishedRaw)) {
        const expression = parseHostVariableExpression(publishedRaw);
        if (!expression) {
            return errorInspection(
                serviceName,
                "Unsupported compose variable expression in the host port of service '" +
                    serviceName +
                    "'; only ${VAR}, ${VAR:-default}, ${VAR-default} and $VAR are supported",
                true,
            );
        }
        variableName = expression.name;
        for (const key of ["target", "protocol", "host_ip", "hostIp"]) {
            const field = scalarValue(findPair(item, key)?.value);
            if (typeof field === "string" && extractVariableNames(field).includes(variableName)) {
                return errorInspection(
                    serviceName,
                    "The compose variable '" +
                        variableName +
                        "' is also referenced elsewhere in the port mapping of service '" +
                        serviceName +
                        "'; edit the compose file to change it",
                    true,
                );
            }
        }
    }
    const protocolRaw = scalarValue(findPair(item, "protocol")?.value);
    const protocolExpanded = typeof protocolRaw === "string" ? expandComposeValue(protocolRaw, env) : protocolRaw;
    if (containsComposeVariable(protocolExpanded)) {
        return null;
    }
    const protocol = normalizePortProtocol(protocolExpanded);
    if (!protocol) {
        return null;
    }
    const expandedPublished = typeof publishedRaw === "string" ? expandComposeValue(publishedRaw, env) : publishedRaw;
    if (containsComposeVariable(expandedPublished)) {
        if (variableName) {
            return errorInspection(
                serviceName,
                "The host port of service '" +
                    serviceName +
                    "' uses the compose variable '" +
                    variableName +
                    "' which is not set or invalid; set it in the stack .env or process environment before remapping",
                false,
            );
        }
        return null;
    }
    const range = parsePortRangeText(expandedPublished);
    if (!range) {
        if (variableName) {
            return errorInspection(
                serviceName,
                "The host port of service '" +
                    serviceName +
                    "' uses the compose variable '" +
                    variableName +
                    "' which is not set or invalid; set it in the stack .env or process environment before remapping",
                false,
            );
        }
        return null;
    }
    return { kind: "usage", service: serviceName, protocol, hostPort: range.text, variableName, item, short: false };
}

function inspectPortItem(serviceName: string, item: unknown, env: Record<string, string>): PortInspection | null {
    if (isScalar(item)) {
        const rawValue = item.value;
        if (typeof rawValue !== "string" && typeof rawValue !== "number") {
            return null;
        }
        return inspectShortPortItem(serviceName, item, String(rawValue), env);
    }
    if (isMap(item)) {
        return inspectLongPortItem(serviceName, item, env);
    }
    return null;
}

function inspectComposeDocument(doc: ReturnType<typeof parseDocument>, env: Record<string, string>): PortInspection[] {
    const inspections: PortInspection[] = [];
    const root = doc.contents;
    if (!isMap(root)) {
        return inspections;
    }
    const services = findPair(root, "services")?.value;
    if (!isMap(services)) {
        return inspections;
    }
    const serviceLimit = Math.min(services.items.length, MAX_SERVICES);
    for (let serviceIndex = 0; serviceIndex < serviceLimit; serviceIndex += 1) {
        const servicePair = services.items[serviceIndex];
        if (!isScalar(servicePair.key)) {
            continue;
        }
        const serviceName = typeof servicePair.key.value === "string" ? servicePair.key.value : String(servicePair.key.value ?? "");
        if (serviceName.length === 0) {
            continue;
        }
        const serviceNode = servicePair.value;
        if (!isMap(serviceNode)) {
            continue;
        }
        const ports = findPair(serviceNode, "ports")?.value;
        if (!isSeq(ports)) {
            continue;
        }
        const entryLimit = Math.min(ports.items.length, MAX_COMPOSE_PORT_ENTRIES);
        for (let entryIndex = 0; entryIndex < entryLimit; entryIndex += 1) {
            const inspected = inspectPortItem(serviceName, ports.items[entryIndex], env);
            if (inspected) {
                inspections.push(inspected);
            }
        }
    }
    return inspections;
}

function rewriteLongPublished(item: YAMLMap, entry: PortRemapEntry, newStart: number, newEnd: number): boolean {
    const publishedPair = findPair(item, "published");
    const publishedNode = publishedPair?.value;
    if (!isScalar(publishedNode)) {
        return false;
    }
    const publishedValue = publishedNode.value;
    if (publishedValue === undefined || publishedValue === null || publishedValue === "") {
        return false;
    }
    const nextValue: string | number =
        typeof publishedValue === "number" && newStart === newEnd ? Number(entry.newHostPort) : entry.newHostPort;
    publishedNode.value = nextValue;
    return true;
}

function countDocumentVariableReferences(node: unknown, counts: Map<string, number> = new Map()): Map<string, number> {
    if (isScalar(node)) {
        if (typeof node.value === "string") {
            for (const name of extractVariableNames(node.value)) {
                counts.set(name, (counts.get(name) ?? 0) + 1);
            }
        }
        return counts;
    }
    if (isMap(node)) {
        for (const pair of node.items) {
            countDocumentVariableReferences(pair.key, counts);
            countDocumentVariableReferences(pair.value, counts);
        }
        return counts;
    }
    if (isSeq(node)) {
        for (const item of node.items) {
            countDocumentVariableReferences(item, counts);
        }
        return counts;
    }
    return counts;
}

/**
 * Apply a port remap to a compose document and its stack .env text.
 *
 * A remap entry applies to every port of that service with the same protocol
 * and published host port, regardless of bind host IP. Host ports may be literal
 * numbers/ranges or driven by a single compose variable expression (${VAR},
 * ${VAR:-default}, ${VAR-default} or $VAR); variable-driven remaps update the
 * stack .env instead of the compose file. Mixed literal and variable bindings
 * of the same (service, protocol, hostPort) are rewritten together. Compound or
 * unsupported variable expressions, variables reused for another field of the
 * same entry, variables shared by differently remapped bindings and variables
 * locked by the server process environment are rejected.
 */
export function applyPortRemap(
    composeText: string,
    remap: readonly PortRemapEntry[],
    optionsInput?: PortRemapApplyOptions | Record<string, string>,
): PortRemapApplyResult {
    const entries = normalizeRemapEntries(remap);
    const options = normalizeApplyOptions(optionsInput);
    const envText = options.envText ?? null;
    if (entries.length === 0) {
        return { compose: composeText, env: envText, envChanged: false, carriedEnv: {} };
    }
    const globalEnvText = options.globalEnvText ?? null;
    const processEnvironment = options.processEnvironment ?? process.env;
    const lockEnvironment = options.lockEnvironment ?? processEnvironment;
    const environment = options.environment;
    const envMap = resolvePortRemapEnvironment(envText, globalEnvText, processEnvironment, environment);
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
    const services = findPair(root, "services")?.value;
    if (!isMap(services)) {
        throw new PortRemapError("The compose file has no services section");
    }
    for (const normalized of entries) {
        const serviceName = normalized.entry.service;
        const serviceNode = findPair(services, serviceName)?.value;
        if (!isMap(serviceNode)) {
            throw new PortRemapError("portRemap service '" + serviceName + "' was not found in the compose file");
        }
        const ports = findPair(serviceNode, "ports")?.value;
        if (!isSeq(ports)) {
            throw new PortRemapError("portRemap service '" + serviceName + "' has no ports to change");
        }
        if (ports.items.length > MAX_COMPOSE_PORT_ENTRIES) {
            throw new PortRemapError("Service '" + serviceName + "' has too many port entries to remap");
        }
    }
    const inspections = inspectComposeDocument(doc, envMap);
    // Capture document-wide variable references before any binding is rewritten so
    // literal mode cannot hide a variable that is also referenced elsewhere.
    const documentReferences = countDocumentVariableReferences(doc.contents);
    const targetedServices = new Set(entries.map((item) => item.entry.service));
    for (const inspection of inspections) {
        if (inspection.kind === "error" && inspection.fatal && targetedServices.has(inspection.service)) {
            throw new PortRemapError(inspection.message);
        }
    }
    const nonFatalErrors = new Map<string, string>();
    for (const inspection of inspections) {
        if (inspection.kind === "error" && !nonFatalErrors.has(inspection.service)) {
            nonFatalErrors.set(inspection.service, inspection.message);
        }
    }
    const matchedNewByInspection = new Map<PortUsageInspection, string>();
    const envUpdates = new Map<string, string>();
    const rewrittenItems = new Set<unknown>();
    let composeChanged = false;
    const literalHostPorts = options.literalHostPorts === true;
    for (const normalized of entries) {
        const entry = normalized.entry;
        const candidates = inspections.filter(
            (inspection): inspection is PortUsageInspection =>
                inspection.kind === "usage" &&
                inspection.service === entry.service &&
                inspection.protocol === entry.protocol &&
                inspection.hostPort === entry.hostPort,
        );
        if (candidates.length === 0) {
            const serviceError = nonFatalErrors.get(entry.service);
            if (serviceError) {
                throw new PortRemapError(serviceError);
            }
            throw new PortRemapError(
                "portRemap entry for service '" +
                    entry.service +
                    "' host port " +
                    entry.hostPort +
                    " does not match any port in the compose file",
            );
        }
        for (const usage of candidates) {
            matchedNewByInspection.set(usage, entry.newHostPort);
            if (usage.variableName) {
                const existing = envUpdates.get(usage.variableName);
                if (existing !== undefined && existing !== entry.newHostPort) {
                    throw new PortRemapError(
                        "The compose variable '" +
                            usage.variableName +
                            "' is used by multiple host port bindings and must be remapped to the same host port",
                    );
                }
                envUpdates.set(usage.variableName, entry.newHostPort);
                if (!literalHostPorts) {
                    continue;
                }
            }
            if (rewrittenItems.has(usage.item)) {
                continue;
            }
            if (usage.short) {
                if (!isScalar(usage.item)) {
                    continue;
                }
                const rawValue = usage.item.value;
                if (typeof rawValue !== "string" && typeof rawValue !== "number") {
                    continue;
                }
                const rewritten = rewriteShortHostPort(String(rawValue), entry.newHostPort);
                if (rewritten === null) {
                    throw new PortRemapError(
                        "portRemap entry for service '" +
                            entry.service +
                            "' host port " +
                            entry.hostPort +
                            " could not rewrite the port mapping",
                    );
                }
                usage.item.value = rewritten;
                rewrittenItems.add(usage.item);
                composeChanged = true;
            } else if (isMap(usage.item)) {
                if (rewriteLongPublished(usage.item, entry, normalized.newStart, normalized.newEnd)) {
                    rewrittenItems.add(usage.item);
                    composeChanged = true;
                }
            }
        }
    }
    const allowedVariableOccurrences = new Map<string, number>();
    for (const inspection of inspections) {
        if (inspection.kind === "usage" && inspection.variableName !== null) {
            const target = envUpdates.get(inspection.variableName);
            if (target !== undefined && matchedNewByInspection.get(inspection) === target) {
                allowedVariableOccurrences.set(inspection.variableName, (allowedVariableOccurrences.get(inspection.variableName) ?? 0) + 1);
            }
        }
    }
    for (const [variableName, newHostPort] of envUpdates) {
        for (const inspection of inspections) {
            if (inspection.kind === "usage" && inspection.variableName === variableName) {
                if (matchedNewByInspection.get(inspection) !== newHostPort) {
                    throw new PortRemapError(
                        "The compose variable '" +
                            variableName +
                            "' is used by another host port binding that is not remapped to the same host port; remap every binding using it to the same value",
                    );
                }
            }
        }
        if ((documentReferences.get(variableName) ?? 0) > (allowedVariableOccurrences.get(variableName) ?? 0)) {
            throw new PortRemapError(
                "The compose variable '" +
                    variableName +
                    "' is also referenced outside the host-published port bindings being remapped; edit the compose file to change it manually",
            );
        }
        if (!literalHostPorts && hasProcessEnvVariable(lockEnvironment, variableName)) {
            throw new PortRemapError(
                "Cannot remap the compose variable '" +
                    variableName +
                    "' because it is locked in the server process environment; unset it or edit the stack .env manually",
            );
        }
    }
    const carriedEnv: Record<string, string> = {};
    for (const variableName of envUpdates.keys()) {
        if (Object.prototype.hasOwnProperty.call(envMap, variableName)) {
            carriedEnv[variableName] = envMap[variableName];
        }
    }
    let nextEnvText: string | null = envText;
    let envChanged = false;
    if (envUpdates.size > 0) {
        nextEnvText = updateEnvText(envText, envUpdates);
        envChanged = true;
    }
    let output: string;
    if (!composeChanged) {
        output = composeText;
    } else {
        try {
            output = doc.toString();
        } catch (error) {
            throw new PortRemapError("Unable to serialize the remapped compose file: " + messageOf(error));
        }
    }
    let finalDoc: ReturnType<typeof parseDocument>;
    try {
        finalDoc = parseDocument(output);
    } catch (error) {
        throw new PortRemapError("The remapped compose file is invalid: " + messageOf(error));
    }
    if (finalDoc.errors.length > 0) {
        throw new PortRemapError("The remapped compose file is invalid: " + finalDoc.errors[0].message);
    }
    const updatedEnvValues = envChanged ? parseDotenv(nextEnvText ?? "") : {};
    const projectedEnvironment = { ...environment, ...updatedEnvValues };
    const projectedEnv = resolvePortRemapEnvironment(nextEnvText, globalEnvText, processEnvironment, projectedEnvironment);
    const finalInspections = inspectComposeDocument(finalDoc, projectedEnv);
    const finalUsages = finalInspections.filter((inspection): inspection is PortUsageInspection => inspection.kind === "usage");
    for (const normalized of entries) {
        const entry = normalized.entry;
        const found = finalUsages.some(
            (usage) => usage.service === entry.service && usage.protocol === entry.protocol && usage.hostPort === entry.newHostPort,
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
                .filter((other) => other !== normalized && other.entry.service === entry.service && other.entry.protocol === entry.protocol)
                .map((other) => other.entry.newHostPort),
        );
        if (otherTargets.has(entry.hostPort)) {
            // Another entry legitimately creates this host port as its new value.
            continue;
        }
        const leftover = finalUsages.some(
            (usage) => usage.service === entry.service && usage.protocol === entry.protocol && usage.hostPort === entry.hostPort,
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
    return { compose: output, env: nextEnvText, envChanged, carriedEnv };
}

/**
 * Rewrite the compose document for a port remap and return the resulting text.
 * Use applyPortRemap when the updated stack .env content is needed (variable
 * driven host ports are written into .env rather than into the compose file).
 */
export function applyPortRemapToCompose(
    composeText: string,
    remap: readonly PortRemapEntry[],
    optionsInput?: PortRemapApplyOptions | Record<string, string>,
): string {
    const entries = normalizeRemapEntries(remap);
    if (entries.length === 0) {
        return composeText;
    }
    return applyPortRemap(
        composeText,
        entries.map((item) => item.entry),
        optionsInput,
    ).compose;
}

/**
 * Apply a port remap to a collected stack text file map: the root compose file is
 * rewritten and a variable-driven remap creates or updates the root .env in the
 * returned files map. Other files are left untouched.
 */
export function applyPortRemapToFiles(
    files: Record<string, string>,
    remap: readonly PortRemapEntry[],
    optionsInput?: PortRemapApplyOptions | Record<string, string>,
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
    const options = normalizeApplyOptions(optionsInput);
    const fileEnvText = Object.prototype.hasOwnProperty.call(files, STACK_ENV_FILE_NAME) ? files[STACK_ENV_FILE_NAME] : null;
    const envText = options.envText !== undefined ? options.envText : fileEnvText;
    const result = applyPortRemap(
        files[rootName],
        entries.map((item) => item.entry),
        { ...options, envText },
    );
    const nextFiles: Record<string, string> = { ...files, [rootName]: result.compose };
    if (result.envChanged && result.env !== null) {
        nextFiles[STACK_ENV_FILE_NAME] = result.env;
    }
    return nextFiles;
}
