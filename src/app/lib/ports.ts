import { bindingsConflict, formatHostPort, normalizeHostIp, normalizePortProtocol, parsePortRangeText } from "../../../common/ports";
import type { PortConflict, PortInventoryEntry, PortInventoryWarning, PortRemapEntry } from "../../../common/ports";
import { emitTopAck } from "./socket";
import type { BaseRes } from "./types";

export type {
    PortConflict,
    PortConflictTarget,
    PortInventoryEntry,
    PortInventoryWarning,
    PortProtocol,
    PortRemapEntry,
} from "../../../common/ports";

/** Standard ceiling for port inventory and move preflight requests. */
export const PORTS_REQUEST_TIMEOUT_MS = 180 * 1000;

export type OpsPortsNodeStatus = "local" | "online" | "offline" | "unreachable" | "unsupported";

/** One node row returned by getOpsPorts (mirrors the backend contract). */
export interface OpsPortsNode {
    nodeId: string;
    name: string;
    status: OpsPortsNodeStatus;
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
}

export interface OpsPortsRes extends BaseRes {
    nodes?: OpsPortsNode[];
}

export interface PreviewMoveStackPortsInput {
    stackName: string;
    source: string;
    target: string;
}

export interface PreviewMoveStackPortsRes extends BaseRes {
    supported?: boolean;
    conflicts?: PortConflict[];
    sourceWarnings?: PortInventoryWarning[];
    targetWarnings?: PortInventoryWarning[];
}

const OPS_PORTS_NODE_STATUSES: readonly OpsPortsNodeStatus[] = ["local", "online", "offline", "unreachable", "unsupported"];

function failure<T extends BaseRes>(key: string): T {
    return { ok: false, msg: key, msgi18n: true } as T;
}

function recordOrNull(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    return raw as Record<string, unknown>;
}

function trimmedString(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function optionalPort(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
        return undefined;
    }
    return value;
}

type RangeText = NonNullable<ReturnType<typeof parsePortRangeText>>;

function parseRange(record: Record<string, unknown>): RangeText | null {
    const parsed = parsePortRangeText(record.hostPort);
    if (parsed) {
        return parsed;
    }
    const start = record.hostStart;
    const end = record.hostEnd;
    if (
        typeof start === "number" &&
        typeof end === "number" &&
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 1 &&
        end <= 65535 &&
        start <= end
    ) {
        return parsePortRangeText(formatHostPort(start, end));
    }
    return null;
}

function isOpsPortsNodeStatus(value: string): value is OpsPortsNodeStatus {
    return (OPS_PORTS_NODE_STATUSES as readonly string[]).includes(value);
}

/** Tolerate missing fields and plain `message` errors; never reject or return partial shapes. */
function normalizeFailure<T extends BaseRes>(record: Record<string, unknown>, fallbackKey: string): T {
    const hasMsg = typeof record.msg === "string" && record.msg.trim().length > 0;
    const hasMessage = typeof record.message === "string" && record.message.trim().length > 0;
    if (!hasMsg && !hasMessage) {
        return failure<T>(fallbackKey);
    }
    const msg = hasMsg ? (record.msg as string) : (record.message as string);
    return {
        ...record,
        ok: false,
        msg,
        // `msg` from the backend already carries its own i18n flag; a plain `message` is display text.
        msgi18n: hasMsg ? record.msgi18n === true : false,
    } as T;
}

/** Normalize one conflicting target stack entry; null when required fields are unusable. */
export function normalizePortConflictTarget(raw: unknown): PortConflict["conflicts"][number] | null {
    const record = recordOrNull(raw);
    if (!record) {
        return null;
    }
    const stackName = trimmedString(record.stackName);
    const service = trimmedString(record.service);
    const range = parsePortRangeText(record.hostPort);
    if (!stackName || !service || !range) {
        return null;
    }
    return {
        stackName,
        service,
        hostPort: range.text,
        hostIp: normalizeHostIp(record.hostIp),
        running: record.running === true,
    };
}

/** Normalize one conflicting source binding; null when the shape cannot describe a conflict. */
export function normalizePortConflict(raw: unknown): PortConflict | null {
    const record = recordOrNull(raw);
    if (!record) {
        return null;
    }
    const service = trimmedString(record.service);
    const protocol = normalizePortProtocol(record.protocol);
    const range = parsePortRangeText(record.hostPort);
    if (!service || !protocol || !range) {
        return null;
    }
    const conflicts: PortConflict["conflicts"] = [];
    if (Array.isArray(record.conflicts)) {
        for (const target of record.conflicts) {
            const normalized = normalizePortConflictTarget(target);
            if (normalized) {
                conflicts.push(normalized);
            }
        }
    }
    if (conflicts.length === 0) {
        return null;
    }
    const conflict: PortConflict = {
        service,
        protocol,
        hostPort: range.text,
        hostIp: normalizeHostIp(record.hostIp),
        conflicts,
    };
    const suggested = parsePortRangeText(record.suggestedPort);
    if (suggested) {
        conflict.suggestedPort = suggested.text;
    }
    return conflict;
}

