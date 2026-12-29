import { spawn as nodeSpawn } from "node:child_process";

export interface GatewayDockerEvent {
    action: string;
    project: string;
    service: string;
    containerId: string;
}

export interface GatewayEventStdout {
    on(event: "data", listener: (chunk: unknown) => void): unknown;
}

export interface GatewayEventStream {
    stdout: GatewayEventStdout | null;
    kill(signal?: NodeJS.Signals | number): boolean;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type GatewayEventSpawn = (command: string, args: string[]) => GatewayEventStream;

export interface DockerEventsWatcherOptions {
    spawn?: GatewayEventSpawn;
    reconnectDelaysMs?: readonly number[];
    /** Called after a dropped event stream is re-established. */
    onReconnected?: () => void;
}

export const GATEWAY_EVENT_ACTIONS = ["start", "die", "stop", "restart", "destroy", "create", "kill", "pause", "unpause"] as const;

const DEFAULT_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 15000, 30000];

const defaultSpawn: GatewayEventSpawn = (command, args) => {
    return nodeSpawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }) as unknown as GatewayEventStream;
};

/** Parse one `docker events --format '{{json .}}'` line. */
export function parseDockerEventLine(line: string): GatewayDockerEvent | null {
    let raw: unknown;
    try {
        raw = JSON.parse(line);
    } catch {
        return null;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const action = typeof record.Action === "string" ? record.Action : typeof record.status === "string" ? record.status : "";
    if (!action) {
        return null;
    }
    const actor = typeof record.Actor === "object" && record.Actor !== null ? (record.Actor as Record<string, unknown>) : {};
    const attributes =
        typeof actor.Attributes === "object" && actor.Attributes !== null ? (actor.Attributes as Record<string, unknown>) : {};
    const attributesOf = (key: string): string => (typeof attributes[key] === "string" ? (attributes[key] as string) : "");
    return {
        action,
        project: attributesOf("com.docker.compose.project"),
        service: attributesOf("com.docker.compose.service"),
        containerId: typeof actor.ID === "string" ? actor.ID : typeof record.id === "string" ? record.id : "",
    };
}

/**
 * Long-lived `docker events` stream for compose containers with debounced reconnect.
 * Docker event filters cannot select only compose projects, so events without a
 * project label are dropped; the caller filters by project.
 */
export class DockerEventsWatcher {
    private readonly spawn: GatewayEventSpawn;
    private readonly delays: readonly number[];
    private readonly onReconnected?: () => void;
    private child: GatewayEventStream | null = null;
    private stopped = true;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private attempt = 0;
    private buffer = "";
    private connectedOnce = false;

    constructor(
        private readonly onEvent: (event: GatewayDockerEvent) => void,
        options: DockerEventsWatcherOptions = {},
    ) {
        this.spawn = options.spawn ?? defaultSpawn;
        this.delays =
            options.reconnectDelaysMs && options.reconnectDelaysMs.length > 0 ? options.reconnectDelaysMs : DEFAULT_RECONNECT_DELAYS_MS;
        this.onReconnected = options.onReconnected;
    }

    get running(): boolean {
        return !this.stopped;
    }

    start(): void {
        if (!this.stopped) {
            return;
        }
        this.stopped = false;
        this.attempt = 0;
        this.connectedOnce = false;
        this.openStream();
    }

    stop(): void {
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        const child = this.child;
        this.child = null;
        this.buffer = "";
        try {
            child?.kill("SIGTERM");
        } catch {
            // Process already gone.
        }
    }

    private openStream(): void {
        if (this.stopped) {
            return;
        }
        const args = ["events", "--format", "{{json .}}", "--filter", "type=container", "--filter", "label=com.docker.compose.project"];
        for (const action of GATEWAY_EVENT_ACTIONS) {
            args.push("--filter", `event=${action}`);
        }
        let child: GatewayEventStream;
        try {
            child = this.spawn("docker", args);
        } catch {
            this.scheduleReconnect();
            return;
        }
        this.child = child;
        this.buffer = "";
        if (this.connectedOnce) {
            this.onReconnected?.();
        }
        this.connectedOnce = true;
        child.stdout?.on("data", (chunk: unknown) => {
            if (this.child !== child || this.stopped) {
                return;
            }
            this.handleData(chunk);
        });
        const handleGone = () => {
            if (this.child !== child) {
                return;
            }
            this.child = null;
            if (!this.stopped) {
                this.scheduleReconnect();
            }
        };
        child.on("error", handleGone);
        child.on("exit", handleGone);
        child.on("close", handleGone);
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return;
        }
        const delay = this.delays[Math.min(this.attempt, this.delays.length - 1)];
        this.attempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.openStream();
        }, delay);
        this.reconnectTimer.unref?.();
    }

    private handleData(chunk: unknown): void {
        this.buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
        let newline = this.buffer.indexOf("\n");
        while (newline !== -1) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) {
                const event = parseDockerEventLine(line);
                if (event && event.project) {
                    this.attempt = 0;
                    this.onEvent(event);
                }
            }
            newline = this.buffer.indexOf("\n");
        }
    }
}
