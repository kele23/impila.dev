import { randomBytes } from "node:crypto";
import { promises as fsAsync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { runCommand } from "./commands";
import type { CommandResult } from "./commands";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { listOpsRuns, recordOpsRun, updateOpsRun } from "./ops-runs";
import type { OpsRun, SelfUpdatePreBackup, SelfUpdateResult, SelfUpdateStatus } from "./ops-types";
import { persistPreUpdateBackup, readPreUpdateBackup, runPreUpdateSnapshots, type SelfUpdatePreBackupRunner } from "./self-update-backup";
import { ownContainerIdCandidates } from "./self-stack";

export const SELF_UPDATE_EVENT = "selfUpdate";
export const SELF_UPDATE_RESULT_FILE = "self-update-result.json";
export const SELF_UPDATE_PROCESSED_FILE = "self-update-result-processed.json";

const DOCKER_SOCKET_PATH = "/var/run/docker.sock";
const HELPER_SCRIPT_PATH = "/app/scripts/self-update-helper.mjs";
const HELPER_CONTAINER_PREFIX = "impila-self-update-";
const HELPER_LAUNCH_TIMEOUT_MS = 20_000;
const PULL_TIMEOUT_MS = 10 * 60_000;
const INSPECT_TIMEOUT_MS = 10_000;
const HELPER_DELAY_SECONDS = 2;
const VERSION_LABEL = "org.opencontainers.image.version";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+].*)?$/;
const MAX_DETAIL_LENGTH = 4000;

interface ContainerMount {
    Type?: string;
    Name?: string;
    Source?: string;
    Destination?: string;
}

interface ContainerInspect {
    Id?: string;
    Name?: string;
    Image?: string;
    Config?: {
        Image?: string;
        Labels?: unknown;
    };
    HostConfig?: {
        AutoRemove?: boolean;
    };
    Mounts?: ContainerMount[];
}

interface OwnContainer {
    id: string;
    name: string;
    image: string;
    imageId: string;
    socketSource: string;
    dataMountSpec: string | null;
}

