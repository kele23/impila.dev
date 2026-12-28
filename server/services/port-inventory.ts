import fs from "node:fs";
import * as path from "node:path";
import { parseDocument } from "yaml";
import { getComposeCommandArgs } from "../../common/compose-command";
import {
    MAX_PORT_REMAP_ENTRIES,
    bindingsConflict,
    findPortConflicts,
    normalizeHostIp,
    normalizePortProtocol,
    parseLongPortMapping,
    parsePortRangeText,
    parseShortPortMapping,
    suggestHostPort,
    validateRemapHostPort,
    type NormalizedPortRemap,
    type ParsedPortBinding,
    type PortBinding,
    type PortConflict,
    type PortInventoryEntry,
    type PortInventoryWarning,
    type PortRemapEntry,
} from "../../common/ports";
import { RUNNING, acceptedComposeFileNames } from "../../common/util-common";
import type { PeerRow } from "../db/repositories";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { runCommand } from "./commands";
import { STACK_NAME_RE } from "./files";
import { peerSupportsPortInventory } from "./peers";

const COMMAND_TIMEOUT_MS = 30_000;
// One remote node may run up to INVENTORY_CONCURRENCY compose-config commands
// (30s each) plus static fallbacks, so the peer call timeout covers a full scan.
const PEER_PORTS_TIMEOUT_MS = 120_000;
const MAX_BINDINGS_PER_NODE = 1000;
const MAX_WARNINGS_PER_NODE = 200;
const MAX_SERVICES = 2048;
const MAX_PORT_ENTRIES_PER_SERVICE = 4096;
const INVENTORY_CONCURRENCY = 4;

export type NodePortInventoryStatus = "local" | "online" | "offline" | "unreachable" | "unsupported";

/** Inventory snapshot exported by the local node and consumed by peers. */
export interface PortInventorySnapshot {
    nodeId: string;
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
}

/** Cluster-wide port map row for one node (local or paired). */
export interface OpsPortsNode {
    nodeId: string;
    name: string;
    status: NodePortInventoryStatus;
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
}

/** Port inventory fetched from one node, with the node availability status. */
export interface NodePortInventory {
    status: NodePortInventoryStatus;
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
}

/** Conflict preview for a move between two nodes. */
export interface MoveStackPortsPreview {
    supported: boolean;
    conflicts: PortConflict[];
    sourceWarnings: PortInventoryWarning[];
    targetWarnings: PortInventoryWarning[];
}

/** Raised when a compose document/window cannot be parsed for port extraction. */
export class ComposePortParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ComposePortParseError";
    }
}

interface StackLike {
    name?: string;
    path?: string;
    status?: number;
    isManagedByDockge?: boolean;
    getComposeOptions?: (command: string, ...extraOptions: string[]) => string[];
}

interface ExtractedBindings {
    bindings: PortBinding[];
    warnings: string[];
    truncated: boolean;
}

interface PortEntryOutcome {
    binding?: ParsedPortBinding;
    warning?: string;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayValue(value: unknown): string {
    let text: string;
    if (typeof value === "string") {
        text = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
        text = String(value);
    } else {
        try {
            text = JSON.stringify(value) ?? String(value);
        } catch {
            text = String(value);
        }
    }
    return text.length > 160 ? text.slice(0, 160) + "..." : text;
}

function localNodeIdentity(runtime: Runtime): { nodeId: string; name: string } {
    try {
        const info = runtime.nodeIdentity.getLocalInfo();
        const nodeId = typeof info.nodeId === "string" && info.nodeId.length > 0 ? info.nodeId : "local";
        const name = typeof info.name === "string" && info.name.length > 0 ? info.name : nodeId;
        return { nodeId, name };
    } catch {
        return { nodeId: "local", name: "Local" };
    }
}

function peerDisplayName(peer: PeerRow): string {
    if (typeof peer.name === "string" && peer.name.length > 0) {
        return peer.name;
    }
    if (typeof peer.remote_name === "string" && peer.remote_name.length > 0) {
        return peer.remote_name;
    }
    return peer.node_id;
}

const HOST_PATH_PATTERN = /(?:[A-Za-z]:\\[^\s"'`]+|(?:\/[A-Za-z0-9._-]+){2,})/g;

/** Remove host filesystem paths from a message before exposing it to clients or peers. */
export function redactHostPaths(message: string): string {
    return message.replace(HOST_PATH_PATTERN, "[path]");
}

function safeErrorCode(error: unknown): string {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? " (" + code + ")" : "";
}

function addWarning(warnings: PortInventoryWarning[], stackName: string, message: string): void {
    if (warnings.length >= MAX_WARNINGS_PER_NODE) {
        return;
    }
    const trimmed = redactHostPaths(message.length > 1000 ? message.slice(0, 1000) : message);
    warnings.push({ stackName, message: trimmed });
}

function parseEnvFile(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        let trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
            continue;
        }
        if (trimmed.startsWith("export ")) {
            trimmed = trimmed.slice("export ".length).trim();
        }
        const equals = trimmed.indexOf("=");
        if (equals <= 0) {
            continue;
        }
        const key = trimmed.slice(0, equals).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            continue;
        }
        let value = trimmed.slice(equals + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
            value = value
                .slice(1, -1)
                .replace(/\\n/g, "\n")
                .replace(/\\r/g, "\r")
                .replace(/\\t/g, "\t")
                .replace(/\\"/g, '"')
                .replace(/\\\\/g, "\\");
        } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
            value = value.slice(1, -1);
        } else {
            const comment = value.indexOf(" #");
            if (comment !== -1) {
                value = value.slice(0, comment).trim();
            }
        }
        env[key] = value;
    }
    return env;
}

