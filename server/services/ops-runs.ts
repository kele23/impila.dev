import type { OpsRunRow } from "../db/repositories";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import type { OpsRun } from "./ops-types";

export const OPS_LIST_DEFAULT_LIMIT = 50;
export const OPS_LIST_MAX_LIMIT = 200;

export function parseOpsLimit(value: unknown): number {
    if (value === undefined || value === null) {
        return OPS_LIST_DEFAULT_LIMIT;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ValidationError("limit must be a number");
    }
    if (!Number.isInteger(value) || value < 1) {
        throw new ValidationError("limit must be a positive integer");
    }
    return Math.min(value, OPS_LIST_MAX_LIMIT);
}

export function parseOpsKind(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new ValidationError("kind must be a string");
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
        throw new ValidationError("kind must be a non-empty string");
    }
    return trimmed;
}

export function toOpsRun(row: OpsRunRow): OpsRun {
    return {
        id: row.id,
        kind: row.kind,
        stackName: row.stack_name,
        status: row.status,
        detail: row.detail,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        durationMs: row.duration_ms,
    };
}

/** Synchronously record an ops activity run (prune, update, heal, ...). */
export function recordOpsRun(
    runtime: Runtime,
    input: {
        kind: string;
        stackName?: string | null;
        status: string;
        detail?: string | null;
        startedAt?: string;
        finishedAt?: string | null;
    },
): OpsRun {
    const row = runtime.opsRuns.insert({
        kind: input.kind,
        stackName: input.stackName ?? null,
        status: input.status,
        detail: input.detail ?? null,
        startedAt: input.startedAt ?? new Date().toISOString(),
        finishedAt: input.finishedAt ?? null,
    });
    return toOpsRun(row);
}

export function listOpsRuns(runtime: Runtime, options: { limit?: unknown; kind?: unknown } = {}): OpsRun[] {
    const limit = parseOpsLimit(options.limit);
    const kind = parseOpsKind(options.kind);
    return runtime.opsRuns.list({ limit, kind }).map(toOpsRun);
}

/** Update a previously recorded ops run, for example closing a started run with its outcome. */
export function updateOpsRun(
    runtime: Runtime,
    id: number,
    input: {
        status?: string;
        detail?: string | null;
        finishedAt?: string | null;
    },
): OpsRun | null {
    const row = runtime.opsRuns.update(id, input);
    return row ? toOpsRun(row) : null;
}