/** Normalize an array of conflicts, skipping malformed rows. */
export function normalizePortConflicts(raw: unknown): PortConflict[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const conflicts: PortConflict[] = [];
    for (const entry of raw) {
        const conflict = normalizePortConflict(entry);
        if (conflict) {
            conflicts.push(conflict);
        }
    }
    return conflicts;
}

/** Normalize one port inventory entry; null when required fields are unusable. */
export function normalizePortInventoryEntry(raw: unknown): PortInventoryEntry | null {
    const record = recordOrNull(raw);
    if (!record) {
        return null;
    }
    const stackName = trimmedString(record.stackName);
    const service = trimmedString(record.service);
    const protocol = normalizePortProtocol(record.protocol);
    const range = parseRange(record);
    if (!stackName || !service || !protocol || !range) {
        return null;
    }
    const entry: PortInventoryEntry = {
        stackName,
        service,
        protocol,
        hostIp: normalizeHostIp(record.hostIp),
        hostStart: range.start,
        hostEnd: range.end,
        hostPort: range.text,
        running: record.running === true,
    };
    const containerStart = optionalPort(record.containerStart);
    const containerEnd = optionalPort(record.containerEnd);
    if (containerStart !== undefined) {
        entry.containerStart = containerStart;
    }
    if (containerEnd !== undefined) {
        entry.containerEnd = containerEnd;
    }
    return entry;
}

/** Normalize one inventory warning; null when it has no message. */
export function normalizePortInventoryWarning(raw: unknown): PortInventoryWarning | null {
    const record = recordOrNull(raw);
    if (!record) {
        return null;
    }
    const message = trimmedString(record.message);
    if (!message) {
        return null;
    }
    return { stackName: trimmedString(record.stackName), message };
}

/** Normalize an array of inventory warnings, skipping malformed rows. */
export function normalizePortInventoryWarnings(raw: unknown): PortInventoryWarning[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const warnings: PortInventoryWarning[] = [];
    for (const entry of raw) {
        const warning = normalizePortInventoryWarning(entry);
        if (warning) {
            warnings.push(warning);
        }
    }
    return warnings;
}

/** Normalize one Ops Ports node row; null when it has no usable node id. */
export function normalizeOpsPortsNode(raw: unknown): OpsPortsNode | null {
    const record = recordOrNull(raw);
    if (!record) {
        return null;
    }
    const nodeId = trimmedString(record.nodeId);
    if (!nodeId) {
        return null;
    }
    const statusText = trimmedString(record.status);
    const status: OpsPortsNodeStatus = isOpsPortsNodeStatus(statusText) ? statusText : "offline";
    const entries: PortInventoryEntry[] = [];
    if (Array.isArray(record.entries)) {
        for (const item of record.entries) {
            const entry = normalizePortInventoryEntry(item);
            if (entry) {
                entries.push(entry);
            }
        }
    }
    return {
        nodeId,
        name: trimmedString(record.name) || nodeId,
        status,
        entries,
        warnings: normalizePortInventoryWarnings(record.warnings),
    };
}

/** Normalize the node list of getOpsPorts, skipping malformed rows. */
export function normalizeOpsPortsNodes(raw: unknown): OpsPortsNode[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const nodes: OpsPortsNode[] = [];
    for (const entry of raw) {
        const node = normalizeOpsPortsNode(entry);
        if (node) {
            nodes.push(node);
        }
    }
    return nodes;
}

/** Tolerate missing fields in a getOpsPorts response; never throws. */
export function normalizeOpsPortsResult(raw: unknown): OpsPortsRes {
    const record = recordOrNull(raw);
    if (!record) {
        return failure<OpsPortsRes>("ops.errors.failed");
    }
    if (record.ok !== true) {
        return normalizeFailure<OpsPortsRes>(record, "ops.errors.failed");
    }
    return {
        ...(record as unknown as OpsPortsRes),
        ok: true,
        nodes: normalizeOpsPortsNodes(record.nodes),
    };
}

