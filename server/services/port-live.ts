import fs from "node:fs";
import * as path from "node:path";
import { normalizeHostIp, normalizePortProtocol, parsePortRangeText, type PortProtocol } from "../../common/ports";
import { runCommand } from "./commands";

/** Timeout for the single bounded `docker ps` discovery call. */
export const LIVE_PORTS_TIMEOUT_MS = 5_000;
/** Maximum number of container JSON lines parsed from one `docker ps` call. */
export const MAX_LIVE_CONTAINERS = 2_000;
/** Output cap for the `docker ps` call (roughly 2000 short JSON lines). */
export const LIVE_PORTS_MAX_BUFFER = 8 * 1024 * 1024;

/** One host port binding observed on a running managed container. */
export interface LivePortObservation {
    stackName: string;
    service: string;
    protocol: PortProtocol;
    hostIp: string | null;
    hostStart: number;
    hostEnd: number;
    hostPort: string;
}

/** One managed stack used to map running containers back to a Dockge stack name. */
export interface LiveManagedStack {
    /** Dockge stack name written on inventory entries. */
    name: string;
    /** Compose project name: the explicit top-level `name` or the derived default. */
    projectName: string;
    /** Stack directory paths used for `com.docker.compose.project.working_dir` matching. */
    directories?: readonly string[];
}

/** Compose labels extracted from one `docker ps` JSON line. */
export interface ComposeContainerLabels {
    /** `com.docker.compose.project` value, empty when absent. */
    project: string;
    service: string;
    /** `com.docker.compose.project.working_dir` value, when present. */
    workingDir: string | null;
}

/** Result of one live discovery pass. */
export interface LivePortCollectionResult {
    bindings: LivePortObservation[];
    /** True when the `docker ps` call failed (unavailable, spawn error, timeout or non-zero exit). */
    failed: boolean;
}

/** Options passed to the injectable Docker CLI runner. */
export interface LivePortCommandOptions {
    timeoutMs?: number;
    maxBuffer?: number;
}

/** Result shape needed from the Docker CLI runner; compatible with runCommand. */
export interface LivePortCommandResult {
    stdout: string;
    stderr?: string;
    code: number | null;
    signal?: string | null;
    error?: Error;
    timedOut?: boolean;
}

/** Injectable runner used by the live port collector (defaults to runCommand). */
export type LivePortRunner = (file: string, args: string[], options: LivePortCommandOptions) => Promise<LivePortCommandResult>;

export interface LivePortCollectorOptions {
    /** Managed stacks used to map containers; omit to use compose project labels as stack names. */
    stacks?: readonly LiveManagedStack[];
    /** Runner override for tests. */
    runner?: LivePortRunner;
    /** Maximum number of container lines parsed (defaults to MAX_LIVE_CONTAINERS). */
    maxContainers?: number;
    /** Docker CLI timeout in milliseconds (defaults to LIVE_PORTS_TIMEOUT_MS). */
    timeoutMs?: number;
}

const defaultRunner: LivePortRunner = (file, args, options) => runCommand(file, args, options);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMaxContainers(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return Math.min(Math.floor(value), MAX_LIVE_CONTAINERS);
    }
    return MAX_LIVE_CONTAINERS;
}

function stripTrailingSeparators(value: string): string {
    let end = value.length;
    while (end > 0) {
        const char = value.charAt(end - 1);
        if (char !== "/" && char !== "\\") {
            break;
        }
        end -= 1;
    }
    return value.slice(0, end);
}

/**
 * Derive the default Docker Compose project name from a stack directory path:
 * lowercase, keep [a-z0-9_-], strip other characters and strip leading non-alphanumerics.
 */
export function defaultComposeProjectName(stackPath: string): string {
    if (typeof stackPath !== "string") {
        return "";
    }
    const trimmed = stackPath.trim();
    if (trimmed.length === 0) {
        return "";
    }
    const normalized = trimmed.replace(/\\/g, "/");
    const withoutTrailing = stripTrailingSeparators(normalized);
    const base = path.posix.basename(withoutTrailing);
    const sanitized = base.toLowerCase().replace(/[^a-z0-9_-]/g, "");
    return sanitized.replace(/^[^a-z0-9]+/, "");
}