function buildStackEnv(stacksDir: string, stackPath: string): Record<string, string> {
    const env: Record<string, string> = {};
    if (stacksDir) {
        try {
            const globalEnvPath = path.join(stacksDir, "global.env");
            if (fs.existsSync(globalEnvPath)) {
                Object.assign(env, parseEnvFile(fs.readFileSync(globalEnvPath, "utf8")));
            }
        } catch {
            // Ignore an unreadable global.env: stack .env and the process environment still apply.
        }
    }
    try {
        const stackEnvPath = path.join(stackPath, ".env");
        if (fs.existsSync(stackEnvPath)) {
            Object.assign(env, parseEnvFile(fs.readFileSync(stackEnvPath, "utf8")));
        }
    } catch {
        // Ignore an unreadable stack .env.
    }
    // Compose gives the shell environment priority over both env files.
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") {
            env[key] = value;
        }
    }
    return env;
}

const VARIABLE_PATTERN = /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:\?|\?|:\+|\+)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

function hasVariableSyntax(text: string): boolean {
    return /\$(?:\{|[A-Za-z_])/.test(text);
}

/** Expand compose-style variable references; unknown variables stay verbatim so callers can warn. */
export function expandComposeValue(input: string, env: Record<string, string>): string {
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

function isContainerOnlyShortMapping(text: string): boolean {
    let main = text;
    const slash = main.lastIndexOf("/");
    if (slash !== -1) {
        main = main.slice(0, slash);
    }
    if (main.startsWith("[")) {
        const close = main.indexOf("]");
        if (close === -1) {
            return false;
        }
        const rest = main.slice(close + 1);
        if (!rest.startsWith(":")) {
            return false;
        }
        const parts = rest.slice(1).split(":");
        if (parts.length === 1) {
            return parsePortRangeText(parts[0]) !== null;
        }
        if (parts.length === 2) {
            return parts[0] === "" && parsePortRangeText(parts[1]) !== null;
        }
        return false;
    }
    const parts = main.split(":");
    if (parts.length === 1) {
        return parsePortRangeText(parts[0]) !== null;
    }
    if (parts.length === 2) {
        return parts[0] === "" && parsePortRangeText(parts[1]) !== null;
    }
    if (parts.length === 3) {
        return parts[1] === "" && parsePortRangeText(parts[2]) !== null;
    }
    return false;
}

function parsePortEntry(service: string, rawEntry: unknown, env: Record<string, string>, expandVariables: boolean): PortEntryOutcome {
    if (typeof rawEntry === "string" || typeof rawEntry === "number") {
        const rawText = String(rawEntry).trim();
        if (rawText.length === 0) {
            return { warning: "Service '" + service + "': empty port mapping" };
        }
        const expanded = expandVariables ? expandComposeValue(rawText, env) : rawText;
        if (hasVariableSyntax(expanded)) {
            return {
                warning: "Service '" + service + "': port mapping uses an unresolved variable: " + displayValue(expanded),
            };
        }
        const parsed = parseShortPortMapping(expanded);
        if (parsed) {
            return { binding: parsed };
        }
        if (isContainerOnlyShortMapping(expanded)) {
            return {};
        }
        return { warning: "Service '" + service + "': malformed port mapping: " + displayValue(expanded) };
    }
    if (isPlainObject(rawEntry)) {
        const record: Record<string, unknown> = { ...rawEntry };
        let variableDriven = false;
        for (const key of ["published", "target", "protocol", "host_ip", "hostIp"]) {
            const value = record[key];
            if (typeof value === "string") {
                const expanded = expandVariables ? expandComposeValue(value, env) : value;
                record[key] = expanded;
                if (hasVariableSyntax(expanded)) {
                    variableDriven = true;
                }
            }
        }
        if (record.published === undefined || record.published === null || record.published === "") {
            // Container-only mapping: Docker picks an ephemeral host port.
            return {};
        }
        if (variableDriven) {
            return {
                warning: "Service '" + service + "': port mapping uses an unresolved variable: " + displayValue(rawEntry),
            };
        }
        const parsed = parseLongPortMapping(record);
        if (parsed) {
            return { binding: parsed };
        }
        return { warning: "Service '" + service + "': malformed long-syntax port mapping: " + displayValue(rawEntry) };
    }
    return { warning: "Service '" + service + "': malformed port entry: " + displayValue(rawEntry) };
}

function extractBindingsFromServices(
    services: unknown,
    env: Record<string, string>,
    expandVariables: boolean,
    maxBindings: number,
): ExtractedBindings {
    const bindings: PortBinding[] = [];
    const warnings: string[] = [];
    let truncated = false;
    if (!isPlainObject(services)) {
        return { bindings, warnings, truncated };
    }
    const serviceNames = Object.keys(services);
    if (serviceNames.length > MAX_SERVICES) {
        warnings.push("Compose configuration has more than " + MAX_SERVICES + " services; the port inventory is incomplete");
    }
    const serviceLimit = Math.min(serviceNames.length, MAX_SERVICES);
    for (let serviceIndex = 0; serviceIndex < serviceLimit; serviceIndex += 1) {
        const serviceName = serviceNames[serviceIndex];
        const service = services[serviceName];
        if (!isPlainObject(service)) {
            continue;
        }
        const rawPorts = service.ports;
        if (rawPorts === undefined || rawPorts === null) {
            continue;
        }
        if (!Array.isArray(rawPorts)) {
            warnings.push("Service '" + serviceName + "': ports must be a list");
            continue;
        }
        if (rawPorts.length > MAX_PORT_ENTRIES_PER_SERVICE) {
            warnings.push("Service '" + serviceName + "': port list truncated at " + MAX_PORT_ENTRIES_PER_SERVICE + " entries");
        }
        const entryLimit = Math.min(rawPorts.length, MAX_PORT_ENTRIES_PER_SERVICE);
        for (let entryIndex = 0; entryIndex < entryLimit; entryIndex += 1) {
            if (bindings.length >= maxBindings) {
                truncated = true;
                break;
            }
            const outcome = parsePortEntry(serviceName, rawPorts[entryIndex], env, expandVariables);
            if (outcome.binding) {
                bindings.push({ service: serviceName, ...outcome.binding });
            } else if (outcome.warning) {
                warnings.push(outcome.warning);
            }
        }
        if (truncated) {
            break;
        }
    }
    return { bindings, warnings, truncated };
}

function extractConfigBindings(config: unknown): ExtractedBindings {
    if (!isPlainObject(config)) {
        return { bindings: [], warnings: [], truncated: false };
    }
    return extractBindingsFromServices(config.services, {}, false, MAX_BINDINGS_PER_NODE);
}

/** Extract host-published bindings from a resolved `docker compose config` JSON object. */
export function extractPortBindingsFromComposeConfig(config: unknown): PortBinding[] {
    return extractConfigBindings(config).bindings;
}

/**
 * Statically extract host-published bindings from compose YAML text, expanding variables
 * from the given environment. Variable-driven or malformed entries are skipped with warnings.
 */
export function extractComposePortBindings(
    composeText: string,
    env: Record<string, string> = {},
): { bindings: PortBinding[]; warnings: string[] } {
    let doc: ReturnType<typeof parseDocument>;
    try {
        doc = parseDocument(composeText);
    } catch (error) {
        throw new ComposePortParseError("Unable to parse the compose file: " + messageOf(error));
    }
    if (doc.errors.length > 0) {
        throw new ComposePortParseError("Unable to parse the compose file: " + doc.errors[0].message);
    }
    let value: unknown;
    try {
        value = doc.toJS();
    } catch (error) {
        throw new ComposePortParseError("Unable to parse the compose file: " + messageOf(error));
    }
    if (!isPlainObject(value)) {
        return { bindings: [], warnings: [] };
    }
    const extracted = extractBindingsFromServices(value.services, env, true, MAX_BINDINGS_PER_NODE);
    const warnings = [...extracted.warnings];
    if (extracted.truncated) {
        warnings.push("Port inventory truncated at " + MAX_BINDINGS_PER_NODE + " bindings");
    }
    return { bindings: extracted.bindings, warnings };
}

async function collectStackBindings(
    stackName: string,
    stack: StackLike,
    stacksDir: string,
    maxBindings: number,
): Promise<{ bindings: PortBinding[]; warnings: string[] }> {
    const warnings: string[] = [];
    const stackPath =
        typeof stack.path === "string" && stack.path.length > 0 ? stack.path : stacksDir ? path.join(stacksDir, stackName) : "";
    if (stackPath) {
        let args: string[] = [];
        if (typeof stack.getComposeOptions === "function") {
            try {
                args = stack.getComposeOptions("config", "--format", "json");
            } catch {
                args = [];
            }
        }
        if (!Array.isArray(args) || args.length === 0) {
            args = getComposeCommandArgs("config", ["--format", "json"], {
                globalEnv: stacksDir ? fs.existsSync(path.join(stacksDir, "global.env")) : false,
                stackEnv: fs.existsSync(path.join(stackPath, ".env")),
            });
        }
        try {
            const res = await runCommand("docker", args, { cwd: stackPath, timeoutMs: COMMAND_TIMEOUT_MS });
            if (!res.error && res.code === 0 && res.stdout) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(res.stdout);
                } catch {
                    parsed = undefined;
                }
                if (isPlainObject(parsed)) {
                    const extracted = extractConfigBindings(parsed);
                    const configWarnings = [...extracted.warnings];
                    if (extracted.truncated) {
                        configWarnings.push("Port inventory truncated at " + MAX_BINDINGS_PER_NODE + " bindings");
                    }
                    return { bindings: extracted.bindings, warnings: configWarnings };
                }
            }
        } catch (error) {
            log.debug("ports", "compose config failed for stack " + stackName + ": " + messageOf(error));
        }
    }
    if (!stackPath) {
        warnings.push("Unable to locate the stack directory");
        return { bindings: [], warnings };
    }
    let composePath = "";
    for (const name of acceptedComposeFileNames) {
        const candidate = path.join(stackPath, name);
        if (fs.existsSync(candidate)) {
            composePath = candidate;
            break;
        }
    }
    if (!composePath) {
        warnings.push("No compose file found");
        return { bindings: [], warnings };
    }
    let text: string;
    try {
        text = fs.readFileSync(composePath, "utf8");
    } catch (error) {
        warnings.push("Unable to read the compose file" + safeErrorCode(error));
        return { bindings: [], warnings };
    }
    const env = buildStackEnv(stacksDir, stackPath);
    try {
        const extracted = extractComposePortBindings(text, env);
        const bindings = extracted.bindings.length > maxBindings ? extracted.bindings.slice(0, maxBindings) : extracted.bindings;
        if (extracted.bindings.length > maxBindings) {
            warnings.push("Port inventory truncated at " + maxBindings + " bindings");
        }
        return { bindings, warnings: [...extracted.warnings, ...warnings] };
    } catch (error) {
        warnings.push("Unable to parse the compose file" + safeErrorCode(error));
        return { bindings: [], warnings };
    }
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    let next = 0;
    const count = Math.max(1, Math.min(limit, items.length));
    const runners: Promise<void>[] = [];
    for (let index = 0; index < count; index += 1) {
        runners.push(
            (async () => {
                while (next < items.length) {
                    const current = next;
                    next += 1;
                    results[current] = await worker(items[current]);
                }
            })(),
        );
    }
    await Promise.all(runners);
    return results;
}

