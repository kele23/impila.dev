import { promises as fsAsync } from "node:fs";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { runCommand, type CommandResult } from "./commands";
import { recordOpsAlert } from "./ops-alerts";
import { getOpsConfig } from "./ops-config";
import { recordOpsRun } from "./ops-runs";
import type { OpsHygieneConfig, OpsRun } from "./ops-types";

const PRUNE_TIMEOUT_MS = 10 * 60_000;
const MAX_DETAIL_LENGTH = 4000;
const MAX_OUTPUT_TAIL = 300;

interface PruneCommand {
    name: string;
    args: string[];
}

interface PruneCommandResult {
    name: string;
    args: string[];
    ok: boolean;
    exitCode: number | null;
    timedOut: boolean;
    error?: string;
    outputTail?: string;
}

interface VolumePruneEntry {
    name: string;
    project: string | null;
    action: "kept" | "removed" | "skipped";
    error?: string;
}

interface VolumePruneResult {
    ok: boolean;
    error?: string;
    volumes: VolumePruneEntry[];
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

function outputTail(res: CommandResult): string | undefined {
    const combined = [res.stdout.trim(), res.stderr.trim()].filter((part) => part.length > 0).join(" | ");
    if (combined.length === 0) {
        return undefined;
    }
    return combined.length > MAX_OUTPUT_TAIL ? combined.slice(combined.length - MAX_OUTPUT_TAIL) : combined;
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

async function dataDirFreePercent(dataDir: string): Promise<number | null> {
    if (typeof dataDir !== "string" || dataDir.length === 0) {
        return null;
    }
    try {
        const stats = await fsAsync.statfs(dataDir);
        const total = Number(stats.blocks) * Number(stats.bsize);
        const free = Number(stats.bavail) * Number(stats.bsize);
        if (!(total > 0)) {
            return null;
        }
        return (free / total) * 100;
    } catch (error) {
        log.warn("ops", "Failed to read free space for " + dataDir + ": " + messageOf(error));
        return null;
    }
}

function configuredCommands(hygiene: OpsHygieneConfig): PruneCommand[] {
    const commands: PruneCommand[] = [];
    if (hygiene.pruneDanglingImages) {
        commands.push({ name: "image-prune", args: ["image", "prune", "-f"] });
    }
    if (hygiene.pruneBuildCache) {
        commands.push({ name: "builder-prune", args: ["builder", "prune", "-f"] });
    }
    return commands;
}

async function invokeDocker(args: string[]): Promise<CommandResult> {
    try {
        return await runCommand("docker", args, { timeoutMs: PRUNE_TIMEOUT_MS });
    } catch (error) {
        return {
            stdout: "",
            stderr: "",
            code: null,
            signal: null,
            error: error instanceof Error ? error : new Error(String(error)),
            timedOut: false,
        };
    }
}

function isCommandOk(res: CommandResult): boolean {
    return !res.error && res.code === 0 && res.timedOut !== true;
}

/**
 * Remove Compose-labelled volumes that do not belong to an existing local
 * stack. Volumes are matched conservatively by their
 * com.docker.compose.project label against the current stack names; any
 * inspection or removal failure leaves the volume untouched and marks the
 * step failed. If the stack list cannot be read, no volume is removed.
 */
async function pruneOrphanComposeVolumes(runtime: Runtime): Promise<VolumePruneResult> {
    let stackNames: Set<string>;
    try {
        const stackList = await runtime.stackService.getStackList();
        stackNames = new Set<string>();
        for (const name of stackList.keys()) {
            stackNames.add(name);
        }
    } catch (error) {
        return {
            ok: false,
            error: "Failed to list stacks before volume removal: " + messageOf(error),
            volumes: [],
        };
    }
    const lowerStackNames = new Set(Array.from(stackNames).map((name) => name.toLowerCase()));
    const listRes = await invokeDocker(["volume", "ls", "--filter", "label=com.docker.compose.project", "--format", "{{.Name}}"]);
    if (!isCommandOk(listRes)) {
        return {
            ok: false,
            error: "Failed to list compose-labelled volumes: " + commandErrorText(listRes),
            volumes: [],
        };
    }
    const names: string[] = [];
    const seen = new Set<string>();
    for (const line of listRes.stdout.split(/\r?\n/)) {
        const name = line.trim();
        if (name.length > 0 && !seen.has(name)) {
            seen.add(name);
            names.push(name);
        }
    }
    const volumes: VolumePruneEntry[] = [];
    let failed = false;
    for (const name of names) {
        const inspectRes = await invokeDocker(["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', name]);
        if (!isCommandOk(inspectRes)) {
            failed = true;
            volumes.push({
                name,
                project: null,
                action: "skipped",
                error: "volume inspect failed: " + commandErrorText(inspectRes),
            });
            continue;
        }
        const project = inspectRes.stdout.trim();
        if (project.length === 0 || project === "<no value>") {
            failed = true;
            volumes.push({
                name,
                project: null,
                action: "skipped",
                error: "missing com.docker.compose.project label",
            });
            continue;
        }
        if (stackNames.has(project) || lowerStackNames.has(project.toLowerCase())) {
            volumes.push({ name, project, action: "kept" });
            continue;
        }
        const rmRes = await invokeDocker(["volume", "rm", name]);
        if (!isCommandOk(rmRes)) {
            failed = true;
            volumes.push({
                name,
                project,
                action: "skipped",
                error: "volume rm failed: " + commandErrorText(rmRes),
            });
            continue;
        }
        volumes.push({ name, project, action: "removed" });
    }
    return { ok: !failed, volumes };
}

async function executePruneCommand(command: PruneCommand): Promise<PruneCommandResult> {
    const res = await invokeDocker(command.args);
    const ok = isCommandOk(res);
    const result: PruneCommandResult = {
        name: command.name,
        args: command.args,
        ok,
        exitCode: res.code,
        timedOut: res.timedOut === true,
    };
    if (!ok) {
        result.error = commandErrorText(res);
    }
    const tail = outputTail(res);
    if (tail) {
        result.outputTail = tail;
    }
    return result;
}

/**
 * Run Docker resource hygiene once. Automatic ticks only prune when hygiene is
 * enabled and the data directory free percentage is at or below the configured
 * threshold; manual runs execute the configured flags regardless, recording an
 * ops_run of kind "prune" and alerting "prune-failed" on failure.
 */
export async function runOpsHygiene(runtime: Runtime, now: Date, options: { manual?: boolean } = {}): Promise<OpsRun | null> {
    const manual = options.manual === true;
    let config;
    try {
        config = await getOpsConfig(runtime);
    } catch (error) {
        log.error("ops", "Failed to load ops configuration: " + messageOf(error));
        return null;
    }
    const hygiene = config.hygiene;
    let freePercent: number | null = null;
    if (!manual) {
        if (!hygiene.enabled) {
            return null;
        }
        freePercent = await dataDirFreePercent(runtime.config.dataDir);
        if (freePercent === null) {
            return null;
        }
        if (freePercent > hygiene.minFreePercent) {
            return null;
        }
    }
    const commands = configuredCommands(hygiene);
    if (commands.length === 0 && !hygiene.pruneOrphanVolumes) {
        return null;
    }
    const results: PruneCommandResult[] = [];
    for (const command of commands) {
        results.push(await executePruneCommand(command));
    }
    let volumeResult: VolumePruneResult | null = null;
    if (hygiene.pruneOrphanVolumes) {
        volumeResult = await pruneOrphanComposeVolumes(runtime);
    }
    const failed = results.some((result) => !result.ok) || (volumeResult !== null && !volumeResult.ok);
    const startedAt = now.toISOString();
    const finishedAt = new Date().toISOString();
    const run = recordOpsRun(runtime, {
        kind: "prune",
        stackName: null,
        status: failed ? "failed" : "success",
        detail: boundedDetail({
            manual,
            trigger: manual ? "manual" : "auto",
            freePercent: freePercent === null ? null : Math.round(freePercent * 100) / 100,
            minFreePercent: hygiene.minFreePercent,
            commands: results,
            ...(volumeResult ? { volumes: volumeResult } : {}),
        }),
        startedAt,
        finishedAt,
    });
    if (failed) {
        const failures = results.filter((result) => !result.ok).map((result) => result.name + ": " + (result.error ?? "failed"));
        if (volumeResult !== null && !volumeResult.ok) {
            failures.push("volume-prune: " + (volumeResult.error ?? "volume cleanup failed"));
        }
        try {
            await recordOpsAlert(runtime, {
                kind: "prune-failed",
                dedupeKey: "prune-failed:" + now.getTime(),
                subject: "Docker hygiene prune failed on this node",
                message: failures.join("; ") || "One or more prune commands failed",
                payload: { manual, commands: results, ...(volumeResult ? { volumes: volumeResult } : {}) },
                cooldownMinutes: 0,
            });
        } catch (error) {
            log.warn("ops", "Failed to record prune-failed alert: " + messageOf(error));
        }
    }
    return run;
}