function directoryPathVariants(value: string): string[] {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
        return [];
    }
    const variants = new Set<string>();
    const add = (candidate: string) => {
        const stripped = stripTrailingSeparators(candidate);
        variants.add(stripped.length > 0 ? stripped : candidate);
    };
    const resolved = path.resolve(trimmed);
    add(resolved);
    try {
        add(fs.realpathSync(resolved));
    } catch {
        // The directory may not exist on this host; the resolved path still matches.
    }
    return [...variants];
}

/**
 * Parse the `Labels` field of a docker ps JSON line into compose project, service
 * and project working directory. A container must have a service label and at least
 * one of the project or working directory labels to be considered a compose container.
 */
export function parseComposeLabels(labels: unknown): ComposeContainerLabels | null {
    if (typeof labels !== "string" || labels.length === 0) {
        return null;
    }
    let project = "";
    let service = "";
    let workingDir: string | null = null;
    for (const part of labels.split(",")) {
        const equals = part.indexOf("=");
        if (equals <= 0) {
            continue;
        }
        const key = part.slice(0, equals).trim();
        const value = part.slice(equals + 1).trim();
        if (key === "com.docker.compose.project" && project.length === 0) {
            project = value;
        } else if (key === "com.docker.compose.service" && service.length === 0) {
            service = value;
        } else if (key === "com.docker.compose.project.working_dir" && workingDir === null) {
            workingDir = value.length > 0 ? value : null;
        }
    }
    if (service.length === 0 || service.length > 256 || project.length > 256) {
        return null;
    }
    if (workingDir !== null && workingDir.length > 4096) {
        return null;
    }
    if (project.length === 0 && workingDir === null) {
        return null;
    }
    return { project, service, workingDir };
}

interface PreparedManagedStack {
    name: string;
    projectName: string;
    directories: Set<string>;
}

function prepareManagedStacks(stacks: readonly LiveManagedStack[]): PreparedManagedStack[] {
    return stacks.map((stack) => {
        const directories = new Set<string>();
        for (const directory of stack.directories ?? []) {
            for (const variant of directoryPathVariants(directory)) {
                directories.add(variant);
            }
        }
        return { name: stack.name, projectName: stack.projectName.trim(), directories };
    });
}

function matchManagedStack(labels: ComposeContainerLabels, stacks: readonly PreparedManagedStack[]): string | null {
    if (labels.workingDir !== null) {
        const workingVariants = directoryPathVariants(labels.workingDir);
        for (const stack of stacks) {
            if (workingVariants.some((variant) => stack.directories.has(variant))) {
                return stack.name;
            }
        }
    }
    if (labels.project.length > 0) {
        const project = labels.project.trim();
        for (const stack of stacks) {
            if (stack.projectName === project) {
                return stack.name;
            }
        }
    }
    return null;
}

/**
 * Parse one comma-separated entry of the docker ps `Ports` column, for example
 * `0.0.0.0:8080->80/tcp`, `[::]:8080->80/tcp` or `0.0.0.0:8000-8005->80-85/tcp`.
 * Exposed-only or malformed entries without a fixed host binding return null.
 */
export function parseDockerPortEntry(entry: string): Omit<LivePortObservation, "stackName" | "service"> | null {
    const arrow = entry.indexOf("->");
    if (arrow <= 0) {
        return null;
    }
    const hostSide = entry.slice(0, arrow).trim();
    const containerSide = entry.slice(arrow + 2).trim();
    if (hostSide.length === 0 || containerSide.length === 0) {
        return null;
    }
    const slash = containerSide.lastIndexOf("/");
    const containerText = slash === -1 ? containerSide : containerSide.slice(0, slash);
    const protocol = normalizePortProtocol(slash === -1 ? "" : containerSide.slice(slash + 1));
    if (!protocol || !parsePortRangeText(containerText)) {
        return null;
    }
    let hostIp: string | null = null;
    let hostPortText = hostSide;
    if (hostSide.startsWith("[")) {
        const close = hostSide.indexOf("]");
        if (close === -1 || hostSide.charAt(close + 1) !== ":") {
            return null;
        }
        hostIp = normalizeHostIp(hostSide.slice(1, close));
        hostPortText = hostSide.slice(close + 2);
    } else {
        const colon = hostSide.lastIndexOf(":");
        if (colon !== -1) {
            hostIp = normalizeHostIp(hostSide.slice(0, colon));
            hostPortText = hostSide.slice(colon + 1);
        }
    }
    const hostRange = parsePortRangeText(hostPortText);
    if (!hostRange) {
        return null;
    }
    return {
        protocol,
        hostIp,
        hostStart: hostRange.start,
        hostEnd: hostRange.end,
        hostPort: hostRange.text,
    };
}