/** Derive the host port inventory of this node from its managed stacks. */
export async function getLocalPortInventory(runtime: Runtime): Promise<PortInventorySnapshot> {
    const identity = localNodeIdentity(runtime);
    const entries: PortInventoryEntry[] = [];
    const warnings: PortInventoryWarning[] = [];
    const stacksDir = typeof runtime.config?.stacksDir === "string" ? runtime.config.stacksDir : "";
    let stackList: Map<string, unknown>;
    try {
        if (typeof runtime.stackService.getStackList !== "function") {
            return { nodeId: identity.nodeId, entries, warnings };
        }
        stackList = await runtime.stackService.getStackList();
    } catch (error) {
        log.warn("ports", "Failed to list stacks for the port inventory: " + messageOf(error));
        return { nodeId: identity.nodeId, entries, warnings };
    }
    if (!(stackList instanceof Map)) {
        return { nodeId: identity.nodeId, entries, warnings };
    }
    const stacks: Array<{ name: string; stack: StackLike }> = [];
    for (const [key, raw] of stackList) {
        if (!raw || typeof raw !== "object") {
            continue;
        }
        const stack = raw as StackLike;
        if (stack.isManagedByDockge === false) {
            continue;
        }
        const name = typeof stack.name === "string" && stack.name.length > 0 ? stack.name : typeof key === "string" ? key : "";
        if (name.length === 0) {
            continue;
        }
        stacks.push({ name, stack });
    }
    const collected = await mapWithConcurrency(stacks, INVENTORY_CONCURRENCY, async ({ name, stack }) => {
        const running = stack.status === RUNNING;
        const result = await collectStackBindings(name, stack, stacksDir, MAX_BINDINGS_PER_NODE);
        return { name, running, ...result };
    });
    let truncated = false;
    for (const stack of collected) {
        for (const warning of stack.warnings) {
            addWarning(warnings, stack.name, warning);
        }
        if (truncated) {
            continue;
        }
        for (const binding of stack.bindings) {
            if (entries.length >= MAX_BINDINGS_PER_NODE) {
                truncated = true;
                addWarning(warnings, stack.name, "Port inventory truncated at " + MAX_BINDINGS_PER_NODE + " bindings");
                break;
            }
            entries.push({ ...binding, stackName: stack.name, running: stack.running });
        }
    }
    return { nodeId: identity.nodeId, entries, warnings };
}

