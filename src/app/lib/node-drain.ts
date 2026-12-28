import { emitTopAck } from "./socket";
import { normalizeIngressConflicts, normalizePortConflicts, normalizePortInventoryWarnings } from "./ports";
import type { BaseRes, DrainNodeInput, DrainNodeRes, DrainStackResult } from "./types";

export type { DrainStackResult } from "./types";

/**
 * Draining moves several stacks sequentially, each potentially streaming volumes and waiting on a
 * remote restore; allow twelve hours. A timeout only reports the failure locally.
 */
export const DRAIN_NODE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

function failure<T extends BaseRes>(key: string): T {
    return { ok: false, msg: key, msgi18n: true } as T;
}

function normalizeStacks(raw: unknown): DrainStackResult[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const stacks: DrainStackResult[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") {
            continue;
        }
        const record = entry as Record<string, unknown>;
        if (typeof record.stackName !== "string" || record.stackName.length === 0) {
            continue;
        }
        if (record.status !== "planned" && record.status !== "moved" && record.status !== "failed") {
            continue;
        }
        const stack: DrainStackResult = { stackName: record.stackName, status: record.status };
        if (typeof record.reason === "string" && record.reason.length > 0) {
            stack.reason = record.reason;
        }
        if (record.mode === "v2" || record.mode === "legacy") {
            stack.mode = record.mode;
        }
        if (Array.isArray(record.conflicts)) {
            const conflicts = normalizePortConflicts(record.conflicts);
            if (conflicts.length > 0) {
                stack.conflicts = conflicts;
            }
        }
        if (Array.isArray(record.warnings)) {
            const warnings = normalizePortInventoryWarnings(record.warnings);
            if (warnings.length > 0) {
                stack.warnings = warnings;
            }
        }
        if (Array.isArray(record.ingressConflicts)) {
            const ingressConflicts = normalizeIngressConflicts(record.ingressConflicts);
            if (ingressConflicts.length > 0) {
                stack.ingressConflicts = ingressConflicts;
            }
        }
        stacks.push(stack);
    }
    return stacks;
}

/** Tolerate missing fields and plain `message` errors; never reject or return partial shapes. */
export function normalizeDrainResult(raw: unknown): DrainNodeRes {
    if (!raw || typeof raw !== "object") {
        return failure<DrainNodeRes>("nodes.drain.errors.failed");
    }
    const record = raw as DrainNodeRes & { message?: unknown };
    if (record.ok === true) {
        const stacks = normalizeStacks(record.stacks);
        return {
            ...record,
            ok: true,
            target: typeof record.target === "string" ? record.target : "",
            dryRun: record.dryRun === true,
            stacks,
            moved:
                typeof record.moved === "number" && Number.isFinite(record.moved)
                    ? record.moved
                    : stacks.filter((stack) => stack.status === "moved").length,
            failed:
                typeof record.failed === "number" && Number.isFinite(record.failed)
                    ? record.failed
                    : stacks.filter((stack) => stack.status === "failed").length,
            stopped: record.stopped === true,
        };
    }
    const hasMsg = typeof record.msg === "string" && record.msg.trim().length > 0;
    const hasMessage = typeof record.message === "string" && record.message.trim().length > 0;
    if (!hasMsg && !hasMessage) {
        return failure<DrainNodeRes>("nodes.drain.errors.failed");
    }
    const msg = hasMsg ? (record.msg as string) : (record.message as string);
    return {
        ...record,
        ok: false,
        msg,
        // `msg` from the backend already carries its own i18n flag; a plain `message` is display text.
        msgi18n: hasMsg ? record.msgi18n : false,
    };
}

/** The socket drops pending acks on disconnect; time out locally while the server drain may still run. */
export function withDrainTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs = DRAIN_NODE_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(failure<T>("nodes.drain.errors.timeout"));
        }, timeoutMs);

        request.then(
            (raw) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(normalizeDrainResult(raw) as T);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(failure<T>("nodes.drain.errors.generic"));
            },
        );
    });
}

/** Move every managed local stack to a peer, optionally as a dry-run preflight or a clone. */
export function drainNode(input: DrainNodeInput): Promise<DrainNodeRes> {
    const payload: Record<string, unknown> = {
        target: input.target,
        dryRun: input.dryRun === true,
        keepSource: input.keepSource === true,
    };
    const stacks = Array.isArray(input.stacks) ? input.stacks.filter((name) => typeof name === "string") : [];
    if (stacks.length > 0) {
        payload.stackNames = stacks;
    }
    if (input.portRemaps && typeof input.portRemaps === "object" && !Array.isArray(input.portRemaps)) {
        const portRemaps: NonNullable<DrainNodeInput["portRemaps"]> = {};
        for (const [stackName, entries] of Object.entries(input.portRemaps)) {
            if (stackName.length === 0 || !Array.isArray(entries) || entries.length === 0) {
                continue;
            }
            portRemaps[stackName] = entries;
        }
        if (Object.keys(portRemaps).length > 0) {
            payload.portRemaps = portRemaps;
        }
    }
    return withDrainTimeout(emitTopAck<DrainNodeRes>("drainNode", payload), DRAIN_NODE_TIMEOUT_MS);
}