/**
 * Parse the docker ps `Ports` string of one container. IPv4 and IPv6 wildcard
 * duplicates of the same publish are collapsed into one observation.
 */
export function parseDockerPortsText(stackName: string, service: string, portsText: unknown): LivePortObservation[] {
    if (typeof portsText !== "string" || portsText.trim().length === 0) {
        return [];
    }
    const observations: LivePortObservation[] = [];
    const seen = new Set<string>();
    for (const raw of portsText.split(",")) {
        const entry = raw.trim();
        if (entry.length === 0) {
            continue;
        }
        const parsed = parseDockerPortEntry(entry);
        if (!parsed) {
            continue;
        }
        const key = observationKey(stackName, service, parsed);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        observations.push({ stackName, service, ...parsed });
    }
    return observations;
}

function observationKey(
    stackName: string,
    service: string,
    value: Pick<LivePortObservation, "protocol" | "hostIp" | "hostStart" | "hostEnd">,
): string {
    return (
        stackName +
        "\u0000" +
        service +
        "\u0000" +
        value.protocol +
        "\u0000" +
        (value.hostIp ?? "") +
        "\u0000" +
        value.hostStart +
        "\u0000" +
        value.hostEnd
    );
}

/**
 * Parse the stdout of `docker ps --format '{{json .}}'`. Only running compose
 * containers mapped to a managed stack (by compose project name or project working
 * directory) are returned, bounded to `maxContainers` parsed lines. Malformed lines
 * and unmatched containers are skipped.
 */
export function parseDockerPsOutput(
    output: string,
    options: { stacks?: readonly LiveManagedStack[]; maxContainers?: number } = {},
): LivePortObservation[] {
    const observations: LivePortObservation[] = [];
    if (typeof output !== "string" || output.length === 0) {
        return observations;
    }
    const prepared = options.stacks === undefined ? null : prepareManagedStacks(options.stacks);
    const maxContainers = normalizeMaxContainers(options.maxContainers);
    const seen = new Set<string>();
    let processed = 0;
    for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
            continue;
        }
        if (processed >= maxContainers) {
            break;
        }
        processed += 1;
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (!isPlainObject(parsed)) {
            continue;
        }
        if (typeof parsed.State === "string" && parsed.State.toLowerCase() !== "running") {
            continue;
        }
        const labels = parseComposeLabels(parsed.Labels);
        if (!labels) {
            continue;
        }
        let stackName: string;
        if (prepared === null) {
            if (labels.project.length === 0) {
                continue;
            }
            stackName = labels.project;
        } else {
            const matched = matchManagedStack(labels, prepared);
            if (matched === null) {
                continue;
            }
            stackName = matched;
        }
        for (const observation of parseDockerPortsText(stackName, labels.service, parsed.Ports)) {
            const key = observationKey(observation.stackName, observation.service, observation);
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            observations.push(observation);
        }
    }
    return observations;
}

/**
 * Discover host ports actually bound by running managed containers using one
 * bounded `docker ps` call. Never throws: Docker being unavailable, an error, a
 * timeout or non-zero exit returns an empty result with `failed: true`.
 */
export async function collectLivePortObservations(options: LivePortCollectorOptions = {}): Promise<LivePortCollectionResult> {
    const runner = options.runner ?? defaultRunner;
    const timeoutMs =
        typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : LIVE_PORTS_TIMEOUT_MS;
    try {
        const result = await runner("docker", ["ps", "--format", "{{json .}}"], {
            timeoutMs,
            maxBuffer: LIVE_PORTS_MAX_BUFFER,
        });
        if (!result || result.error !== undefined || result.timedOut === true || result.code !== 0 || typeof result.stdout !== "string") {
            return { bindings: [], failed: true };
        }
        return {
            bindings: parseDockerPsOutput(result.stdout, {
                stacks: options.stacks,
                maxContainers: options.maxContainers,
            }),
            failed: false,
        };
    } catch {
        return { bindings: [], failed: true };
    }
}