function sanitizeInventoryEntry(raw: unknown): PortInventoryEntry | null {
    if (!isPlainObject(raw)) {
        return null;
    }
    const service = typeof raw.service === "string" ? raw.service : "";
    const stackName = typeof raw.stackName === "string" ? raw.stackName : "";
    if (service.length === 0 || stackName.length === 0 || service.length > 256 || stackName.length > 256) {
        return null;
    }
    const protocol = normalizePortProtocol(raw.protocol);
    if (!protocol) {
        return null;
    }
    const range = parsePortRangeText(raw.hostPort);
    if (!range) {
        return null;
    }
    let hostIp: string | null = null;
    if (raw.hostIp !== undefined && raw.hostIp !== null) {
        if (typeof raw.hostIp !== "string") {
            return null;
        }
        hostIp = normalizeHostIp(raw.hostIp);
    }
    if (raw.running !== undefined && typeof raw.running !== "boolean") {
        return null;
    }
    const entry: PortInventoryEntry = {
        stackName,
        service,
        protocol,
        hostIp,
        hostStart: range.start,
        hostEnd: range.end,
        hostPort: range.text,
        running: raw.running === true,
    };
    if (
        typeof raw.containerStart === "number" &&
        Number.isInteger(raw.containerStart) &&
        raw.containerStart >= 1 &&
        raw.containerStart <= 65535
    ) {
        entry.containerStart = raw.containerStart;
    }
    if (typeof raw.containerEnd === "number" && Number.isInteger(raw.containerEnd) && raw.containerEnd >= 1 && raw.containerEnd <= 65535) {
        entry.containerEnd = raw.containerEnd;
    }
    return entry;
}

