import yaml from "yaml";
import { formatGatewayUpstreamAddress, type GatewayServicePorts, type GatewayTarget, type GatewayTargetHealth } from "../../common/gateway";
import type { GatewayCommandRunner } from "./gateway-stack";

export interface InspectedGatewayContainer {
    id: string;
    name: string;
    service: string;
    state: string;
    running: boolean;
    networks: { name: string; ip: string }[];
    health: GatewayTargetHealth;
    exposedPorts: number[];
}

export interface RouteTargetSelection {
    targets: GatewayTarget[];
    networks: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parsePortNumber(value: unknown): number | null {
    const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
    if (!/^[0-9]{1,5}$/.test(raw)) {
        return null;
    }
    const port = Number(raw);
    return port >= 1 && port <= 65535 ? port : null;
}

function parsePortSpec(raw: unknown): number[] {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return [];
    }
    // Drop protocol suffix and IPv6 brackets before splitting host:container.
    let main = text.replace(/\/(tcp|udp|sctp)$/i, "");
    if (main.startsWith("[") && main.includes("]:")) {
        main = main.slice(main.indexOf("]:") + 2);
    } else if (main.includes(":")) {
        const parts = main.split(":");
        main = parts[parts.length - 1];
    }
    const range = main.split("-");
    if (range.length === 2) {
        const start = parsePortNumber(range[0]);
        const end = parsePortNumber(range[1]);
        if (start === null || end === null || end < start || end - start > 64) {
            return [];
        }
        const ports: number[] = [];
        for (let port = start; port <= end; port++) {
            ports.push(port);
        }
        return ports;
    }
    const port = parsePortNumber(main);
    return port === null ? [] : [port];
}

/**
 * Best-effort container ports declared by each compose service (ports and expose).
 * Environment interpolation in port strings is not resolved here; the UI allows an
 * explicit override and running containers are not required.
 */
export function detectComposeServicePorts(composeYaml: string): GatewayServicePorts[] {
    let doc: unknown;
    try {
        doc = yaml.parse(composeYaml);
    } catch {
        return [];
    }
    const root = asRecord(doc);
    const services = asRecord(root?.services);
    if (!services) {
        return [];
    }
    return Object.keys(services)
        .sort((a, b) => a.localeCompare(b))
        .map((service) => {
            const config = asRecord(services[service]);
            const ports = new Set<number>();
            const add = (values: unknown) => {
                if (!Array.isArray(values)) {
                    return;
                }
                for (const value of values) {
                    const record = asRecord(value);
                    if (record && record.target !== undefined) {
                        const parsed = parsePortSpec(record.target);
                        parsed.forEach((port) => ports.add(port));
                    } else {
                        parsePortSpec(value).forEach((port) => ports.add(port));
                    }
                }
            };
            add(config?.ports);
            add(config?.expose);
            return { service, containerPorts: Array.from(ports).sort((a, b) => a - b) };
        });
}

function boolHealth(value: unknown): GatewayTargetHealth {
    return value === "healthy" ? "healthy" : value === "unhealthy" ? "unhealthy" : "unknown";
}

function parseExposedPorts(raw: unknown): number[] {
    const record = asRecord(raw);
    if (!record) {
        return [];
    }
    const ports = new Set<number>();
    for (const key of Object.keys(record)) {
        const port = parsePortNumber(key.split("/")[0]);
        if (port !== null) {
            ports.add(port);
        }
    }
    return Array.from(ports).sort((a, b) => a - b);
}

