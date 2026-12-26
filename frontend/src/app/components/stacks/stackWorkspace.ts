import { reactive } from "vue";
import { parseDocument } from "yaml";
import { CREATED_FILE, CREATED_STACK, EXITED, RUNNING, envsubstYAML } from "../../../../../common/util-common";
import { aggregateDockerStats, parseCpuPercent, parseMemUsage } from "../../../util-hoststats";
import { stackKey } from "../../lib/format";
import { emitTopAck } from "../../lib/socket";
import { dockerStats as fetchDockerStats, serviceStatusList } from "../../stores/stacks";
import type { BaseRes, DockerStatsEntry, StackInfo } from "../../lib/types";

/** Default Dockge stacks root. The backend does not expose its configured dir. */
export const STACKS_ROOT = "/opt/stacks";

export type BadgeTone = "neutral" | "ok" | "warn" | "err" | "accent";

export interface StackStatusDisplay {
    key: string;
    tone: BadgeTone;
}

export interface ServiceStateDisplay {
    /** Translation key, or empty when the backend reported an unknown state. */
    key: string;
    tone: BadgeTone;
}

export interface ComposeServiceSpec {
    name: string;
    image: string;
    ports: string[];
    containerName: string;
}

export interface ComposeDisplay {
    services: ComposeServiceSpec[];
    networks: string[];
    volumes: string[];
    projectName: string;
    hasEnv: boolean;
}

export interface ReadStackFileRes extends BaseRes {
    content?: string;
    size?: number;
    mtimeMs?: number;
    code?: string;
    message?: string;
}

export interface LocalComposeInput {
    yaml: string;
    env: string;
}

/** Stack folder path shown in the UI. */
export function stackDir(name: string): string {
    return STACKS_ROOT + "/" + name;
}

/** Compose file path shown in the stack header (assumes the default stacks root). */
export function composeFilePath(stack: Pick<StackInfo, "name" | "composeFileName">): string {
    return stackDir(stack.name) + "/" + (stack.composeFileName || "compose.yaml");
}

/** True for the `?new=1` route query (string or array form). */
export function isNewStackQuery(value: unknown): boolean {
    if (value === "1") {
        return true;
    }
    return Array.isArray(value) && value.includes("1");
}

/** Stack list ordering: keep the order pushed by the backend (stable across status updates). */
export function orderedStacksForEndpoint(endpoint: string, entries: StackInfo[], names: string[] | undefined): StackInfo[] {
    const byName = new Map<string, StackInfo>();
    for (const entry of entries) {
        byName.set(entry.name, entry);
    }
    const ordered: StackInfo[] = [];
    for (const name of names ?? []) {
        const entry = byName.get(name);
        if (entry) {
            ordered.push(entry);
            byName.delete(name);
        }
    }
    for (const entry of entries) {
        if (byName.has(entry.name)) {
            ordered.push(entry);
        }
    }
    return ordered;
}

export function stackStatusDisplay(status: number): StackStatusDisplay {
    switch (status) {
        case RUNNING:
            return {
                key: "stacks.status.running",
                tone: "ok",
            };
        case EXITED:
            return {
                key: "exited",
                tone: "warn",
            };
        case CREATED_FILE:
        case CREATED_STACK:
            return {
                key: "inactive",
                tone: "neutral",
            };
        default:
            return {
                key: "stacks.status.unknown",
                tone: "neutral",
            };
    }
}

export function serviceStateDisplay(status: string): ServiceStateDisplay {
    switch (status) {
        case "running":
            return {
                key: "stacks.status.running",
                tone: "ok",
            };
        case "healthy":
            return {
                key: "stacks.status.healthy",
                tone: "ok",
            };
        case "unhealthy":
            return {
                key: "stacks.status.unhealthy",
                tone: "err",
            };
        case "created":
            return {
                key: "stacks.status.created",
                tone: "neutral",
            };
        case "exited":
            return {
                key: "exited",
                tone: "neutral",
            };
        case "restarting":
            return {
                key: "stacks.status.restarting",
                tone: "warn",
            };
        case "paused":
            return {
                key: "stacks.status.paused",
                tone: "neutral",
            };
        case "dead":
            return {
                key: "stacks.status.dead",
                tone: "err",
            };
        case "removing":
            return {
                key: "stacks.status.removing",
                tone: "warn",
            };
        case "starting":
            return {
                key: "stacks.status.starting",
                tone: "warn",
            };
        case "stopped":
            return {
                key: "stacks.status.stopped",
                tone: "neutral",
            };
        default:
            return {
                key: "",
                tone: "neutral",
            };
    }
}