function sanitizeInventoryWarning(raw: unknown): PortInventoryWarning | null {
    if (!isPlainObject(raw)) {
        return null;
    }
    if (typeof raw.stackName !== "string" || typeof raw.message !== "string") {
        return null;
    }
    const stackName = raw.stackName.length > 256 ? raw.stackName.slice(0, 256) : raw.stackName;
    const message = redactHostPaths(raw.message.length > 1000 ? raw.message.slice(0, 1000) : raw.message);
    return { stackName, message };
}

function callPeerPorts(runtime: Runtime, nodeId: string, timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve({ ok: false, msg: "Port inventory request timed out" });
        }, timeoutMs);
        timer.unref?.();
        const finish = (value: unknown) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(isPlainObject(value) ? value : { ok: false, msg: "Invalid port inventory response" });
        };
        try {
            runtime.peerManager.call(
                nodeId,
                "nodePorts",
                [],
                (replyArgs: unknown[]) => {
                    const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                    finish(first);
                },
                timeoutMs,
            );
        } catch (error) {
            finish({ ok: false, msg: messageOf(error) });
        }
    });
}

async function fetchPeerPortInventory(runtime: Runtime, nodeId: string): Promise<NodePortInventory> {
    let row: PeerRow | undefined;
    try {
        row = runtime.peers.get(nodeId);
    } catch {
        row = undefined;
    }
    if (!row) {
        return { status: "offline", entries: [], warnings: [] };
    }
    let online = false;
    try {
        online = runtime.peerManager.hasPeer(nodeId) && runtime.peerManager.getStatus(nodeId) === "online";
    } catch {
        online = false;
    }
    if (!online) {
        return { status: "offline", entries: [], warnings: [] };
    }
    if (!peerSupportsPortInventory(runtime, nodeId)) {
        return { status: "unsupported", entries: [], warnings: [] };
    }
    const reply = await callPeerPorts(runtime, nodeId, PEER_PORTS_TIMEOUT_MS);
    if (reply.ok !== true || !isPlainObject(reply.ports)) {
        // The peer advertised port-inventory-v1 but did not return a usable
        // inventory: callers must treat this as an error (fail closed), never as
        // an unsupported node that can silently skip the conflict check.
        return { status: "unreachable", entries: [], warnings: [] };
    }
    const ports = reply.ports;
    const entries: PortInventoryEntry[] = [];
    if (Array.isArray(ports.entries)) {
        for (const raw of ports.entries) {
            if (entries.length >= MAX_BINDINGS_PER_NODE) {
                break;
            }
            const entry = sanitizeInventoryEntry(raw);
            if (entry) {
                entries.push(entry);
            }
        }
    }
    const warnings: PortInventoryWarning[] = [];
    if (Array.isArray(ports.warnings)) {
        for (const raw of ports.warnings) {
            if (warnings.length >= MAX_WARNINGS_PER_NODE) {
                break;
            }
            const warning = sanitizeInventoryWarning(raw);
            if (warning) {
                warnings.push(warning);
            }
        }
    }
    return { status: "online", entries, warnings };
}