export interface SelfUpdateDeps {
    runner?: typeof runCommand;
    hostname?: () => string;
    readMountInfo?: () => Promise<string | undefined>;
    now?: () => Date;
    preUpdateSnapshots?: SelfUpdatePreBackupRunner;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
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

async function readProcessedResultAt(dataDir: string): Promise<string | null> {
    try {
        const raw = await fsAsync.readFile(path.join(path.resolve(dataDir), SELF_UPDATE_PROCESSED_FILE), "utf-8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && typeof (parsed as { at?: unknown }).at === "string") {
            return (parsed as { at: string }).at;
        }
    } catch {
        // No processed marker yet.
    }
    return null;
}

async function writeProcessedResultAt(dataDir: string, at: string): Promise<void> {
    const target = path.join(path.resolve(dataDir), SELF_UPDATE_PROCESSED_FILE);
    const temp = target + "." + process.pid + ".tmp";
    try {
        await fsAsync.writeFile(temp, JSON.stringify({ at }, null, 2) + "\n", { mode: 0o600 });
        await fsAsync.rename(temp, target);
    } catch (error) {
        await fsAsync.rm(temp, { force: true }).catch(() => undefined);
        throw error;
    }
}

function commandErrorText(res: CommandResult, fallback: string): string {
    if (res.timedOut) {
        return fallback + " (timed out)";
    }
    const detail = (res.error?.message || res.stderr.trim() || res.stdout.trim()).slice(0, 500);
    return detail ? fallback + ": " + detail : fallback;
}

function versionFromLabels(labels: unknown): string | null {
    if (!labels || typeof labels !== "object") {
        return null;
    }
    const value = (labels as Record<string, unknown>)[VERSION_LABEL];
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim().replace(/^v/, "");
    return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

async function readMountInfoDefault(): Promise<string | undefined> {
    try {
        return await fsAsync.readFile("/proc/self/mountinfo", "utf-8");
    } catch {
        return undefined;
    }
}

/**
 * Self-update for the Impila container itself. Checks the registry for the
 * container's own image by pulling it, compares image IDs, and recreates the
 * container through a detached helper container that speaks the Docker Engine
 * API. The helper survives the stop of this container and rolls back to the
 * previous container when the new one fails to start.
 */
export class SelfUpdateService {
    private readonly runner: typeof runCommand;
    private readonly getHostname: () => string;
    private readonly getMountInfo: () => Promise<string | undefined>;
    private readonly getNow: () => Date;
    private readonly preUpdateSnapshots: SelfUpdatePreBackupRunner;

    private container?: OwnContainer;
    private unsupportedReason: string | null = null;
    private resolvePromise?: Promise<void>;

    private currentVersion: string | null = null;
    private latestImageId: string | null = null;
    private latestVersion: string | null = null;
    private updateAvailable = false;
    private checking = false;
    private applying = false;
    private lastCheckedAt: string | null = null;
    private lastError: string | null = null;
    private lastResult: SelfUpdateResult | null = null;
    private preUpdateSnapshot: SelfUpdatePreBackup | null = null;
    private processedResultAt: string | null = null;
    private resultQueue: Promise<void> = Promise.resolve();

    constructor(
        private runtime: Runtime,
        deps: SelfUpdateDeps = {},
    ) {
        this.runner = deps.runner ?? runCommand;
        this.getHostname = deps.hostname ?? hostname;
        this.getMountInfo = deps.readMountInfo ?? readMountInfoDefault;
        this.getNow = deps.now ?? (() => new Date());
        this.preUpdateSnapshots = deps.preUpdateSnapshots ?? runPreUpdateSnapshots;
    }

    /** Current status; resolves the own container on first use. */
    async getStatus(): Promise<SelfUpdateStatus> {
        await this.ensureResolved();
        await this.refreshResult();
        return this.snapshot();
    }

    /**
     * Pull the container image and compare its image ID with the running one.
     * When `autoApply` is set and an update is available, the update starts.
     */
    async check(options: { autoApply?: boolean } = {}): Promise<SelfUpdateStatus> {
        await this.ensureResolved();
        await this.refreshResult();
        const container = this.container;
        if (!container || this.checking || this.applying) {
            return this.snapshot();
        }
        this.checking = true;
        this.lastError = null;
        this.emit();
        try {
            const pull = await this.runner("docker", ["pull", container.image], { timeoutMs: PULL_TIMEOUT_MS });
            if (pull.error || pull.code !== 0) {
                throw new Error(commandErrorText(pull, "docker pull failed"));
            }
            const remote = await this.inspectImage(container.image);
            const current = await this.inspectImage(container.imageId).catch(() => null);
            this.currentVersion = current?.version ?? this.runtime.packageVersion ?? null;
            this.latestImageId = remote.id;
            this.latestVersion = remote.version;
            this.updateAvailable = remote.id !== container.imageId;
            this.lastCheckedAt = this.getNow().toISOString();
            this.checking = false;
            this.emit();
            if (this.updateAvailable && this.latestImageId) {
                await this.notifyUpdateAvailable(container, this.latestImageId);
            }
            if (options.autoApply && this.updateAvailable) {
                return await this.apply();
            }
            return this.snapshot();
        } catch (error) {
            this.lastError = messageOf(error);
            this.checking = false;
            log.warn("self-update", "Update check failed: " + this.lastError);
            this.emit();
            return this.snapshot();
        }
    }

    /** Start recreating the container with the image found by the last check. */
    async apply(): Promise<SelfUpdateStatus> {
        await this.ensureResolved();
        const container = this.container;
        if (!container || this.applying) {
            return this.snapshot();
        }
        if (!this.updateAvailable || !this.latestImageId) {
            this.lastError = "No update is available; run a check first";
            this.emit();
            return this.snapshot();
        }
        this.applying = true;
        this.lastError = null;
        this.emit();
        const attemptAt = this.getNow().toISOString();
        const preBackup = await this.preparePreUpdateBackup(attemptAt);
        this.preUpdateSnapshot = preBackup;
        await persistPreUpdateBackup(this.runtime, preBackup);
        if (preBackup.status === "failed") {
            this.applying = false;
            this.lastError = "Pre-update snapshot failed: " + (preBackup.error ?? "unknown error");
            log.error("self-update", "Aborting update: " + this.lastError);
            this.recordRun(
                "failed",
                {
                    stage: "pre-backup",
                    error: preBackup.error,
                    snapshots: preBackup.snapshots,
                    retentionDeleted: preBackup.retentionDeleted,
                    retentionError: preBackup.retentionError,
                },
                attemptAt,
                this.getNow().toISOString(),
            );
            await this.alert({
                kind: "self-update-pre-backup-failed",
                dedupeKey: "self-update-pre-backup-failed:" + attemptAt,
                cooldownMinutes: 0,
                subject: "Pre-update backup failed for Impila self-update",
                message: preBackup.error ?? "Pre-update snapshot failed",
                payload: {
                    stage: "pre-backup",
                    error: preBackup.error,
                    fromVersion: this.currentVersion,
                    toVersion: this.latestVersion,
                    currentImageId: container.imageId,
                    latestImageId: this.latestImageId,
                },
            });
            this.emit();
            return this.snapshot();
        }
        try {
            const args = this.buildHelperRunArgs(container, this.latestImageId);
            const res = await this.runner("docker", args, { timeoutMs: HELPER_LAUNCH_TIMEOUT_MS });
            if (res.error || res.code !== 0) {
                throw new Error(commandErrorText(res, "docker run failed"));
            }
            log.info("self-update", "Started helper container to update " + container.name + " using " + container.image);
            this.recordRun(
                "started",
                {
                    stage: "helper-launched",
                    fromImageId: container.imageId,
                    toImageId: this.latestImageId,
                    fromVersion: this.currentVersion,
                    toVersion: this.latestVersion,
                    preUpdateSnapshot: preBackup,
                },
                attemptAt,
                null,
            );
            return this.snapshot();
        } catch (error) {
            this.applying = false;
            this.lastError = messageOf(error);
            log.error("self-update", "Failed to start the update helper: " + this.lastError);
            this.recordRun(
                "failed",
                {
                    stage: "helper-launch",
                    error: this.lastError,
                    fromImageId: container.imageId,
                    toImageId: this.latestImageId,
                    fromVersion: this.currentVersion,
                    toVersion: this.latestVersion,
                    preUpdateSnapshot: preBackup,
                },
                attemptAt,
                this.getNow().toISOString(),
            );
            await this.alert({
                kind: "self-update-failed",
                dedupeKey: "self-update-failed:" + attemptAt,
                cooldownMinutes: 0,
                subject: "Impila self-update failed",
                message: this.lastError,
                payload: {
                    stage: "helper-launch",
                    error: this.lastError,
                    fromVersion: this.currentVersion,
                    toVersion: this.latestVersion,
                    currentImageId: container.imageId,
                    latestImageId: this.latestImageId,
                },
            });
            this.emit();
            return this.snapshot();
        }
    }

    private async preparePreUpdateBackup(at: string): Promise<SelfUpdatePreBackup> {
        let enabled = true;
        try {
            const config = await getOpsConfig(this.runtime);
            enabled = config.selfUpdate.preBackup;
        } catch (error) {
            log.warn("self-update", "Failed to load Ops config for pre-update backups; keeping backups enabled: " + messageOf(error));
        }
        if (!enabled) {
            return {
                status: "skipped",
                at,
                snapshots: [],
                skippedReason: "Pre-update backups are disabled",
                error: null,
                retentionDeleted: 0,
                retentionError: null,
            };
        }
        try {
            return await this.preUpdateSnapshots(this.runtime, { now: this.getNow });
        } catch (error) {
            return {
                status: "failed",
                at,
                snapshots: [],
                skippedReason: null,
                error: messageOf(error),
                retentionDeleted: 0,
                retentionError: null,
            };
        }
    }

    private async notifyUpdateAvailable(container: OwnContainer, latestImageId: string): Promise<void> {
        const message = this.latestVersion
            ? "Impila " + this.latestVersion + " is available" + (this.currentVersion ? " (running " + this.currentVersion + ")" : "")
            : "A newer Impila image is available";
        await this.alert({
            kind: "self-update-available",
            dedupeKey: "self-update-available:" + latestImageId,
            subject: "Impila update available",
            message,
            payload: {
                containerName: container.name,
                image: container.image,
                currentImageId: container.imageId,
                latestImageId,
                currentVersion: this.currentVersion,
                latestVersion: this.latestVersion,
            },
        });
    }

    private async alert(input: {
        kind: string;
        dedupeKey: string;
        subject: string;
        message: string;
        payload?: unknown;
        cooldownMinutes?: number;
    }): Promise<void> {
        try {
            await recordOpsAlert(this.runtime, input);
        } catch (error) {
            log.warn("self-update", "Failed to record alert " + input.kind + ": " + messageOf(error));
        }
    }

    private recordRun(status: string, detail: unknown, startedAt: string, finishedAt: string | null): OpsRun | null {
        try {
            return recordOpsRun(this.runtime, {
                kind: "self-update",
                stackName: null,
                status,
                detail: boundedDetail(detail),
                startedAt,
                finishedAt,
            });
        } catch (error) {
            log.warn("self-update", "Failed to record self-update run: " + messageOf(error));
            return null;
        }
    }

    private updateRun(id: number, status: string, detail: unknown, finishedAt: string): boolean {
        try {
            const updated = updateOpsRun(this.runtime, id, {
                status,
                detail: boundedDetail(detail),
                finishedAt,
            });
            return updated !== null;
        } catch (error) {
            log.warn("self-update", "Failed to update self-update run: " + messageOf(error));
            return false;
        }
    }

    private latestSelfUpdateRun(): OpsRun | null {
        try {
            return listOpsRuns(this.runtime, { kind: "self-update", limit: 1 })[0] ?? null;
        } catch {
            return null;
        }
    }

    private readRunDetail(id: number): Record<string, unknown> {
        try {
            const row = this.runtime.opsRuns.getById(id);
            if (row?.detail) {
                const parsed = JSON.parse(row.detail) as unknown;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    return parsed as Record<string, unknown>;
                }
            }
        } catch {
            // Missing repository or malformed detail: start a fresh detail object.
        }
        return {};
    }

    private buildHelperRunArgs(container: OwnContainer, targetImageId: string): string[] {
        const helperName = HELPER_CONTAINER_PREFIX + randomBytes(6).toString("hex");
        const args = [
            "run",
            "--rm",
            "--detach",
            "--name",
            helperName,
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--entrypoint",
            "node",
            "-v",
            container.socketSource + ":" + DOCKER_SOCKET_PATH,
        ];
        if (container.dataMountSpec) {
            args.push("-v", container.dataMountSpec + ":/helper-data");
        }
        args.push(
            container.imageId,
            HELPER_SCRIPT_PATH,
            "--container",
            container.id,
            "--image",
            container.image,
            "--image-id",
            targetImageId,
            "--delay-seconds",
            String(HELPER_DELAY_SECONDS),
        );
        if (container.dataMountSpec) {
            args.push("--data-dir", "/helper-data");
        }
        if (this.currentVersion) {
            args.push("--from-version", this.currentVersion);
        }
        if (this.latestVersion) {
            args.push("--to-version", this.latestVersion);
        }
        return args;
    }

    private async ensureResolved(): Promise<void> {
        if (this.container) {
            return;
        }
        if (!this.resolvePromise) {
            this.resolvePromise = this.resolve().finally(() => {
                this.resolvePromise = undefined;
            });
        }
        await this.resolvePromise;
    }

    private async resolve(): Promise<void> {
        await this.refreshResult();
        if (this.container) {
            return;
        }
        const ids = ownContainerIdCandidates(this.getHostname(), await this.getMountInfo());
        let info: ContainerInspect | undefined;
        for (const id of ids) {
            // The Docker CLI may be missing or the socket unavailable; treat every failure as unsupported.
            let res: CommandResult;
            try {
                res = await this.runner("docker", ["inspect", id], { timeoutMs: INSPECT_TIMEOUT_MS });
            } catch {
                continue;
            }
            if (res.error || res.code !== 0) {
                continue;
            }
            try {
                const parsed = JSON.parse(res.stdout) as unknown;
                const candidate = Array.isArray(parsed) ? (parsed[0] as ContainerInspect | undefined) : undefined;
                if (candidate && typeof candidate.Id === "string" && candidate.Id.length > 0) {
                    info = candidate;
                    break;
                }
            } catch {
                // Try the next candidate.
            }
        }
        if (!info) {
            this.unsupportedReason = "Impila is not running in a Docker container with an accessible Docker socket";
            this.container = undefined;
            return;
        }
        if (info.HostConfig?.AutoRemove === true) {
            this.unsupportedReason = "The Impila container uses auto-remove and cannot be recreated safely";
            this.container = undefined;
            return;
        }
        const image = typeof info.Config?.Image === "string" ? info.Config.Image.trim() : "";
        if (!image || image.startsWith("sha256:")) {
            this.unsupportedReason = "The Impila container does not use a tagged image";
            this.container = undefined;
            return;
        }
        if (image.includes("@sha256:")) {
            this.unsupportedReason = "The Impila container uses a digest-pinned image";
            this.container = undefined;
            return;
        }
        const containerImageId = typeof info.Image === "string" ? info.Image : "";
        if (!containerImageId) {
            this.unsupportedReason = "Unable to determine the running Impila image ID";
            this.container = undefined;
            return;
        }
        // Local builds (no registry digest) must never be replaced by a registry image.
        const currentImage = await this.inspectImage(containerImageId).catch(() => null);
        if (!currentImage || currentImage.repoDigests.length === 0) {
            this.unsupportedReason = "The Impila image is a local build without a registry digest";
            this.container = undefined;
            return;
        }
        this.currentVersion = currentImage.version ?? this.runtime.packageVersion ?? null;
        const mounts = Array.isArray(info.Mounts) ? info.Mounts : [];
        const socketMount = mounts.find((mount) => mount.Destination === DOCKER_SOCKET_PATH);
        if (!socketMount || !socketMount.Source) {
            this.unsupportedReason = "The Docker socket is not a bind mount inside the Impila container";
            this.container = undefined;
            return;
        }
        const dataDir = path.resolve(this.runtime.config.dataDir);
        const dataMount = mounts.find((mount) => {
            if (typeof mount.Destination !== "string") {
                return false;
            }
            return path.resolve(mount.Destination) === dataDir;
        });
        let dataMountSpec: string | null = null;
        if (dataMount) {
            if (dataMount.Type === "volume" && dataMount.Name) {
                dataMountSpec = dataMount.Name;
            } else if (dataMount.Source) {
                dataMountSpec = dataMount.Source;
            }
        }
        this.container = {
            id: info.Id as string,
            name: typeof info.Name === "string" ? info.Name.replace(/^\//, "") : (info.Id as string).slice(0, 12),
            image,
            imageId: containerImageId,
            socketSource: socketMount.Source,
            dataMountSpec,
        };
        this.unsupportedReason = null;
    }

    /**
     * Re-read the helper result file. The helper can record a failure after
     * rolling back to the previous container (which restarts this process), or
     * before stopping the old container (where this process keeps running), so
     * polling clients pick up the outcome without a restart.
     */
    private async refreshResult(): Promise<void> {
        try {
            const target = path.join(path.resolve(this.runtime.config.dataDir), SELF_UPDATE_RESULT_FILE);
            const raw = await fsAsync.readFile(target, "utf-8");
            const parsed = JSON.parse(raw) as Partial<SelfUpdateResult> | null;
            if (!parsed || (parsed.status !== "success" && parsed.status !== "failed") || typeof parsed.at !== "string") {
                return;
            }
            const next: SelfUpdateResult = {
                status: parsed.status,
                at: parsed.at,
                fromImageId: typeof parsed.fromImageId === "string" ? parsed.fromImageId : null,
                toImageId: typeof parsed.toImageId === "string" ? parsed.toImageId : null,
                fromVersion: typeof parsed.fromVersion === "string" ? parsed.fromVersion : null,
                toVersion: typeof parsed.toVersion === "string" ? parsed.toVersion : null,
                message: typeof parsed.message === "string" ? parsed.message : null,
            };
            const changed = JSON.stringify(next) !== JSON.stringify(this.lastResult);
            this.lastResult = next;
            if (changed && this.applying) {
                this.applying = false;
            }
            await this.queueResultProcessing(next);
        } catch {
            // No previous self-update result.
        }
        await this.refreshPreUpdateSnapshot();
    }

    private async refreshPreUpdateSnapshot(): Promise<void> {
        if (this.preUpdateSnapshot) {
            return;
        }
        const record = await readPreUpdateBackup(this.runtime);
        if (record) {
            this.preUpdateSnapshot = record;
        }
    }

    /** Serialise result processing so concurrent status polls cannot record the same outcome twice. */
    private queueResultProcessing(result: SelfUpdateResult): Promise<void> {
        const run = this.resultQueue.then(() => this.processResult(result));
        this.resultQueue = run.catch((error) => {
            log.warn("self-update", "Failed to process self-update result: " + messageOf(error));
        });
        return run;
    }

    private async processResult(result: SelfUpdateResult): Promise<void> {
        const dataDir = this.runtime.config.dataDir;
        if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
            return;
        }
        if (this.processedResultAt === result.at) {
            return;
        }
        const processedAt = await readProcessedResultAt(dataDir);
        if (processedAt === result.at) {
            this.processedResultAt = result.at;
            return;
        }
        const finalStatus = result.status === "success" ? "success" : "failed";
        const resultDetail = {
            stage: "helper-result",
            status: result.status,
            fromImageId: result.fromImageId,
            toImageId: result.toImageId,
            fromVersion: result.fromVersion,
            toVersion: result.toVersion,
            message: result.message,
        };
        const latest = this.latestSelfUpdateRun();
        const startedRunId = latest?.status === "started" ? latest.id : null;
        let updated = false;
        if (startedRunId !== null) {
            const detail = { ...this.readRunDetail(startedRunId), ...resultDetail };
            updated = this.updateRun(startedRunId, finalStatus, detail, result.at);
        } else if (latest && latest.status === finalStatus && latest.finishedAt === result.at) {
            // A previous process already recorded this outcome but failed to persist its marker.
            const previousDetail = this.readRunDetail(latest.id);
            if (previousDetail.stage === "helper-result") {
                this.processedResultAt = result.at;
                await this.writeProcessedMarker(dataDir, result.at);
                return;
            }
        }
        if (!updated) {
            this.recordRun(finalStatus, resultDetail, result.at, result.at);
        }
        if (result.status === "failed") {
            await this.alert({
                kind: "self-update-failed",
                dedupeKey: "self-update-failed:" + result.at,
                cooldownMinutes: 0,
                subject: "Impila self-update failed",
                message: result.message ?? "The Impila container update failed",
                payload: {
                    stage: "helper-result",
                    fromImageId: result.fromImageId,
                    toImageId: result.toImageId,
                    fromVersion: result.fromVersion,
                    toVersion: result.toVersion,
                    message: result.message,
                },
            });
        }
        this.processedResultAt = result.at;
        await this.writeProcessedMarker(dataDir, result.at);
    }

    private async writeProcessedMarker(dataDir: string, at: string): Promise<void> {
        try {
            await writeProcessedResultAt(dataDir, at);
        } catch (error) {
            log.warn("self-update", "Failed to persist processed result marker: " + messageOf(error));
        }
    }

    private async inspectImage(ref: string): Promise<{ id: string; version: string | null; repoDigests: string[] }> {
        const res = await this.runner("docker", ["image", "inspect", ref], { timeoutMs: INSPECT_TIMEOUT_MS });
        if (res.error || res.code !== 0) {
            throw new Error(commandErrorText(res, "Unable to inspect image " + ref));
        }
        const parsed = JSON.parse(res.stdout) as unknown;
        const image = Array.isArray(parsed)
            ? (parsed[0] as { Id?: string; Config?: { Labels?: unknown }; RepoDigests?: unknown } | undefined)
            : undefined;
        if (!image || typeof image.Id !== "string") {
            throw new Error("Unable to read the image ID for " + ref);
        }
        const repoDigests = Array.isArray(image.RepoDigests)
            ? image.RepoDigests.filter((value): value is string => typeof value === "string")
            : [];
        return { id: image.Id, version: versionFromLabels(image.Config?.Labels), repoDigests };
    }

    private snapshot(): SelfUpdateStatus {
        return {
            supported: this.container !== undefined,
            reason: this.container ? null : this.unsupportedReason,
            containerId: this.container?.id ?? null,
            containerName: this.container?.name ?? null,
            image: this.container?.image ?? null,
            currentImageId: this.container?.imageId ?? null,
            currentVersion: this.currentVersion ?? this.runtime.packageVersion ?? null,
            latestImageId: this.latestImageId,
            latestVersion: this.latestVersion,
            updateAvailable: this.updateAvailable,
            checking: this.checking,
            applying: this.applying,
            lastCheckedAt: this.lastCheckedAt,
            error: this.lastError,
            lastResult: this.lastResult,
            preUpdateSnapshot: this.preUpdateSnapshot,
        };
    }

    private emit(): void {
        const status = this.snapshot();
        for (const session of this.runtime.sessions?.values?.() ?? []) {
            if (!session.userID) {
                continue;
            }
            if (this.runtime.authz && !this.runtime.authz.isAdmin(session.userID)) {
                continue;
            }
            try {
                session.emitAgent(SELF_UPDATE_EVENT, { ok: true, status });
            } catch (error) {
                log.warn("self-update", "Failed to emit self-update event: " + messageOf(error));
            }
        }
    }
}