/** Parse the JSON array produced by `docker inspect` for Compose containers. */
export function parseInspectedContainers(raw: string): InspectedGatewayContainer[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) {
        return [];
    }
    const containers: InspectedGatewayContainer[] = [];
    for (const item of parsed) {
        const record = asRecord(item);
        if (!record) {
            continue;
        }
        const id = typeof record.Id === "string" ? record.Id : "";
        if (!id) {
            continue;
        }
        const state = asRecord(record.State);
        const status = typeof state?.Status === "string" ? state.Status : "unknown";
        const config = asRecord(record.Config);
        const labels = asRecord(config?.Labels);
        const settings = asRecord(record.NetworkSettings);
        const networksRaw = asRecord(settings?.Networks);
        const networks: { name: string; ip: string }[] = [];
        if (networksRaw) {
            for (const name of Object.keys(networksRaw).sort((a, b) => a.localeCompare(b))) {
                const net = asRecord(networksRaw[name]);
                const ip = typeof net?.IPAddress === "string" ? net.IPAddress : "";
                if (ip) {
                    networks.push({ name, ip });
                }
            }
        }
        const health = asRecord(state?.Health);
        containers.push({
            id,
            name: typeof record.Name === "string" ? record.Name.replace(/^\//, "") : id.slice(0, 12),
            service: typeof labels?.["com.docker.compose.service"] === "string" ? (labels["com.docker.compose.service"] as string) : "",
            state: status,
            running: status === "running",
            networks,
            health: boolHealth(health?.Status),
            exposedPorts: parseExposedPorts(config?.ExposedPorts),
        });
    }
    return containers;
}

/**
 * Pick `ip:port` targets for one compose service. Prefers a network shared by all
 * running replicas so the gateway only needs one attachment when possible.
 */
export function selectRouteTargets(
    containers: readonly InspectedGatewayContainer[],
    service: string,
    targetPort: number,
): RouteTargetSelection {
    const running = containers
        .filter((container) => container.running && container.service === service && container.networks.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name));
    if (running.length === 0) {
        return { targets: [], networks: [] };
    }
    const shared = running[0].networks
        .map((network) => network.name)
        .filter((name) => running.every((container) => container.networks.some((network) => network.name === name)));
    const preferredNetwork = shared.sort((a, b) => a.localeCompare(b))[0] ?? null;
    const networks = new Set<string>();
    const targets: GatewayTarget[] = [];
    for (const container of running) {
        const network = preferredNetwork ? container.networks.find((entry) => entry.name === preferredNetwork) : container.networks[0];
        if (!network) {
            continue;
        }
        networks.add(network.name);
        targets.push({
            containerId: container.id,
            containerName: container.name,
            network: network.name,
            ip: network.ip,
            port: targetPort,
            address: formatGatewayUpstreamAddress(network.ip, targetPort),
            health: container.health,
            requests: null,
            fails: null,
        });
    }
    targets.sort((a, b) => a.address.localeCompare(b.address));
    return { targets, networks: Array.from(networks).sort((a, b) => a.localeCompare(b)) };
}

export interface DiscoverRouteTargetsInput {
    stackPath: string;
    service: string;
    targetPort: number;
}

/**
 * Query Docker for the running containers of a compose service. Containers are
 * matched by the compose working directory label so custom compose project names
 * work without resolving the compose file first.
 */
export async function discoverRouteTargets(runner: GatewayCommandRunner, input: DiscoverRouteTargetsInput): Promise<RouteTargetSelection> {
    const ps = await runner(
        "docker",
        [
            "ps",
            "-q",
            "--filter",
            `label=com.docker.compose.project.working_dir=${input.stackPath}`,
            "--filter",
            `label=com.docker.compose.service=${input.service}`,
        ],
        { timeoutMs: 15_000 },
    );
    if (ps.error || ps.code !== 0) {
        throw new Error(
            "Failed to list containers for the gateway route: " + (ps.stderr || ps.error?.message || "docker ps failed").trim(),
        );
    }
    const ids = ps.stdout
        .split(/\s+/)
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    if (ids.length === 0) {
        return { targets: [], networks: [] };
    }
    const inspect = await runner("docker", ["inspect", ...ids], { timeoutMs: 20_000, maxBuffer: 20 * 1024 * 1024 });
    if (inspect.error || inspect.code !== 0) {
        throw new Error(
            "Failed to inspect containers for the gateway route: " +
                (inspect.stderr || inspect.error?.message || "docker inspect failed").trim(),
        );
    }
    return selectRouteTargets(parseInspectedContainers(inspect.stdout), input.service, input.targetPort);
}

export function composeServiceExists(composeYaml: string, service: string): boolean {
    return detectComposeServicePorts(composeYaml).some((entry) => entry.service === service);
}