/** Fetch the port inventory of the local node ("") or a paired peer. */
export async function getNodePortInventory(runtime: Runtime, nodeId: string): Promise<NodePortInventory> {
    if (nodeId === "") {
        const snapshot = await getLocalPortInventory(runtime);
        return { status: "local", entries: snapshot.entries, warnings: snapshot.warnings };
    }
    return fetchPeerPortInventory(runtime, nodeId);
}

/** True when an inventory status means the node returned a usable inventory. */
export function isPortInventorySupported(status: NodePortInventoryStatus): boolean {
    return status === "local" || status === "online";
}

/** True when a node advertised port-inventory-v1 but its inventory could not be read. */
export function isPortInventoryUnreachable(status: NodePortInventoryStatus): boolean {
    return status === "unreachable";
}

/** Shared error message for a node that advertises the capability but failed to return an inventory. */
export function describeUnreachablePortInventory(role: "source" | "target"): string {
    return "Unable to read the port inventory of the " + role + " node";
}

/** Cluster-wide port map: the local node plus every paired peer. */
export async function getOpsPorts(runtime: Runtime): Promise<OpsPortsNode[]> {
    const identity = localNodeIdentity(runtime);
    const localSnapshot = await getLocalPortInventory(runtime);
    const localNode: OpsPortsNode = {
        nodeId: identity.nodeId,
        name: identity.name,
        status: "local",
        entries: localSnapshot.entries,
        warnings: localSnapshot.warnings,
    };
    let peers: PeerRow[] = [];
    try {
        peers = runtime.peers.list();
    } catch (error) {
        log.warn("ports", "Failed to list peers for the port inventory: " + messageOf(error));
    }
    const remote = await Promise.all(
        peers.map(async (peer) => {
            const inventory = await fetchPeerPortInventory(runtime, peer.node_id);
            const node: OpsPortsNode = {
                nodeId: peer.node_id,
                name: peerDisplayName(peer),
                status: inventory.status,
                entries: inventory.entries,
                warnings: inventory.warnings,
            };
            return node;
        }),
    );
    return [localNode, ...remote];
}

/** Convert an inventory entry into a plain binding. */
export function portBindingFromEntry(entry: PortInventoryEntry): PortBinding {
    const binding: PortBinding = {
        service: entry.service,
        protocol: entry.protocol,
        hostIp: entry.hostIp,
        hostStart: entry.hostStart,
        hostEnd: entry.hostEnd,
        hostPort: entry.hostPort,
    };
    if (entry.containerStart !== undefined) {
        binding.containerStart = entry.containerStart;
    }
    if (entry.containerEnd !== undefined) {
        binding.containerEnd = entry.containerEnd;
    }
    return binding;
}

function bindingKey(service: string, protocol: string, hostPort: string): string {
    return service + "\u0000" + protocol + "\u0000" + hostPort;
}

function canonicalBindingHostPort(binding: PortBinding): string {
    return parsePortRangeText(binding.hostPort)?.text ?? binding.hostPort;
}

/**
 * Validate a proposed port remap against the source stack bindings and the target
 * entries: every remap must match a source binding, keep the same range length,
 * not collide with a running target stack and not duplicate another binding of
 * the same stack. An entry applies to every binding of that service with that
 * protocol and published host port (any host IP). Returns the normalized remap
 * list or throws on the first error.
 */