/** Tolerate missing fields in a previewMoveStackPorts response; never throws. */
export function normalizePreviewMoveStackPortsRes(raw: unknown): PreviewMoveStackPortsRes {
    const record = recordOrNull(raw);
    if (!record) {
        return failure<PreviewMoveStackPortsRes>("stacks.move.portConflicts.errors.failed");
    }
    if (record.ok !== true) {
        return normalizeFailure<PreviewMoveStackPortsRes>(record, "stacks.move.portConflicts.errors.failed");
    }
    const typed = record as unknown as PreviewMoveStackPortsRes;
    const supported = record.supported === true;
    return {
        ...typed,
        ok: true,
        supported,
        conflicts: supported ? normalizePortConflicts(record.conflicts) : [],
        sourceWarnings: normalizePortInventoryWarnings(record.sourceWarnings),
        targetWarnings: normalizePortInventoryWarnings(record.targetWarnings),
    };
}

/** The socket drops pending acks on disconnect; time out locally instead of spinning forever. */
export function withPortsTimeout<T extends BaseRes>(
    request: Promise<T>,
    timeoutMs = PORTS_REQUEST_TIMEOUT_MS,
    timeoutKey = "ops.errors.timeout",
    genericKey = "ops.errors.generic",
): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(failure<T>(timeoutKey));
        }, timeoutMs);

        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(res);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(failure<T>(genericKey));
            },
        );
    });
}

/** Read the cluster port inventory (admin only). */
export async function getOpsPorts(): Promise<OpsPortsRes> {
    const raw = await withPortsTimeout(
        emitTopAck<OpsPortsRes>("getOpsPorts"),
        PORTS_REQUEST_TIMEOUT_MS,
        "ops.errors.timeout",
        "ops.errors.generic",
    );
    return normalizeOpsPortsResult(raw);
}

/** Read-only preflight that reports host port conflicts for a stack move. */
export async function previewMoveStackPorts(input: PreviewMoveStackPortsInput): Promise<PreviewMoveStackPortsRes> {
    const payload: Record<string, unknown> = {
        stackName: input.stackName,
        source: input.source,
        target: input.target,
    };
    const raw = await withPortsTimeout(
        emitTopAck<PreviewMoveStackPortsRes>("previewMoveStackPorts", payload),
        PORTS_REQUEST_TIMEOUT_MS,
        "stacks.move.portConflicts.errors.timeout",
        "stacks.move.portConflicts.errors.generic",
    );
    return normalizePreviewMoveStackPortsRes(raw);
}

/** Stable key for one conflicting source binding (service + protocol + hostPort). */
export function portConflictKey(conflict: Pick<PortConflict, "service" | "protocol" | "hostPort">): string {
    return conflict.service + "\u0000" + conflict.protocol + "\u0000" + conflict.hostPort;
}

/** True when at least one conflicting target stack is running, so the conflict blocks the move. */
export function isConflictActive(conflict: PortConflict | null | undefined): boolean {
    if (!conflict || !Array.isArray(conflict.conflicts)) {
        return false;
    }
    return conflict.conflicts.some((target) => target !== null && typeof target === "object" && target.running === true);
}

/** True when any conflict in the list is active (blocks a move unless remapped). */
export function hasActivePortConflict(conflicts: readonly PortConflict[] | null | undefined): boolean {
    return Array.isArray(conflicts) && conflicts.some((conflict) => isConflictActive(conflict));
}

export type PortRemapValueError = "" | "invalid" | "length" | "unchanged";
export type PortRemapError = "" | "required" | PortRemapValueError | "duplicate";

export interface PortRemapDraftValidation {
    /** Error code for the current input; "" when valid or when an optional field is empty. */
    error: PortRemapError;
    /** True when the value is a valid, changed remap. */
    valid: boolean;
    /** Remap entry to send, or null when empty or invalid. */
    entry: PortRemapEntry | null;
}

export interface PortRemapBuildResult {
    /** Entries to send with moveStack; only changed, valid bindings are included. */
    portRemap: PortRemapEntry[];
    /** Errors keyed by portConflictKey(conflict). */
    errors: Record<string, PortRemapError>;
    /** True when every provided value is valid and every active conflict has a valid remap. */
    valid: boolean;
    /** Keys of active conflicts still missing a valid remap. */
    missing: string[];
}

/**
 * Validate a proposed new host port/range against the conflicting binding's original host port.
 * Returns "" when valid, otherwise a code the UI maps to a localized message.
 */
export function validatePortRemapValue(oldHostPort: string, rawValue: string): PortRemapValueError {
    const oldRange = parsePortRangeText(oldHostPort);
    if (!oldRange) {
        return "invalid";
    }
    const newRange = parsePortRangeText(rawValue);
    if (!newRange) {
        return "invalid";
    }
    const oldLength = oldRange.end - oldRange.start + 1;
    const newLength = newRange.end - newRange.start + 1;
    if (oldLength !== newLength) {
        return "length";
    }
    if (newRange.text === oldRange.text) {
        return "unchanged";
    }
    return "";
}