/** Minimal dotenv parser (`KEY=VALUE`, quotes, comments) for display-time env substitution. */
function parseDotenvText(text: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        const match = /^(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(line);
        if (!match) {
            continue;
        }
        const key = match[1];
        let value = (match[2] ?? "").trim();
        if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
            value = value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t");
        } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
            value = value.slice(1, -1);
        } else {
            const hash = value.indexOf(" #");
            if (hash !== -1) {
                value = value.slice(0, hash).trim();
            }
        }
        result[key] = value;
    }
    return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseYamlConfig(text: string | undefined): Record<string, unknown> {
    if (!text || !text.trim()) {
        return {};
    }
    try {
        const doc = parseDocument(text);
        if (doc.errors.length > 0) {
            return {};
        }
        const value: unknown = doc.toJS();
        return isRecord(value) ? value : {};
    } catch {
        return {};
    }
}

/** Number of services declared in a compose YAML document; null when it cannot be parsed. */
export function countServicesFromYAML(yaml: string): number | null {
    if (!yaml || !yaml.trim()) {
        return null;
    }
    try {
        const doc = parseDocument(yaml);
        if (doc.errors.length > 0) {
            return null;
        }
        const value: unknown = doc.toJS();
        if (!isRecord(value)) {
            return null;
        }
        const services = isRecord(value.services) ? value.services : {};
        return Object.keys(services).length;
    } catch {
        return null;
    }
}

/** Parse the compose YAML (resolving env variables for display) for the services tab. */
export function parseComposeDisplay(stack: StackInfo): ComposeDisplay {
    const raw = parseYamlConfig(stack.composeYAML);
    let resolved = raw;
    if (stack.composeYAML && stack.composeYAML.trim()) {
        try {
            const env = parseDotenvText(stack.composeENV ?? "");
            const substituted = envsubstYAML(stack.composeYAML, env);
            const parsed = parseYamlConfig(substituted);
            if (Object.keys(parsed).length > 0) {
                resolved = parsed;
            }
        } catch {
            resolved = raw;
        }
    }
    const rawServices = isRecord(raw.services) ? raw.services : {};
    const resolvedServices = isRecord(resolved.services) ? resolved.services : {};
    const services: ComposeServiceSpec[] = Object.keys(rawServices).map((name) => {
        const rawService = isRecord(rawServices[name]) ? rawServices[name] : {};
        const resolvedService = isRecord(resolvedServices[name]) ? resolvedServices[name] : rawService;
        const image = typeof resolvedService.image === "string" ? resolvedService.image : "";
        const rawPorts = Array.isArray(resolvedService.ports) ? resolvedService.ports : [];
        const ports = rawPorts.map((item) => String(item));
        let containerName = "";
        if (typeof rawService.container_name === "string") {
            containerName = rawService.container_name;
        } else if (typeof resolvedService.container_name === "string") {
            containerName = resolvedService.container_name;
        }
        return {
            name,
            image,
            ports,
            containerName,
        };
    });
    const rawNetworks = isRecord(raw.networks) ? raw.networks : {};
    const rawVolumes = isRecord(raw.volumes) ? raw.volumes : {};
    return {
        services,
        networks: Object.keys(rawNetworks),
        volumes: Object.keys(rawVolumes),
        projectName: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : stack.name,
        hasEnv: typeof stack.composeENV === "string" && stack.composeENV.trim().length > 0,
    };
}

/** Strip ANSI escapes and normalize line endings for the plain operation output view. */
export function stripAnsi(input: string): string {
    return input
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n");
}

export function formatCpuValue(value: string | undefined): string {
    if (!value) {
        return "—";
    }
    const parsed = parseCpuPercent(value);
    if (parsed === null) {
        return value;
    }
    return parsed.toFixed(1) + "%";
}

export function formatMemoryValue(value: string | undefined): string {
    if (!value) {
        return "—";
    }
    const parsed = parseMemUsage(value);
    if (!parsed) {
        return value;
    }
    const mib = parsed.used / (1024 * 1024);
    if (mib <= 0) {
        return "0 MB";
    }
    if (mib >= 1024) {
        return (mib / 1024).toFixed(1) + " GB";
    }
    if (mib >= 100) {
        return Math.round(mib) + " MB";
    }
    return mib.toFixed(1).replace(/\.0$/, "") + " MB";
}

export function formatHostCpu(cpuPercent: number): string {
    if (!Number.isFinite(cpuPercent)) {
        return "—";
    }
    return Math.round(cpuPercent) + "%";
}