export function validatePortRemap(
    remap: readonly PortRemapEntry[],
    sourceBindings: readonly PortBinding[],
    targetEntries: readonly PortInventoryEntry[],
    options: { excludeStack?: string } = {},
): NormalizedPortRemap[] {
    if (remap.length > MAX_PORT_REMAP_ENTRIES) {
        throw new Error("portRemap accepts at most " + MAX_PORT_REMAP_ENTRIES + " entries");
    }
    const target =
        options.excludeStack === undefined ? targetEntries : targetEntries.filter((entry) => entry.stackName !== options.excludeStack);
    const remapByKey = new Map<string, NormalizedPortRemap>();
    const normalized: NormalizedPortRemap[] = [];
    for (const entry of remap) {
        const service = typeof entry.service === "string" ? entry.service.trim() : "";
        if (service.length === 0) {
            throw new Error("portRemap entry is missing a service name");
        }
        const protocol = normalizePortProtocol(entry.protocol);
        if (!protocol) {
            throw new Error("Invalid protocol in portRemap for service '" + service + "'");
        }
        const oldRange = parsePortRangeText(entry.hostPort);
        if (!oldRange) {
            throw new Error("Invalid host port '" + String(entry.hostPort) + "' in portRemap for service '" + service + "'");
        }
        const validation = validateRemapHostPort(oldRange.text, entry.newHostPort);
        if (!validation.ok) {
            throw new Error("Invalid portRemap for service '" + service + "': " + validation.reason);
        }
        const key = bindingKey(service, protocol, oldRange.text);
        if (remapByKey.has(key)) {
            throw new Error("Duplicate portRemap entry for service '" + service + "' host port " + oldRange.text);
        }
        const matches = sourceBindings.filter(
            (binding) =>
                binding.service === service && binding.protocol === protocol && canonicalBindingHostPort(binding) === oldRange.text,
        );
        if (matches.length === 0) {
            throw new Error(
                "portRemap entry for service '" +
                    service +
                    "' host port " +
                    oldRange.text +
                    " does not match any port binding of the stack",
            );
        }
        const newRange = validation.range;
        const mapped: NormalizedPortRemap = {
            service,
            protocol,
            hostPort: oldRange.text,
            newHostPort: newRange.text,
            newStart: newRange.start,
            newEnd: newRange.end,
        };
        remapByKey.set(key, mapped);
        normalized.push(mapped);
        for (const match of matches) {
            const candidate: PortBinding = {
                ...match,
                hostStart: newRange.start,
                hostEnd: newRange.end,
                hostPort: newRange.text,
            };
            const active = target.find((targetEntry) => targetEntry.running === true && bindingsConflict(candidate, targetEntry));
            if (active) {
                throw new Error(
                    "portRemap for service '" +
                        service +
                        "' host port " +
                        newRange.text +
                        " conflicts with running stack '" +
                        active.stackName +
                        "' on the target node",
                );
            }
        }
    }
    const finalBindings: PortBinding[] = sourceBindings.map((binding) => {
        const mapped = remapByKey.get(bindingKey(binding.service, binding.protocol, canonicalBindingHostPort(binding)));
        if (!mapped) {
            return binding;
        }
        return { ...binding, hostStart: mapped.newStart, hostEnd: mapped.newEnd, hostPort: mapped.newHostPort };
    });
    for (const entry of normalized) {
        const remapped = finalBindings.filter(
            (binding) => binding.service === entry.service && binding.protocol === entry.protocol && binding.hostPort === entry.newHostPort,
        );
        for (const candidate of remapped) {
            const duplicate = finalBindings.some((other) => other !== candidate && bindingsConflict(candidate, other));
            if (duplicate) {
                throw new Error(
                    "portRemap for service '" +
                        entry.service +
                        "' host port " +
                        entry.newHostPort +
                        " duplicates another port binding of the same stack",
                );
            }
        }
    }
    return normalized;
}

/** Apply a validated remap to every matching binding of the service/protocol/host port (unmatched bindings stay unchanged). */
export function applyPortRemapToBindings(bindings: readonly PortBinding[], remap: readonly NormalizedPortRemap[]): PortBinding[] {
    if (remap.length === 0) {
        return bindings.map((binding) => ({ ...binding }));
    }
    const byKey = new Map<string, NormalizedPortRemap>();
    for (const entry of remap) {
        byKey.set(bindingKey(entry.service, entry.protocol, entry.hostPort), entry);
    }
    return bindings.map((binding) => {
        const mapped = byKey.get(bindingKey(binding.service, binding.protocol, canonicalBindingHostPort(binding)));
        if (!mapped) {
            return { ...binding };
        }
        return { ...binding, hostStart: mapped.newStart, hostEnd: mapped.newEnd, hostPort: mapped.newHostPort };
    });
}

/** Human-readable description of one conflict, naming the source binding and a target stack. */
export function describePortConflict(conflict: PortConflict): string {
    const target = conflict.conflicts.find((item) => item.running) ?? conflict.conflicts[0];
    const source = "host port " + conflict.hostPort + " (" + conflict.protocol + ") of service '" + conflict.service + "'";
    if (!target) {
        return source;
    }
    return (
        "host port " +
        conflict.hostPort +
        " (" +
        conflict.protocol +
        ") of service '" +
        conflict.service +
        "' conflicts with " +
        (target.running ? "running " : "") +
        "stack '" +
        target.stackName +
        "' (service '" +
        target.service +
        "', host port " +
        target.hostPort +
        ")"
    );
}

