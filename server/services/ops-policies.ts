import { RUNNING } from "../../common/util-common";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import type { OpsConfig, StackOpsPolicy } from "./ops-types";
import { createStackSnapshot, deleteStackSnapshot, restoreSnapshotInPlace } from "./snapshots";
import { withStackLocks } from "./stack-locks";
import type { TerminalSink } from "./terminals";

const COMMAND_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 30 * 60_000;
const MAX_DETAIL_LENGTH = 4000;
const UNHEALTHY_STATUSES = new Set(["unhealthy", "exited", "dead"]);

const OPS_ACTOR = { userId: 0, endpoint: "" };

/** Sink for automated stack operations; their output is not attached to a browser session. */
const OPS_SINK: TerminalSink = {
    id: "ops",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

interface ImageChange {
    ref: string;
    before: string;
    after: string;
}

interface PreviousImage {
    ref: string;
    id: string;
}

interface ImageDetection {
    previousImages: PreviousImage[];
    changes: ImageChange[];
}

type DetectionOutcome = { ok: true; detection: ImageDetection } | { ok: false; error: string; previousImages: PreviousImage[] };

interface ServiceEntry {
    status: string;
    name?: string;
}

/** Minimal view of the Stack object used by the ops policy engine. */
interface OpsStack {
    path: string;
    isManagedByDockge: boolean;
    managedKind?: string | null;
    status?: number;
    getOperation(endpoint: string): unknown;
    getComposeOptions(command: string, ...extraOptions: string[]): string[];
    deploy(sink: TerminalSink): Promise<unknown>;
    getServiceStatusList(): Promise<Map<string, unknown[]>>;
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

function recordUpdateRun(runtime: Runtime, stackName: string, status: string, detail: string): void {
    const nowIso = new Date().toISOString();
    try {
        recordOpsRun(runtime, { kind: "update", stackName, status, detail, startedAt: nowIso, finishedAt: nowIso });
    } catch (error) {
        log.error("ops", "Failed to record update run for stack " + stackName + ": " + messageOf(error));
    }
}

function recordHealRun(runtime: Runtime, stackName: string, status: string, detail: string): void {
    const nowIso = new Date().toISOString();
    try {
        recordOpsRun(runtime, { kind: "heal", stackName, status, detail, startedAt: nowIso, finishedAt: nowIso });
    } catch (error) {
        log.error("ops", "Failed to record heal run for stack " + stackName + ": " + messageOf(error));
    }
}

async function notifyAlert(
    runtime: Runtime,
    config: OpsConfig,
    options: {
        kind: string;
        dedupeKey: string;
        cooldownMinutes?: number;
        subject: string;
        message: string;
        payload: unknown;
    },
): Promise<void> {
    try {
        await recordOpsAlert(runtime, {
            kind: options.kind,
            dedupeKey: options.dedupeKey,
            subject: options.subject,
            message: options.message,
            payload: options.payload,
            cooldownMinutes: options.cooldownMinutes ?? config.alerts.cooldownMinutes,
        });
    } catch (error) {
        log.warn("ops", "Failed to record alert " + options.kind + ": " + messageOf(error));
    }
}

async function listImageRefs(stack: OpsStack): Promise<string[]> {
    let res: CommandResult;
    try {
        res = await runCommand("docker", stack.getComposeOptions("config", "--images"), {
            cwd: stack.path,
            timeoutMs: COMMAND_TIMEOUT_MS,
        });
    } catch (error) {
        throw new Error("Failed to list stack images: " + messageOf(error), { cause: error });
    }
    if (res.error || res.code !== 0) {
        throw new Error("Failed to list stack images: " + commandErrorText(res));
    }
    const seen = new Set<string>();
    const refs: string[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
        const ref = line.trim();
        if (ref.length > 0 && !seen.has(ref)) {
            seen.add(ref);
            refs.push(ref);
        }
    }
    return refs;
}

async function inspectImageId(ref: string): Promise<string> {
    try {
        const res = await runCommand("docker", ["image", "inspect", "--format", "{{.Id}}", ref], {
            timeoutMs: COMMAND_TIMEOUT_MS,
        });
        if (res.error || res.code !== 0) {
            return "";
        }
        return res.stdout.trim();
    } catch {
        return "";
    }
}

async function pullImages(stack: OpsStack): Promise<void> {
    let res: CommandResult;
    try {
        res = await runCommand("docker", stack.getComposeOptions("pull"), {
            cwd: stack.path,
            timeoutMs: PULL_TIMEOUT_MS,
        });
    } catch (error) {
        throw new Error("Failed to pull images: " + messageOf(error), { cause: error });
    }
    if (res.error || res.code !== 0) {
        throw new Error("Failed to pull images: " + commandErrorText(res));
    }
}

async function detectImageUpdates(stack: OpsStack): Promise<DetectionOutcome> {
    let refs: string[];
    try {
        refs = await listImageRefs(stack);
    } catch (error) {
        return { ok: false, error: messageOf(error), previousImages: [] };
    }
    const previousImages: PreviousImage[] = [];
    for (const ref of refs) {
        previousImages.push({ ref, id: await inspectImageId(ref) });
    }
    if (refs.length === 0) {
        return { ok: true, detection: { previousImages, changes: [] } };
    }
    try {
        await pullImages(stack);
    } catch (error) {
        return { ok: false, error: messageOf(error), previousImages };
    }
    const changes: ImageChange[] = [];
    for (const previousImage of previousImages) {
        const after = await inspectImageId(previousImage.ref);
        if (after.length > 0 && after !== previousImage.id) {
            changes.push({ ref: previousImage.ref, before: previousImage.id, after });
        }
    }
    return { ok: true, detection: { previousImages, changes } };
}

/** Point each local image ref back at its pre-pull image id. Returns per-ref errors. */
async function restorePreviousImages(previousImages: PreviousImage[]): Promise<string[]> {
    const errors: string[] = [];
    for (const image of previousImages) {
        if (image.id.length === 0) {
            continue;
        }
        try {
            const res = await runCommand("docker", ["tag", image.id, image.ref], {
                timeoutMs: COMMAND_TIMEOUT_MS,
            });
            if (res.error || res.code !== 0) {
                errors.push(image.ref + ": " + commandErrorText(res));
            }
        } catch (error) {
            errors.push(image.ref + ": " + messageOf(error));
        }
    }
    if (errors.length > 0) {
        log.warn("ops", "Failed to restore previous image tags: " + errors.join("; "));
    }
    return errors;
}

async function deletePreUpdateSnapshot(
    runtime: Runtime,
    stackName: string,
    snapshotId: string,
): Promise<{ deleted: boolean; error?: string }> {
    try {
        await deleteStackSnapshot(runtime, { stackName, snapshotId, target: "local", lock: false });
        return { deleted: true };
    } catch (error) {
        const message = messageOf(error);
        log.warn("ops", "Failed to delete pre-update snapshot " + snapshotId + " for stack " + stackName + ": " + message);
        return { deleted: false, error: message };
    }
}

async function collectServiceEntries(stack: OpsStack): Promise<ServiceEntry[]> {
    const statusList = await stack.getServiceStatusList();
    const entries: ServiceEntry[] = [];
    if (!statusList || typeof statusList !== "object") {
        return entries;
    }
    for (const list of statusList.values()) {
        if (!Array.isArray(list)) {
            continue;
        }
        for (const item of list) {
            if (!item || typeof item !== "object") {
                continue;
            }
            const obj = item as Record<string, unknown>;
            const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
            const name = typeof obj.name === "string" ? obj.name : undefined;
            entries.push({ status, name });
        }
    }
    return entries;
}

async function waitMs(ms: number): Promise<void> {
    if (!(ms > 0)) {
        return;
    }
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function verifyStack(stack: OpsStack, delaySeconds: number): Promise<void> {
    const delay = Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 0;
    await waitMs(delay * 1000);
    const entries = await collectServiceEntries(stack);
    if (entries.length === 0) {
        throw new Error("No service status reported after operation");
    }
    const unhealthy = entries.find((entry) => entry.status === "unhealthy");
    if (unhealthy) {
        throw new Error("Container is unhealthy" + (unhealthy.name ? ": " + unhealthy.name : ""));
    }
    if (!entries.some((entry) => entry.status === "running" || entry.status === "healthy")) {
        throw new Error("No running or healthy container after operation");
    }
}

async function notifyUpdateAvailable(runtime: Runtime, config: OpsConfig, stack: OpsStack, stackName: string, now: Date): Promise<void> {
    const outcome = await detectImageUpdates(stack);
    if (!outcome.ok) {
        const message = outcome.error;
        await restorePreviousImages(outcome.previousImages);
        recordUpdateRun(runtime, stackName, "failed", boundedDetail({ stage: "update-check", error: message }));
        await notifyAlert(runtime, config, {
            kind: "update-check-failed",
            dedupeKey: "update-check-failed:" + stackName,
            cooldownMinutes: config.alerts.cooldownMinutes,
            subject: "Update check failed for stack " + stackName,
            message,
            payload: { stackName, error: message },
        });
        return;
    }
    const changes = outcome.detection.changes;
    if (changes.length === 0) {
        return;
    }
    const nowIso = now.toISOString();
    try {
        recordOpsRun(runtime, {
            kind: "update",
            stackName,
            status: "available",
            detail: boundedDetail({ images: changes }),
            startedAt: nowIso,
            finishedAt: nowIso,
        });
    } catch (error) {
        log.error("ops", "Failed to record update run for stack " + stackName + ": " + messageOf(error));
    }
    await notifyAlert(runtime, config, {
        kind: "update-available",
        dedupeKey: "update-available:" + stackName,
        subject: "Image updates available for stack " + stackName,
        message: changes.map((change) => change.ref).join(", "),
        payload: { stackName, images: changes },
    });
    // Notify mode does not apply the update, so point the refs back at the
    // previous image ids; the next check must report the same update again.
    await restorePreviousImages(outcome.detection.previousImages);
}

async function alertUpdateFailure(
    runtime: Runtime,
    config: OpsConfig,
    stackName: string,
    now: Date,
    subject: string,
    message: string,
    payload: Record<string, unknown>,
): Promise<void> {
    await notifyAlert(runtime, config, {
        kind: "update-failed",
        dedupeKey: "update-failed:" + stackName + ":" + now.getTime(),
        cooldownMinutes: 0,
        subject,
        message,
        payload: { stackName, error: message, ...payload },
    });
}

async function applyUpdatePolicy(
    runtime: Runtime,
    config: OpsConfig,
    stack: OpsStack,
    stackName: string,
    policy: StackOpsPolicy,
    now: Date,
): Promise<boolean> {
    const outcome = await detectImageUpdates(stack);
    if (!outcome.ok) {
        const message = outcome.error;
        await restorePreviousImages(outcome.previousImages);
        recordUpdateRun(runtime, stackName, "failed", boundedDetail({ stage: "update-check", error: message }));
        await notifyAlert(runtime, config, {
            kind: "update-check-failed",
            dedupeKey: "update-check-failed:" + stackName,
            cooldownMinutes: config.alerts.cooldownMinutes,
            subject: "Update check failed for stack " + stackName,
            message,
            payload: { stackName, error: message },
        });
        return true;
    }
    const changes = outcome.detection.changes;
    const previousImages = outcome.detection.previousImages;
    if (changes.length === 0) {
        return false;
    }
    let snapshotId: string | null = null;
    if (policy.preBackup || policy.rollback) {
        try {
            await createStackSnapshot(runtime, OPS_SINK, OPS_ACTOR, {
                stackName,
                target: "local",
                lock: false,
                onFinalized: (summary) => {
                    snapshotId = summary.snapshotId;
                },
            });
        } catch (error) {
            const message = messageOf(error);
            const retagErrors = await restorePreviousImages(previousImages);
            let snapshotDeleted = false;
            let snapshotDeleteError: string | undefined;
            if (snapshotId) {
                const deletion = await deletePreUpdateSnapshot(runtime, stackName, snapshotId);
                snapshotDeleted = deletion.deleted;
                snapshotDeleteError = deletion.error;
            }
            recordUpdateRun(
                runtime,
                stackName,
                "failed",
                boundedDetail({
                    stage: "pre-backup",
                    images: changes,
                    snapshotId,
                    error: message,
                    ...(retagErrors.length > 0 ? { retagErrors } : {}),
                    ...(snapshotDeleteError ? { snapshotDeleteError } : {}),
                }),
            );
            await alertUpdateFailure(runtime, config, stackName, now, "Pre-update backup failed for stack " + stackName, message, {
                stage: "pre-backup",
                images: changes,
                snapshotId,
                snapshotDeleted,
                ...(retagErrors.length > 0 ? { retagErrors } : {}),
            });
            return true;
        }
    }
    let deployError: string | null = null;
    try {
        await stack.deploy(OPS_SINK);
    } catch (error) {
        deployError = messageOf(error);
    }
    let verifyError: string | null = null;
    if (deployError === null) {
        try {
            await verifyStack(stack, config.updates.verifyDelaySeconds);
        } catch (error) {
            verifyError = messageOf(error);
        }
    }
    if (deployError === null && verifyError === null) {
        let snapshotDeleted = false;
        let snapshotDeleteError: string | undefined;
        if (snapshotId) {
            const deletion = await deletePreUpdateSnapshot(runtime, stackName, snapshotId);
            snapshotDeleted = deletion.deleted;
            snapshotDeleteError = deletion.error;
        }
        recordUpdateRun(
            runtime,
            stackName,
            "updated",
            boundedDetail({
                images: changes,
                snapshotId,
                snapshotDeleted,
                ...(snapshotDeleteError ? { snapshotDeleteError } : {}),
            }),
        );
        return true;
    }
    const failure = deployError !== null ? "Deploy failed: " + deployError : "Verification failed: " + verifyError;
    if (policy.rollback && snapshotId) {
        try {
            const retagErrors = await restorePreviousImages(previousImages);
            if (retagErrors.length > 0) {
                throw new Error("Failed to restore previous image tags: " + retagErrors.join("; "));
            }
            await restoreSnapshotInPlace(runtime, OPS_SINK, OPS_ACTOR, {
                stackName,
                snapshotId,
                start: true,
                lock: false,
            });
            await verifyStack(stack, config.updates.verifyDelaySeconds);
            const deletion = await deletePreUpdateSnapshot(runtime, stackName, snapshotId);
            recordUpdateRun(
                runtime,
                stackName,
                "rolled-back",
                boundedDetail({
                    images: changes,
                    snapshotId,
                    failure,
                    snapshotDeleted: deletion.deleted,
                    ...(deletion.error ? { snapshotDeleteError: deletion.error } : {}),
                }),
            );
            await notifyAlert(runtime, config, {
                kind: "update-rolled-back",
                dedupeKey: "update-rolled-back:" + stackName + ":" + now.getTime(),
                cooldownMinutes: 0,
                subject: "Update rolled back for stack " + stackName,
                message: failure,
                payload: { stackName, snapshotId, images: changes, error: failure, snapshotDeleted: deletion.deleted },
            });
        } catch (rollbackError) {
            const rollbackMessage = messageOf(rollbackError);
            recordUpdateRun(
                runtime,
                stackName,
                "rollback-failed",
                boundedDetail({ images: changes, snapshotId, failure, rollbackError: rollbackMessage }),
            );
            await notifyAlert(runtime, config, {
                kind: "update-failed",
                dedupeKey: "update-failed:" + stackName + ":" + now.getTime(),
                cooldownMinutes: 0,
                subject: "Update rollback failed for stack " + stackName,
                message: failure + "; rollback failed: " + rollbackMessage,
                payload: {
                    stackName,
                    snapshotId,
                    images: changes,
                    error: failure,
                    rollbackError: rollbackMessage,
                    status: "rollback-failed",
                },
            });
        }
        return true;
    }
    const retagErrors = await restorePreviousImages(previousImages);
    recordUpdateRun(
        runtime,
        stackName,
        "failed",
        boundedDetail({
            images: changes,
            snapshotId,
            failure,
            ...(retagErrors.length > 0 ? { retagErrors } : {}),
        }),
    );
    await alertUpdateFailure(runtime, config, stackName, now, "Update failed for stack " + stackName, failure, {
        images: changes,
        snapshotId,
        ...(retagErrors.length > 0 ? { retagErrors } : {}),
    });
    return true;
}

async function healCooldownActive(runtime: Runtime, stackName: string, cooldownMinutes: number, now: Date): Promise<boolean> {
    if (typeof cooldownMinutes !== "number" || !Number.isFinite(cooldownMinutes) || cooldownMinutes <= 0) {
        return false;
    }
    const repo = (
        runtime as unknown as {
            opsRuns?: { latestForStack?: (stackName: string, kind?: string) => unknown };
        }
    ).opsRuns;
    if (!repo || typeof repo.latestForStack !== "function") {
        return false;
    }
    let latest: unknown;
    try {
        latest = repo.latestForStack(stackName, "heal");
    } catch {
        return false;
    }
    if (!latest || typeof latest !== "object") {
        return false;
    }
    const row = latest as Record<string, unknown>;
    const raw = row.finished_at ?? row.finishedAt ?? row.started_at ?? row.startedAt;
    if (typeof raw !== "string") {
        return false;
    }
    const timestamp = Date.parse(raw);
    if (!Number.isFinite(timestamp)) {
        return false;
    }
    return now.getTime() - timestamp < cooldownMinutes * 60_000;
}

async function runHealPolicy(runtime: Runtime, config: OpsConfig, stack: OpsStack, stackName: string, now: Date): Promise<void> {
    let entries: ServiceEntry[];
    try {
        entries = await collectServiceEntries(stack);
    } catch (error) {
        log.warn("ops", "Failed to read service status for stack " + stackName + ": " + messageOf(error));
        return;
    }
    const unhealthy = entries.filter((entry) => UNHEALTHY_STATUSES.has(entry.status));
    if (unhealthy.length === 0) {
        return;
    }
    if (await healCooldownActive(runtime, stackName, config.updates.healCooldownMinutes, now)) {
        log.debug("ops", "Skipping heal for stack " + stackName + ": cooldown active");
        return;
    }
    let deployError: string | null = null;
    try {
        await stack.deploy(OPS_SINK);
    } catch (error) {
        deployError = messageOf(error);
    }
    let verifyError: string | null = null;
    if (deployError === null) {
        try {
            await verifyStack(stack, config.updates.verifyDelaySeconds);
        } catch (error) {
            verifyError = messageOf(error);
        }
    }
    if (deployError === null && verifyError === null) {
        recordHealRun(runtime, stackName, "healed", boundedDetail({ containers: unhealthy }));
        return;
    }
    const failure = deployError !== null ? "Deploy failed: " + deployError : "Verification failed: " + verifyError;
    recordHealRun(runtime, stackName, "failed", boundedDetail({ containers: unhealthy, error: failure }));
    await notifyAlert(runtime, config, {
        kind: "heal-failed",
        dedupeKey: "heal-failed:" + stackName + ":" + now.getTime(),
        cooldownMinutes: 0,
        subject: "Heal failed for stack " + stackName,
        message: failure,
        payload: { stackName, containers: unhealthy, error: failure },
    });
}

async function processStackPolicy(
    runtime: Runtime,
    config: OpsConfig,
    stackName: string,
    policy: StackOpsPolicy,
    now: Date,
): Promise<void> {
    let stack: OpsStack;
    try {
        stack = (await runtime.stackService.getStack(stackName)) as unknown as OpsStack;
    } catch (error) {
        log.debug("ops", "Skipping policy for missing stack " + stackName + ": " + messageOf(error));
        return;
    }
    if (!stack.isManagedByDockge) {
        log.debug("ops", "Skipping policy for unmanaged stack " + stackName);
        return;
    }
    if (stack.managedKind) {
        log.debug("ops", "Skipping policy for managed stack " + stackName);
        return;
    }
    if (stack.getOperation("")) {
        log.debug("ops", "Skipping policy for stack " + stackName + ": compose operation in progress");
        return;
    }
    const running = stack.status === RUNNING;
    if (policy.mode === "update" && !running) {
        log.debug("ops", "Skipping update policy for stopped stack " + stackName);
        return;
    }
    try {
        await withStackLocks([stackName], async () => {
            if (stack.getOperation("")) {
                log.debug("ops", "Skipping policy for stack " + stackName + ": compose operation started");
                return;
            }
            let updateAttempted = false;
            if (policy.mode === "notify") {
                await notifyUpdateAvailable(runtime, config, stack, stackName, now);
            } else if (policy.mode === "update") {
                updateAttempted = await applyUpdatePolicy(runtime, config, stack, stackName, policy, now);
            }
            if (!updateAttempted && policy.heal && running) {
                await runHealPolicy(runtime, config, stack, stackName, now);
            }
        });
    } catch (error) {
        const message = messageOf(error);
        if (message.includes("Another stack operation is already in progress")) {
            log.debug("ops", "Skipping policy for stack " + stackName + ": stack lock held");
            return;
        }
        log.warn("ops", "Ops policy for stack " + stackName + " failed: " + message);
    }
}

/**
 * Run per-stack update and heal policies once. Never throws: each stack is
 * isolated, lock conflicts are skipped, and errors are logged.
 */
export async function runOpsPolicyTick(runtime: Runtime, now: Date, options: { manual?: boolean } = {}): Promise<void> {
    void options;
    let config: OpsConfig;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.error("ops", "Failed to load ops configuration: " + messageOf(error));
        return;
    }
    const policies = config.policies ?? {};
    for (const stackName of Object.keys(policies).sort()) {
        const policy = policies[stackName];
        if (!policy || policy.mode === "off") {
            continue;
        }
        try {
            await processStackPolicy(runtime, config, stackName, policy, now);
        } catch (error) {
            log.warn("ops", "Ops policy tick failed for stack " + stackName + ": " + messageOf(error));
        }
    }
}