export function formatHostMemory(usedBytes: number, limitBytes: number): string {
    if (!usedBytes && !limitBytes) {
        return "—";
    }
    const gib = 1024 * 1024 * 1024;
    if (limitBytes >= gib) {
        return (usedBytes / gib).toFixed(1) + " / " + Math.round(limitBytes / gib) + " GB";
    }
    const mib = 1024 * 1024;
    return Math.round(usedBytes / mib) + " / " + Math.round(limitBytes / mib) + " MB";
}

/** Docked stats cache keyed by agent endpoint ('' = local), refreshed by polls. */
export const dockerStatsByEndpoint = reactive<Record<string, Record<string, DockerStatsEntry>>>({});

export async function refreshDockerStats(endpoint: string): Promise<void> {
    const res = await fetchDockerStats(endpoint);
    if (res.ok && res.dockerStats) {
        dockerStatsByEndpoint[endpoint] = res.dockerStats;
    }
}

export function hasHostStats(endpoint: string): boolean {
    return endpoint in dockerStatsByEndpoint;
}

export function hostStatsFor(endpoint: string) {
    return aggregateDockerStats(dockerStatsByEndpoint[endpoint]);
}

/** Per-stack service count cache used by the explorer and mobile list rows. */
export const serviceCountByStack = reactive<Record<string, number>>({});

const pendingCounts = new Map<string, Promise<void>>();

function readStackFileAck(stackName: string, relPath: string): Promise<ReadStackFileRes> {
    return emitTopAck<ReadStackFileRes>("readStackFile", stackName, relPath);
}

/** Read a file from a local stack folder through the top-level file API. */
export function readStackFile(stackName: string, relPath: string): Promise<ReadStackFileRes> {
    return readStackFileAck(stackName, relPath);
}

async function loadServiceCount(stack: StackInfo): Promise<void> {
    const key = stackKey(stack.name, stack.endpoint);
    let count: number | null = null;
    if (!stack.endpoint) {
        const res = await readStackFileAck(stack.name, stack.composeFileName || "compose.yaml");
        if (res.ok && typeof res.content === "string") {
            count = countServicesFromYAML(res.content);
        }
    }
    if (count === null) {
        const res = await serviceStatusList(stack.name, stack.endpoint);
        if (res.ok && res.serviceStatusList) {
            count = Object.keys(res.serviceStatusList).length;
        }
    }
    if (count !== null) {
        serviceCountByStack[key] = count;
    }
}

/** Fetch the service count of a stack once (cached by stack key). */
export function ensureServiceCount(stack: StackInfo): Promise<void> {
    const key = stackKey(stack.name, stack.endpoint);
    if (key in serviceCountByStack) {
        return Promise.resolve();
    }
    const pending = pendingCounts.get(key);
    if (pending) {
        return pending;
    }
    const task = loadServiceCount(stack).finally(() => {
        pendingCounts.delete(key);
    });
    pendingCounts.set(key, task);
    return task;
}

export function serviceCountFor(stack: StackInfo): number | undefined {
    return serviceCountByStack[stackKey(stack.name, stack.endpoint)];
}

export function invalidateServiceCount(stack: StackInfo): void {
    delete serviceCountByStack[stackKey(stack.name, stack.endpoint)];
}

/** Prefer the configured compose file, then the accepted compose names. */
export function localComposeFileCandidates(stack: StackInfo): string[] {
    const names = [ stack.composeFileName || "compose.yaml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml", "compose.yml" ];
    return Array.from(new Set(names));
}

/** Read the on-disk compose YAML and .env for a local stack. */
export async function readLocalComposeInput(stack: StackInfo): Promise<LocalComposeInput | null> {
    let yaml = "";
    for (const name of localComposeFileCandidates(stack)) {
        const res = await readStackFileAck(stack.name, name);
        if (res.ok && typeof res.content === "string") {
            yaml = res.content;
            break;
        }
    }
    if (!yaml.trim()) {
        return null;
    }
    const envRes = await readStackFileAck(stack.name, ".env");
    let env = stack.composeENV ?? "";
    if (envRes.ok && typeof envRes.content === "string") {
        env = envRes.content;
    }
    return {
        yaml,
        env,
    };
}

/**
 * One-shot suppression of the desktop /stacks auto-selection. Deleting a stack
 * navigates to /stacks and should stay there instead of jumping to the first
 * remaining stack.
 */
let suppressAutoSelect = false;

export function suppressNextIndexAutoSelect(): void {
    suppressAutoSelect = true;
}

export function consumeIndexAutoSelectSuppression(): boolean {
    const value = suppressAutoSelect;
    suppressAutoSelect = false;
    return value;
}