/** Join the active conflicts (at least one running target stack) into one message. */
export function describeActiveConflicts(conflicts: readonly PortConflict[]): string {
    return conflicts
        .filter((conflict) => conflict.conflicts.some((target) => target.running))
        .map((conflict) => describePortConflict(conflict))
        .join("; ");
}

/**
 * Find conflicts between source bindings and target entries while keeping the
 * suggestions free of the target entries, the source stack's own other bindings
 * and the suggestions already assigned to earlier conflicts in the same result.
 */
export function findStackPortConflicts(
    sourceBindings: readonly PortBinding[],
    targetEntries: readonly PortInventoryEntry[],
    options: { excludeStack?: string } = {},
): PortConflict[] {
    const reserved: PortBinding[] = [];
    return findPortConflicts(sourceBindings, targetEntries, {
        excludeStack: options.excludeStack,
        suggest: (binding, occupied) => {
            const sourceOthers = sourceBindings.filter(
                (other) =>
                    !(
                        other.service === binding.service &&
                        other.protocol === binding.protocol &&
                        canonicalBindingHostPort(other) === binding.hostPort
                    ),
            );
            const suggested = suggestHostPort(binding, [...occupied, ...reserved, ...sourceOthers]);
            if (suggested) {
                const range = parsePortRangeText(suggested);
                if (range) {
                    reserved.push({
                        service: binding.service,
                        protocol: binding.protocol,
                        hostIp: binding.hostIp,
                        hostStart: range.start,
                        hostEnd: range.end,
                        hostPort: range.text,
                    });
                }
            }
            return suggested;
        },
    });
}

function canViewTargetStackWarning(runtime: Runtime, userId: number, target: string, stackName: string): boolean {
    try {
        const authz = runtime.authz as unknown as {
            findActiveUser?: (id: number) => unknown;
            canViewStack?: (user: unknown, endpoint: string, stackName: string) => boolean;
        };
        if (typeof authz.canViewStack !== "function") {
            return false;
        }
        const user = typeof authz.findActiveUser === "function" ? authz.findActiveUser(userId) : undefined;
        if (user === undefined || user === null) {
            return false;
        }
        return authz.canViewStack(user, target, stackName) === true;
    } catch {
        return false;
    }
}

/**
 * Preview the port conflicts of moving a stack between two nodes. Read-only: it
 * enforces the same permissions as moveStack (manage on the source stack, create
 * on the target with the source stack tags) and never stops or changes anything.
 * A node that advertised the capability but cannot return its inventory is an
 * error (fail closed); only a node without the capability skips the check.
 */
export async function previewMoveStackPorts(
    runtime: Runtime,
    userId: number,
    input: { stackName: unknown; source: unknown; target: unknown },
): Promise<MoveStackPortsPreview> {
    const stackName = typeof input.stackName === "string" ? input.stackName.trim() : "";
    const source = typeof input.source === "string" ? input.source : null;
    const target = typeof input.target === "string" ? input.target : null;
    if (!stackName || !STACK_NAME_RE.test(stackName)) {
        throw new Error("Invalid stack name");
    }
    if (source === null || target === null) {
        throw new Error("Source and target nodes must be strings");
    }
    if (source === target) {
        throw new Error("Source and target nodes must be different");
    }
    runtime.authz.requireStackAccess(userId, source, stackName, "manage");
    const tags = runtime.authz.getStackTags(source, stackName);
    runtime.authz.requireStackCreate(userId, target, tags);
    const sourceInventory = await getNodePortInventory(runtime, source);
    if (isPortInventoryUnreachable(sourceInventory.status)) {
        throw new Error(describeUnreachablePortInventory("source"));
    }
    const targetInventory = await getNodePortInventory(runtime, target);
    if (isPortInventoryUnreachable(targetInventory.status)) {
        throw new Error(describeUnreachablePortInventory("target"));
    }
    if (!isPortInventorySupported(sourceInventory.status) || !isPortInventorySupported(targetInventory.status)) {
        return { supported: false, conflicts: [], sourceWarnings: [], targetWarnings: [] };
    }
    const sourceBindings = sourceInventory.entries.filter((entry) => entry.stackName === stackName).map(portBindingFromEntry);
    const conflicts = findStackPortConflicts(sourceBindings, targetInventory.entries, { excludeStack: stackName });
    return {
        supported: true,
        conflicts,
        sourceWarnings: sourceInventory.warnings.filter((warning) => warning.stackName === stackName),
        targetWarnings: targetInventory.warnings.filter((warning) => canViewTargetStackWarning(runtime, userId, target, warning.stackName)),
    };
}
