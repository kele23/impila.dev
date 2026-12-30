import { RUNNING } from "../../common/util-common";
import type { LogRotationSettings } from "../../common/log-rotation";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { runCommand, type CommandResult } from "./commands";
import {
    analyzeStackLogRotation,
    detectMainComposeFile,
    hasComposeFileEnvOverride,
    removeStackLogRotationOverride,
    writeStackLogRotationOverride,
    type LogRotationBuildResult,
} from "./log-rotation-override";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import type {
    OpsLogRotationContainerStatus,
    OpsLogRotationStackState,
    OpsLogRotationStackStatus,
    OpsLogRotationStatus,
    OpsRun,
} from "./ops-types";
import { withStackLocks } from "./stack-locks";
import type { TerminalSink } from "./terminals";

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_DETAIL_LENGTH = 4000;
const MAX_INSPECT_CONTAINERS = 500;

const OPS_SINK: TerminalSink = {
    id: "ops",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

interface OpsStack {
    path: string;
    status?: number;
    isManagedByDockge?: boolean;
    managedKind?: string | null;
    getOperation?(endpoint: string): unknown;
    getComposeOptions(command: string, ...extraOptions: string[]): string[];
    getComposeOptionsReadOnly?(command: string, ...extraOptions: string[]): string[];
    deploy?(sink: TerminalSink): Promise<unknown>;
}

interface StackTarget {
    stackName: string;
    stack: OpsStack;
}

interface InspectedContainer {
    name: string;
    service: string | null;
    driver: string;
    maxSize: string | null;
    maxFiles: string | null;
    running: boolean;
}

interface ApplyStackResult {
    stackName: string;
    status: "success" | "failed" | "skipped";
    action: "recreated" | "prepared" | "compliant" | "unsupported" | "skipped" | "failed";
    running: boolean;
    recreated: boolean;
    services: number;
    overriddenServices: string[];
    unsupportedServices: Array<{ service: string; driver: string }>;
    error: string | null;
    message: string | null;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function commandErrorText(res: CommandResult): string {
    if (res.error?.message) {
        return res.error.message;
    }
    const stderr = res.stderr.trim();
    if (stderr.length > 0) {
        return stderr;
    }
    const stdout = res.stdout.trim();
    if (stdout.length > 0) {
        return stdout;
    }
    if (res.timedOut) {
        return "command timed out";
    }
    if (res.code !== null) {
        return "exit code " + res.code;
    }
    return "command failed";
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOption(value: unknown): string | null {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return null;
}

async function listManagedStacks(runtime: Runtime): Promise<StackTarget[]> {
    const stackService = runtime.stackService as { getStackList?: () => Promise<Map<string, OpsStack>> } | undefined;
    if (!stackService || typeof stackService.getStackList !== "function") {
        return [];
    }
    let stacks: Map<string, OpsStack>;
    try {
        stacks = await stackService.getStackList();
    } catch (error) {
        log.warn("ops", "Failed to list stacks for log rotation: " + messageOf(error));
        return [];
    }
    const targets: StackTarget[] = [];
    for (const stackName of Array.from(stacks.keys()).sort()) {
        const stack = stacks.get(stackName);
        if (!stack || typeof stack.path !== "string" || stack.path.length === 0) {
            continue;
        }
        if (stack.isManagedByDockge === false || (stack.managedKind ?? null) !== null) {
            continue;
        }
        targets.push({ stackName, stack });
    }
    return targets;
}

async function listContainerIdsForInspection(stack: OpsStack): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
    let res: CommandResult;
    try {
        const composePs = stack.getComposeOptionsReadOnly?.("ps", "-a", "-q") ?? stack.getComposeOptions("ps", "-a", "-q");
        res = await runCommand("docker", composePs, {
            cwd: stack.path,
            timeoutMs: COMMAND_TIMEOUT_MS,
        });
    } catch (error) {
        return { ok: false, error: "Failed to list stack containers: " + messageOf(error) };
    }
    if (res.error || res.code !== 0) {
        return { ok: false, error: "Failed to list stack containers: " + commandErrorText(res) };
    }
    const ids = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, MAX_INSPECT_CONTAINERS);
    return { ok: true, ids };
}

function parseInspectContainer(value: unknown): InspectedContainer | null {
    if (!isPlainObject(value)) {
        return null;
    }
    const rawName = typeof value.Name === "string" ? value.Name.replace(/^\/+/, "") : "";
    const state = isPlainObject(value.State) ? value.State : {};
    const config = isPlainObject(value.Config) ? value.Config : {};
    const labels = isPlainObject(config.Labels) ? config.Labels : {};
    const hostConfig = isPlainObject(value.HostConfig) ? value.HostConfig : {};
    const logConfig = isPlainObject(hostConfig.LogConfig) ? hostConfig.LogConfig : {};
    const options = isPlainObject(logConfig.Config) ? logConfig.Config : {};
    const serviceLabel = labels["com.docker.compose.service"];
    const running = state.Running === true || state.Status === "running";
    return {
        name: rawName.length > 0 ? rawName : "unknown",
        service: typeof serviceLabel === "string" && serviceLabel.length > 0 ? serviceLabel : null,
        driver: typeof logConfig.Type === "string" ? logConfig.Type : "",
        maxSize: stringOption(options["max-size"]),
        maxFiles: stringOption(options["max-file"]),
        running,
    };
}

async function inspectStackContainers(
    stack: OpsStack,
): Promise<{ ok: true; containers: InspectedContainer[] } | { ok: false; error: string }> {
    const listed = await listContainerIdsForInspection(stack);
    if (!listed.ok) {
        return listed;
    }
    if (listed.ids.length === 0) {
        return { ok: true, containers: [] };
    }
    let res: CommandResult;
    try {
        res = await runCommand("docker", ["inspect", ...listed.ids], {
            timeoutMs: COMMAND_TIMEOUT_MS,
        });
    } catch (error) {
        return { ok: false, error: "Failed to inspect stack containers: " + messageOf(error) };
    }
    if (res.error || res.code !== 0) {
        return { ok: false, error: "Failed to inspect stack containers: " + commandErrorText(res) };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(res.stdout);
    } catch {
        return { ok: false, error: "Failed to parse container inspection output" };
    }
    if (!Array.isArray(parsed)) {
        return { ok: false, error: "Container inspection output was not an array" };
    }
    const containers: InspectedContainer[] = [];
    for (const entry of parsed) {
        const container = parseInspectContainer(entry);
        if (container) {
            containers.push(container);
        }
    }
    return { ok: true, containers };
}

function evaluateContainers(
    inspected: InspectedContainer[],
    build: LogRotationBuildResult,
    settings: LogRotationSettings,
): OpsLogRotationContainerStatus[] {
    return inspected.map((container) => {
        const inOverride = container.service !== null && build.desiredDrivers[container.service] !== undefined;
        const desiredDriver = container.service !== null ? build.desiredDrivers[container.service] : undefined;
        const rotatableDriver = container.driver === "json-file" || container.driver === "local";
        const supported = inOverride && rotatableDriver && desiredDriver !== undefined;
        const compliant =
            supported &&
            desiredDriver !== undefined &&
            container.driver === desiredDriver &&
            container.maxSize === settings.maxSize &&
            container.maxFiles === String(settings.maxFiles);
        return {
            name: container.name,
            service: container.service,
            driver: container.driver,
            maxSize: container.maxSize,
            maxFiles: container.maxFiles,
            running: container.running,
            supported,
            compliant,
        };
    });
}

function unsupportedMessage(build: LogRotationBuildResult, containers: OpsLogRotationContainerStatus[]): string | null {
    const parts: string[] = [];
    for (const entry of build.unsupportedServices) {
        parts.push(entry.service + " uses log driver " + entry.driver);
    }
    for (const container of containers) {
        if (!container.supported && container.service !== null) {
            const reason = container.driver.length > 0 ? "log driver " + container.driver : "no log driver";
            const text = container.service + " (" + reason + ")";
            if (!parts.includes(text)) {
                parts.push(text);
            }
        }
    }
    return parts.length > 0 ? "Skipped unsupported services: " + parts.join(", ") : null;
}

function emptyStackStatus(stackName: string, state: OpsLogRotationStackState, message: string): OpsLogRotationStackStatus {
    return {
        stackName,
        status: state,
        running: false,
        services: 0,
        overriddenServices: [],
        unsupportedServices: [],
        containers: [],
        message,
    };
}

async function computeStackStatus(stackName: string, stack: OpsStack, settings: LogRotationSettings): Promise<OpsLogRotationStackStatus> {
    const mainFile = detectMainComposeFile(stack.path);
    if (mainFile === null) {
        return emptyStackStatus(stackName, "error", "Stack has no compose file");
    }
    if (hasComposeFileEnvOverride(stack.path)) {
        const analysis = analyzeStackLogRotation(stack.path, mainFile, settings);
        const build = analysis.build;
        return {
            stackName,
            status: "unsupported",
            running: stack.status === RUNNING,
            services: build.ok ? build.services.length : 0,
            overriddenServices: build.ok ? build.overriddenServices : [],
            unsupportedServices: build.ok ? build.unsupportedServices : [],
            containers: [],
            message: "COMPOSE_FILE is set; skipping the generated log rotation override",
        };
    }
    const analysis = analyzeStackLogRotation(stack.path, mainFile, settings);
    const build = analysis.build;
    if (!build.ok) {
        return emptyStackStatus(stackName, "error", build.error ?? "Could not analyze compose files");
    }
    const inspected = await inspectStackContainers(stack);
    if (!inspected.ok) {
        return {
            stackName,
            status: "error",
            running: stack.status === RUNNING,
            services: build.services.length,
            overriddenServices: build.overriddenServices,
            unsupportedServices: build.unsupportedServices,
            containers: [],
            message: inspected.error,
        };
    }
    const containers = evaluateContainers(inspected.containers, build, settings);
    const hasPending = containers.some((container) => container.supported && !container.compliant);
    const hasUnsupported = containers.some((container) => !container.supported) || build.unsupportedServices.length > 0;
    const running = stack.status === RUNNING;
    let state: OpsLogRotationStackState;
    let message: string | null = null;
    if (hasPending) {
        state = "pending";
        if (!running) {
            message = "Waiting for the stack to be started or deployed";
        }
    } else if (hasUnsupported) {
        state = "unsupported";
        message = unsupportedMessage(build, containers);
    } else if (containers.length === 0) {
        state = "pending";
        message = "Override ready; containers will use it when created";
    } else {
        state = "compliant";
    }
    return {
        stackName,
        status: state,
        running,
        services: build.services.length,
        overriddenServices: build.overriddenServices,
        unsupportedServices: build.unsupportedServices,
        containers,
        message,
    };
}

/** Compliance report for local managed stacks; read-only (never writes overrides or recreates). */
export async function getOpsLogRotationStatus(runtime: Runtime, now: Date = new Date()): Promise<OpsLogRotationStatus> {
    const config = await getOpsConfig(runtime);
    const settings = config.logRotation;
    const targets = await listManagedStacks(runtime);
    if (!settings.enabled) {
        const skipped: OpsLogRotationStackStatus[] = targets.map((target) => ({
            stackName: target.stackName,
            status: "skipped",
            running: target.stack.status === RUNNING,
            services: 0,
            overriddenServices: [],
            unsupportedServices: [],
            containers: [],
            message: "Log rotation is disabled",
        }));
        return { enabled: false, maxSize: settings.maxSize, maxFiles: settings.maxFiles, checkedAt: now.toISOString(), stacks: skipped };
    }
    const stacks: OpsLogRotationStackStatus[] = [];
    for (const target of targets) {
        try {
            stacks.push(await computeStackStatus(target.stackName, target.stack, settings));
        } catch (error) {
            stacks.push(emptyStackStatus(target.stackName, "error", messageOf(error)));
        }
    }
    return { enabled: true, maxSize: settings.maxSize, maxFiles: settings.maxFiles, checkedAt: now.toISOString(), stacks };
}

function skippedResult(stackName: string, running: boolean, message: string): ApplyStackResult {
    return {
        stackName,
        status: "skipped",
        action: "skipped",
        running,
        recreated: false,
        services: 0,
        overriddenServices: [],
        unsupportedServices: [],
        error: null,
        message,
    };
}

function failedResult(stackName: string, running: boolean, error: string, extra: Partial<ApplyStackResult> = {}): ApplyStackResult {
    return {
        stackName,
        status: "failed",
        action: "failed",
        running,
        recreated: extra.recreated ?? false,
        services: extra.services ?? 0,
        overriddenServices: extra.overriddenServices ?? [],
        unsupportedServices: extra.unsupportedServices ?? [],
        error,
        message: extra.message ?? null,
    };
}

async function applyStack(runtime: Runtime, target: StackTarget, settings: LogRotationSettings): Promise<ApplyStackResult> {
    const { stackName, stack } = target;
    const running = stack.status === RUNNING;
    if (typeof stack.getOperation === "function" && stack.getOperation("")) {
        return skippedResult(stackName, running, "Compose operation in progress");
    }
    try {
        return await withStackLocks([stackName], async () => {
            if (typeof stack.getOperation === "function" && stack.getOperation("")) {
                return skippedResult(stackName, running, "Compose operation in progress");
            }
            if (hasComposeFileEnvOverride(stack.path)) {
                removeStackLogRotationOverride(stack.path);
                return {
                    stackName,
                    status: "success",
                    action: "unsupported",
                    running,
                    recreated: false,
                    services: 0,
                    overriddenServices: [],
                    unsupportedServices: [],
                    error: null,
                    message: "COMPOSE_FILE is set; skipping the generated log rotation override",
                };
            }
            const mainFile = detectMainComposeFile(stack.path);
            if (mainFile === null) {
                return failedResult(stackName, running, "Stack has no compose file");
            }
            const write = writeStackLogRotationOverride(stack.path, mainFile, settings);
            if (!write.ok) {
                return failedResult(stackName, running, write.error ?? "Could not generate the log rotation override", {
                    services: write.services.length,
                    overriddenServices: write.overriddenServices,
                    unsupportedServices: write.unsupportedServices,
                });
            }
            const inspected = await inspectStackContainers(stack);
            if (!inspected.ok) {
                return failedResult(stackName, running, inspected.error, {
                    services: write.services.length,
                    overriddenServices: write.overriddenServices,
                    unsupportedServices: write.unsupportedServices,
                });
            }
            const containers = evaluateContainers(inspected.containers, write, settings);
            const hasPending = containers.some((container) => container.supported && !container.compliant);
            const hasUnsupported = containers.some((container) => !container.supported) || write.unsupportedServices.length > 0;
            const base = {
                running,
                services: write.services.length,
                overriddenServices: write.overriddenServices,
                unsupportedServices: write.unsupportedServices,
            };
            if (hasPending && running && write.content !== null) {
                if (typeof stack.deploy !== "function") {
                    return failedResult(stackName, running, "Stack cannot be recreated: deploy is unavailable", base);
                }
                try {
                    await stack.deploy(OPS_SINK);
                } catch (error) {
                    return failedResult(stackName, running, "Recreate failed: " + messageOf(error), base);
                }
                const after = await inspectStackContainers(stack);
                if (!after.ok) {
                    return failedResult(stackName, running, "Recreate verification failed: " + after.error, { ...base, recreated: true });
                }
                const afterContainers = evaluateContainers(after.containers, write, settings);
                if (afterContainers.some((container) => container.supported && !container.compliant)) {
                    return failedResult(stackName, running, "Containers are still not compliant after recreate", {
                        ...base,
                        recreated: true,
                    });
                }
                return {
                    stackName,
                    status: "success",
                    action: "recreated",
                    ...base,
                    recreated: true,
                    error: null,
                    message: null,
                };
            }
            if (hasPending) {
                return {
                    stackName,
                    status: "success",
                    action: "prepared",
                    ...base,
                    recreated: false,
                    error: null,
                    message: running
                        ? "Recreation was not possible"
                        : "Override prepared; containers are recreated on the next start or deploy",
                };
            }
            if (hasUnsupported) {
                return {
                    stackName,
                    status: "success",
                    action: "unsupported",
                    ...base,
                    recreated: false,
                    error: null,
                    message: unsupportedMessage(write, containers),
                };
            }
            return {
                stackName,
                status: "success",
                action: containers.length === 0 ? "prepared" : "compliant",
                ...base,
                recreated: false,
                error: null,
                message: containers.length === 0 ? "Override prepared; containers will use it when created" : null,
            };
        });
    } catch (error) {
        const message = messageOf(error);
        if (message.includes("Another stack operation is already in progress")) {
            return skippedResult(stackName, running, "Stack lock held");
        }
        return failedResult(stackName, running, message);
    }
}

export interface StackLogRotationSyncResult {
    action: "written" | "removed" | "unchanged" | "skipped" | "error";
    error?: string;
}

/**
 * Synchronously (before a restored or imported stack is started) regenerate or
 * remove the generated log rotation override according to the current Ops
 * config. Never throws; failures are logged so restore/move still complete.
 */
export async function syncStackLogRotationOverride(runtime: Runtime, stackDir: string): Promise<StackLogRotationSyncResult> {
    try {
        if (!runtime.settings) {
            return { action: "skipped" };
        }
        const config = await getOpsConfig(runtime);
        const settings = config.logRotation;
        if (!settings.enabled) {
            const removed = removeStackLogRotationOverride(stackDir);
            return { action: removed ? "removed" : "skipped" };
        }
        if (hasComposeFileEnvOverride(stackDir)) {
            removeStackLogRotationOverride(stackDir);
            return { action: "skipped", error: "COMPOSE_FILE is set; skipping the generated log rotation override" };
        }
        const mainFile = detectMainComposeFile(stackDir);
        if (mainFile === null) {
            return { action: "skipped" };
        }
        const result = writeStackLogRotationOverride(stackDir, mainFile, settings);
        if (!result.ok) {
            log.warn("ops", "Log rotation override skipped for " + stackDir + ": " + (result.error ?? "unknown error"));
            return { action: "error", error: result.error ?? "unknown error" };
        }
        if (result.content === null) {
            return { action: result.removed ? "removed" : "unchanged" };
        }
        return { action: result.changed ? "written" : "unchanged" };
    } catch (error) {
        const message = messageOf(error);
        log.warn("ops", "Log rotation override sync failed for " + stackDir + ": " + message);
        return { action: "error", error: message };
    }
}

/**
 * Apply container log rotation to local managed stacks: regenerate the
 * per-stack Compose override, inspect existing containers and recreate only
 * running stacks whose supported containers are non-compliant. Recreation is
 * explicit (manual task); no automatic tick ever restarts containers. Records
 * one structured ops_run (kind "log-rotation") and alerts on failures.
 */
export async function runOpsLogRotation(runtime: Runtime, now: Date, options: { manual?: boolean } = {}): Promise<OpsRun | null> {
    const manual = options.manual === true;
    let config;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.error("ops", "Failed to load ops configuration: " + messageOf(error));
        return null;
    }
    const settings = config.logRotation;
    if (!settings.enabled) {
        if (manual) {
            throw new ValidationError("Log rotation is disabled");
        }
        return null;
    }
    const targets = await listManagedStacks(runtime);
    const results: ApplyStackResult[] = [];
    for (const target of targets) {
        try {
            results.push(await applyStack(runtime, target, settings));
        } catch (error) {
            results.push(failedResult(target.stackName, target.stack.status === RUNNING, messageOf(error)));
        }
    }
    const failedResults = results.filter((result) => result.status === "failed");
    const startedAt = now.toISOString();
    const finishedAt = new Date().toISOString();
    const run = recordOpsRun(runtime, {
        kind: "log-rotation",
        stackName: null,
        status: failedResults.length > 0 ? "failed" : "success",
        detail: boundedDetail({
            manual,
            trigger: manual ? "manual" : "auto",
            maxSize: settings.maxSize,
            maxFiles: settings.maxFiles,
            stacks: results,
        }),
        startedAt,
        finishedAt,
    });
    if (failedResults.length > 0) {
        const failures = failedResults.map((result) => result.stackName + ": " + (result.error ?? "failed"));
        try {
            await recordOpsAlert(runtime, {
                kind: "log-rotation-failed",
                dedupeKey: "log-rotation-failed:" + now.getTime(),
                subject: "Container log rotation failed on this node",
                message: failures.join("; ") || "One or more stacks failed",
                payload: { maxSize: settings.maxSize, maxFiles: settings.maxFiles, stacks: failedResults },
                cooldownMinutes: 0,
            });
        } catch (error) {
            log.warn("ops", "Failed to record log-rotation-failed alert: " + messageOf(error));
        }
    }
    return run;
}
