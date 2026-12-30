import { log } from "../log";
import type { Runtime } from "../runtime";
import {
    OPS_AUTO_SLEEP_CPU_PERCENT_THRESHOLD,
    OPS_AUTO_SLEEP_NETWORK_BYTES_THRESHOLD,
    OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS,
} from "../../common/ops-auto-sleep";
import { getDockerStats } from "./docker";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import { autoSleepStatesFor, resetAutoSleepState, type AutoSleepStackState } from "./ops-auto-sleep-state";
import type { OpsConfig } from "./ops-types";
import { acquireStackLocks, isStackLocked } from "./stack-locks";
import type { TerminalSink } from "./terminals";

const MAX_DETAIL_LENGTH = 4000;
/** A late or missed sample breaks the continuous observation window. */
const AUTO_SLEEP_MAX_SAMPLE_GAP_MS = OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS * 2;
const RUNNING_CONTAINER_STATUSES = new Set(["running", "healthy", "unhealthy", "starting", "restarting"]);

/** Sink for automated stack operations; their output is not attached to a browser session. */
const OPS_SINK: TerminalSink = {
    id: "ops",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

/** Minimal view of the Stack object used by auto-sleep. */
interface AutoSleepStack {
    path: string;
    isManagedByDockge: boolean;
    managedKind?: string | null;
    getOperation(endpoint: string): unknown;
    getServiceStatusList(): Promise<Map<string, unknown[]>>;
    stop(sink: TerminalSink): Promise<number>;
}

export { resetAutoSleepState } from "./ops-auto-sleep-state";

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Errors raised when another compose operation owns the stack terminal or lock. */
function isOperationCollision(error: unknown): boolean {
    const message = messageOf(error);
    return (
        message.includes("Another operation is already running") ||
        message.includes("Another stack operation is already in progress") ||
        message.includes("Another placement is already in progress")
    );
}

function boundedDetail(value: unknown): string {
    let text: string;
    try {
        const serialized = JSON.stringify(value);
        text = typeof serialized === "string" ? serialized : String(serialized);
    } catch {
        text = JSON.stringify({ error: "unserializable detail" });
    }
    if (text.length > MAX_DETAIL_LENGTH) {
        return text.slice(0, MAX_DETAIL_LENGTH - 3) + "...";
    }
    return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the `CPUPerc` value reported by `docker stats --format json`. */
export function parseDockerCpuPercent(raw: unknown): number | null {
    if (typeof raw !== "string") {
        return null;
    }
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*$/.exec(raw);
    if (!match) {
        return null;
    }
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
}

function parseDockerBytes(raw: string): number | null {
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)\s*$/.exec(raw);
    if (!match) {
        return null;
    }
    const value = Number(match[1]);
    if (!Number.isFinite(value)) {
        return null;
    }
    const unit = match[2].toLowerCase();
    let multiplier: number;
    switch (unit) {
        case "":
        case "b":
            multiplier = 1;
            break;
        case "kb":
            multiplier = 1_000;
            break;
        case "kib":
            multiplier = 1024;
            break;
        case "mb":
            multiplier = 1_000_000;
            break;
        case "mib":
            multiplier = 1024 ** 2;
            break;
        case "gb":
            multiplier = 1_000_000_000;
            break;
        case "gib":
            multiplier = 1024 ** 3;
            break;
        case "tb":
            multiplier = 1_000_000_000_000;
            break;
        case "tib":
            multiplier = 1024 ** 4;
            break;
        default:
            return null;
    }
    return value * multiplier;
}

/** Parse the `NetIO` rx/tx pair reported by `docker stats --format json` into total bytes. */
export function parseDockerNetworkBytes(raw: unknown): number | null {
    if (typeof raw !== "string") {
        return null;
    }
    const parts = raw.split("/");
    if (parts.length !== 2) {
        return null;
    }
    const received = parseDockerBytes(parts[0]);
    const sent = parseDockerBytes(parts[1]);
    if (received === null || sent === null) {
        return null;
    }
    return received + sent;
}

/** Container names for services whose compose state is a running state. */
function runningContainerNames(services: Map<string, unknown[]>): string[] {
    const names = new Set<string>();
    for (const entries of services.values()) {
        for (const entry of entries) {
            if (!isRecord(entry)) {
                continue;
            }
            const status = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
            const name = typeof entry.name === "string" ? entry.name : "";
            if (name && RUNNING_CONTAINER_STATUSES.has(status)) {
                names.add(name);
            }
        }
    }
    return Array.from(names).sort();
}

function markActivity(state: AutoSleepStackState, nowMs: number): void {
    state.lastActivityAt = nowMs;
    state.lastSampleAt = nowMs;
}

async function recordAutoSleepRun(
    runtime: Runtime,
    stackName: string,
    status: "success" | "failed",
    detail: string,
    nowMs: number,
): Promise<void> {
    const at = new Date(nowMs).toISOString();
    try {
        recordOpsRun(runtime, { kind: "auto-sleep", stackName, status, detail, startedAt: at, finishedAt: at });
    } catch (error) {
        log.error("ops", "Failed to record auto-sleep run for stack " + stackName + ": " + messageOf(error));
    }
}

async function recordAutoSleepFailure(
    runtime: Runtime,
    config: OpsConfig,
    stackName: string,
    error: unknown,
    nowMs: number,
): Promise<void> {
    const message = messageOf(error);
    await recordAutoSleepRun(
        runtime,
        stackName,
        "failed",
        boundedDetail({ error: message, idleMinutes: config.autoSleep.idleMinutes }),
        nowMs,
    );
    try {
        await recordOpsAlert(runtime, {
            kind: "auto-sleep-failed",
            dedupeKey: "auto-sleep-failed:" + stackName,
            subject: "Auto-sleep failed for stack " + stackName,
            message: "Failed to stop idle stack " + stackName + ": " + message,
            payload: { stackName, error: message, idleMinutes: config.autoSleep.idleMinutes },
            cooldownMinutes: config.alerts.cooldownMinutes,
        });
    } catch (alertError) {
        log.warn("ops", "Failed to record auto-sleep failure alert for stack " + stackName + ": " + messageOf(alertError));
    }
}

async function sleepStack(
    runtime: Runtime,
    config: OpsConfig,
    stackName: string,
    stack: AutoSleepStack,
    containers: string[],
    state: AutoSleepStackState,
    states: Map<string, AutoSleepStackState>,
    nowMs: number,
): Promise<void> {
    let release: () => void;
    try {
        // Also take the placement lock namespace so a placement cannot start
        // between the check below and the stop action.
        release = acquireStackLocks([stackName, "placement:" + stackName]);
    } catch {
        log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": stack lock held");
        markActivity(state, nowMs);
        return;
    }
    try {
        if (stack.getOperation("") || runtime.terminalService.hasActiveTerminalForPath(stack.path)) {
            log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": operation or terminal started");
            markActivity(state, nowMs);
            return;
        }
        // Re-check running containers under the lock; the stack may have been
        // stopped manually since the sample was taken.
        let services: Map<string, unknown[]>;
        try {
            services = await stack.getServiceStatusList();
        } catch {
            services = new Map();
        }
        if (runningContainerNames(services).length === 0) {
            states.delete(stackName);
            return;
        }
        // Final check immediately before stopping: a browser start, deploy or
        // restart can begin while the container list was being read.
        if (stack.getOperation("") || runtime.terminalService.hasActiveTerminalForPath(stack.path)) {
            log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": operation or terminal started before stop");
            markActivity(state, nowMs);
            return;
        }
        const idleSince = new Date(state.lastActivityAt).toISOString();
        try {
            const exitCode = await stack.stop(OPS_SINK);
            if (typeof exitCode === "number" && exitCode !== 0) {
                throw new Error("docker compose stop exited with code " + exitCode);
            }
            await recordAutoSleepRun(
                runtime,
                stackName,
                "success",
                boundedDetail({
                    idleMinutes: config.autoSleep.idleMinutes,
                    idleSince,
                    containers: containers.length,
                    sampleIntervalSeconds: OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS / 1000,
                }),
                nowMs,
            );
            states.delete(stackName);
            log.info("ops", "Auto-slept idle stack " + stackName + " after " + config.autoSleep.idleMinutes + " min");
        } catch (error) {
            // A failed stop re-arms the full idle window so repeated ticks do not spam runs or alerts.
            markActivity(state, nowMs);
            if (isOperationCollision(error)) {
                // A start/deploy/restart collision is a skip, not a failed sleep.
                log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": compose operation started before stop");
                return;
            }
            log.warn("ops", "Auto-sleep failed for stack " + stackName + ": " + messageOf(error));
            await recordAutoSleepFailure(runtime, config, stackName, error, nowMs);
        }
    } finally {
        release();
    }
}