/** Validate one conflict's draft input; active conflicts require a changed, valid value. */
export function validatePortRemapDraft(conflict: PortConflict, rawValue: string | null | undefined): PortRemapDraftValidation {
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (value.length === 0) {
        if (isConflictActive(conflict)) {
            return { error: "required", valid: false, entry: null };
        }
        return { error: "", valid: false, entry: null };
    }
    const error = validatePortRemapValue(conflict.hostPort, value);
    if (error !== "") {
        return { error, valid: false, entry: null };
    }
    const range = parsePortRangeText(value);
    if (!range) {
        return { error: "invalid", valid: false, entry: null };
    }
    return {
        error: "",
        valid: true,
        entry: {
            service: conflict.service,
            protocol: conflict.protocol,
            hostPort: conflict.hostPort,
            newHostPort: range.text,
        },
    };
}

/**
 * Build and validate the portRemap array from the UI inputs keyed by portConflictKey.
 * Active conflicts with an empty or invalid value make the result invalid; declared
 * conflicts with stopped stacks stay optional and are omitted when left empty.
 */
export function buildPortRemap(
    conflicts: readonly PortConflict[],
    values: Readonly<Record<string, string | undefined>> = {},
): PortRemapBuildResult {
    const errors: Record<string, PortRemapError> = {};
    const portRemap: PortRemapEntry[] = [];
    const missing: string[] = [];
    const seen = new Map<string, string>();
    const list = Array.isArray(conflicts) ? conflicts : [];
    for (const conflict of list) {
        const key = portConflictKey(conflict);
        const draft = validatePortRemapDraft(conflict, values[key]);
        let entry = draft.entry;
        if (draft.error !== "" && draft.error !== "required") {
            errors[key] = draft.error;
        }
        if (entry) {
            const identity = entry.service + "\u0000" + (entry.protocol ?? "tcp") + "\u0000" + entry.newHostPort;
            if (seen.has(identity)) {
                errors[key] = "duplicate";
                entry = null;
            } else {
                seen.set(identity, key);
                portRemap.push(entry);
            }
        }
        if (isConflictActive(conflict) && !entry) {
            missing.push(key);
            if (!errors[key]) {
                errors[key] = "required";
            }
        }
    }
    return { portRemap, errors, valid: Object.keys(errors).length === 0, missing };
}

/** Host IP display label: wildcard/empty bind addresses are shown as "*". */
export function formatHostIpLabel(hostIp: string | null | undefined): string {
    if (hostIp === null || hostIp === undefined) {
        return "*";
    }
    const normalized = normalizeHostIp(hostIp);
    return normalized === null ? "*" : normalized;
}

/** Inventory entries that conflict with an entry of another stack on the same node. */
export function findConflictingEntries(entries: readonly PortInventoryEntry[]): Set<PortInventoryEntry> {
    const conflicted = new Set<PortInventoryEntry>();
    if (!Array.isArray(entries)) {
        return conflicted;
    }
    for (let i = 0; i < entries.length; i += 1) {
        const left = entries[i];
        if (!left) {
            continue;
        }
        for (let j = i + 1; j < entries.length; j += 1) {
            const right = entries[j];
            if (!right || left.stackName === right.stackName) {
                continue;
            }
            if (bindingsConflict(left, right)) {
                conflicted.add(left);
                conflicted.add(right);
            }
        }
    }
    return conflicted;
}

export interface PortInventoryServiceGroup {
    service: string;
    entries: PortInventoryEntry[];
}

export interface PortInventoryStackGroup {
    stackName: string;
    running: boolean;
    services: PortInventoryServiceGroup[];
}

/** Group entries by stack and service for the Ops Ports view, sorted by name. */
export function groupInventoryByStack(entries: readonly PortInventoryEntry[]): PortInventoryStackGroup[] {
    const stacks = new Map<string, { running: boolean; services: Map<string, PortInventoryEntry[]> }>();
    if (Array.isArray(entries)) {
        for (const entry of entries) {
            if (!entry) {
                continue;
            }
            let stack = stacks.get(entry.stackName);
            if (!stack) {
                stack = { running: false, services: new Map() };
                stacks.set(entry.stackName, stack);
            }
            stack.running = stack.running || entry.running === true;
            let service = stack.services.get(entry.service);
            if (!service) {
                service = [];
                stack.services.set(entry.service, service);
            }
            service.push(entry);
        }
    }
    return [...stacks.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([stackName, stack]) => ({
            stackName,
            running: stack.running,
            services: [...stack.services.entries()]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([service, list]) => ({ service, entries: list })),
        }));
}