async function processStack(runtime: Runtime, config: OpsConfig, stackName: string, nowMs: number): Promise<void> {
    const states = autoSleepStatesFor(runtime);
    let state = states.get(stackName);
    if (!state) {
        state = { lastActivityAt: nowMs, lastSampleAt: null, containerNet: new Map(), gatewayRequests: null };
        states.set(stackName, state);
    }

    let stack: AutoSleepStack;
    try {
        stack = (await runtime.stackService.getStack(stackName)) as unknown as AutoSleepStack;
    } catch (error) {
        log.debug("ops", "Skipping auto-sleep for missing stack " + stackName + ": " + messageOf(error));
        states.delete(stackName);
        return;
    }
    if (!stack.isManagedByDockge || stack.managedKind) {
        states.delete(stackName);
        return;
    }

    let services: Map<string, unknown[]>;
    try {
        services = await stack.getServiceStatusList();
    } catch (error) {
        log.debug("ops", "Auto-sleep cannot read containers for stack " + stackName + ": " + messageOf(error));
        markActivity(state, nowMs);
        return;
    }
    const containers = runningContainerNames(services);
    if (containers.length === 0) {
        // Already stopped: forget the stack so a later manual start begins a fresh idle window.
        states.delete(stackName);
        return;
    }

    if (stack.getOperation("") || runtime.terminalService.hasActiveTerminalForPath(stack.path)) {
        log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": operation or terminal active");
        markActivity(state, nowMs);
        return;
    }
    if (isStackLocked(stackName) || isStackLocked("placement:" + stackName)) {
        log.debug("ops", "Skipping auto-sleep for stack " + stackName + ": stack lock held");
        markActivity(state, nowMs);
        return;
    }

    // A late or missed sample breaks continuous idle observation.
    let baselineReset = false;
    if (state.lastSampleAt !== null && nowMs - state.lastSampleAt > AUTO_SLEEP_MAX_SAMPLE_GAP_MS) {
        state.containerNet.clear();
        state.gatewayRequests = null;
        baselineReset = true;
    }

    let gatewayActive = false;
    let gatewayUnavailable = false;
    let nextGatewayRequests: number | null = state.gatewayRequests;
    try {
        const traffic = await runtime.gateway.getStackTraffic(stackName);
        if (!traffic.routed) {
            nextGatewayRequests = null;
        } else if (!traffic.available || traffic.requests === null) {
            gatewayUnavailable = true;
        } else {
            if (traffic.activeRequests > 0 || traffic.activeStreams > 0) {
                gatewayActive = true;
            }
            const previous = state.gatewayRequests;
            if (previous === null) {
                baselineReset = true;
            } else if (traffic.requests !== previous) {
                gatewayActive = true;
            }
            nextGatewayRequests = traffic.requests;
        }
    } catch (error) {
        log.debug("ops", "Gateway traffic unavailable for stack " + stackName + ": " + messageOf(error));
        gatewayUnavailable = true;
    }
    if (gatewayUnavailable) {
        // Missing or failed gateway signals must never make a routed stack look idle.
        markActivity(state, nowMs);
        return;
    }

    const stats = await getDockerStats();
    const nextContainerNet = new Map<string, number>();
    let active = gatewayActive;
    for (const containerName of containers) {
        const raw = (stats as Record<string, unknown>)[containerName];
        if (!isRecord(raw)) {
            markActivity(state, nowMs);
            return;
        }
        const cpu = parseDockerCpuPercent(raw.CPUPerc);
        const net = parseDockerNetworkBytes(raw.NetIO);
        if (cpu === null || net === null) {
            markActivity(state, nowMs);
            return;
        }
        if (cpu >= OPS_AUTO_SLEEP_CPU_PERCENT_THRESHOLD) {
            active = true;
        }
        const previous = state.containerNet.get(containerName);
        if (previous === undefined) {
            baselineReset = true;
        } else if (net < previous || net - previous >= OPS_AUTO_SLEEP_NETWORK_BYTES_THRESHOLD) {
            active = true;
        }
        nextContainerNet.set(containerName, net);
    }
    state.containerNet = nextContainerNet;
    state.gatewayRequests = nextGatewayRequests;

    if (active || baselineReset) {
        markActivity(state, nowMs);
        return;
    }
    state.lastSampleAt = nowMs;
    const idleWindowMs = config.autoSleep.idleMinutes * 60_000;
    if (nowMs - state.lastActivityAt < idleWindowMs) {
        return;
    }
    await sleepStack(runtime, config, stackName, stack, containers, state, states, nowMs);
}

/**
 * Evaluate auto-sleep once. Stacks without a policy opt-in are skipped; each
 * stack is isolated so one failure cannot block the others. Never throws.
 */
export async function runOpsAutoSleep(runtime: Runtime, now: Date = new Date()): Promise<void> {
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.error("ops", "Failed to load ops configuration: " + messageOf(error));
        return;
    }
    if (!config.autoSleep.enabled) {
        // Disabling the gate clears prior idle windows; re-enabling starts fresh.
        resetAutoSleepState(runtime);
        return;
    }
    const policies = config.policies ?? {};
    const optedIn = Object.keys(policies)
        .filter((stackName) => policies[stackName]?.autoSleep === true)
        .sort();
    const states = autoSleepStatesFor(runtime);
    for (const tracked of Array.from(states.keys())) {
        if (!optedIn.includes(tracked)) {
            states.delete(tracked);
        }
    }
    const nowMs = now.getTime();
    for (const stackName of optedIn) {
        try {
            await processStack(runtime, config, stackName, nowMs);
        } catch (error) {
            log.warn("ops", "Auto-sleep failed for stack " + stackName + ": " + messageOf(error));
        }
    }
}
