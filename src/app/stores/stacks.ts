import { computed, reactive } from "vue";
import { agentAck, onAgentEvent } from "../lib/socket";
import { stackKey } from "../lib/format";
import { translate } from "../lib/i18n";
import { SNAPSHOT_JOB_EVENT, listSnapshotStatus } from "../lib/stack-backup";
import { endpoints } from "./nodes";
import { notify, notifyAck } from "./toasts";
import type { SnapshotJobPayload, SnapshotStackStatus } from "../lib/stack-backup";
import type { BaseRes, DockerStatsRes, GetStackRes, ServiceStatusListRes, StackInfo, StackListPush, StackOperationRes } from "../lib/types";

/** Flat reactive map keyed by stackKey(name, endpoint) (`name_` local, `name_endpoint` remote). */
export const stacks = reactive<Record<string, StackInfo>>({});

/** Stack names per endpoint, used to remove entries that disappeared from a push. */
export const stackNamesByEndpoint = reactive<Record<string, string[]>>({});

/** Per-endpoint list loading flag (requestStackList in flight). */
export const stackListLoading = reactive<Record<string, boolean>>({});

/** Last time a stackList push arrived for an endpoint. */
export const stackListUpdatedAt = reactive<Record<string, number>>({});

/** Last snapshot run/status per stack, keyed by endpoint then stack name. */
export const backupStatusByEndpoint = reactive<Record<string, Record<string, SnapshotStackStatus>>>({});

/** Per-endpoint backup status loading flag. */
export const backupStatusLoading = reactive<Record<string, boolean>>({});

const backupStatusRequests: Record<string, number> = {};

/** Status for one stack on an endpoint, or null when not loaded yet. */
export function backupStatusFor(name: string, endpoint = ""): SnapshotStackStatus | null {
    return backupStatusByEndpoint[endpoint]?.[name] ?? null;
}

/** Load the last backup status of every stack on a node. */
export async function refreshBackupStatuses(endpoint: string, options: { silent?: boolean } = {}): Promise<void> {
    const request = (backupStatusRequests[endpoint] ?? 0) + 1;
    backupStatusRequests[endpoint] = request;
    if (!options.silent) {
        backupStatusLoading[endpoint] = true;
    }
    const res = await listSnapshotStatus(endpoint);
    if (backupStatusRequests[endpoint] !== request) {
        return;
    }
    backupStatusLoading[endpoint] = false;
    if (!res.ok) {
        return;
    }
    backupStatusByEndpoint[endpoint] = res.statuses ?? {};
}

function refreshStatusesAfterJob(payload: SnapshotJobPayload): void {
    const endpoint = typeof payload.endpoint === "string" ? payload.endpoint : "";
    void refreshBackupStatuses(endpoint, { silent: true });
}

export function getStackEntry(name: string, endpoint = ""): StackInfo | undefined {
    return stacks[stackKey(name, endpoint)];
}

export function stacksForEndpoint(endpoint: string): StackInfo[] {
    return Object.values(stacks)
        .filter((stack) => stack.endpoint === endpoint)
        .sort((a, b) => a.name.localeCompare(b.name));
}

export const orderedStacks = computed<StackInfo[]>(() => {
    return Object.values(stacks).sort((a, b) => {
        const byEndpoint = a.endpoint.localeCompare(b.endpoint);
        if (byEndpoint !== 0) {
            return byEndpoint;
        }
        return a.name.localeCompare(b.name);
    });
});

function applyStackList(endpoint: string, list: Record<string, StackInfo>): void {
    const names = Object.keys(list);
    const nameSet = new Set(names);
    const previous = stackNamesByEndpoint[endpoint] ?? [];
    for (const name of previous) {
        if (!nameSet.has(name)) {
            delete stacks[stackKey(name, endpoint)];
        }
    }
    for (const name of names) {
        const incoming = list[name];
        const key = stackKey(name, endpoint);
        const existing = stacks[key];
        // Merge so a 10s stackList push does not wipe detail fields loaded via getStack.
        stacks[key] = {
            ...existing,
            ...incoming,
            name: incoming.name || name,
            endpoint,
        };
    }
    stackNamesByEndpoint[endpoint] = names;
    stackListUpdatedAt[endpoint] = Date.now();
}

export function resetStacks(): void {
    for (const key of Object.keys(stacks)) {
        delete stacks[key];
    }
    for (const endpoint of Object.keys(stackNamesByEndpoint)) {
        delete stackNamesByEndpoint[endpoint];
    }
    for (const endpoint of Object.keys(stackListLoading)) {
        delete stackListLoading[endpoint];
    }
    for (const endpoint of Object.keys(stackListUpdatedAt)) {
        delete stackListUpdatedAt[endpoint];
    }
    for (const endpoint of Object.keys(backupStatusByEndpoint)) {
        delete backupStatusByEndpoint[endpoint];
    }
    for (const endpoint of Object.keys(backupStatusLoading)) {
        delete backupStatusLoading[endpoint];
    }
    for (const endpoint of Object.keys(backupStatusRequests)) {
        delete backupStatusRequests[endpoint];
    }
}

let initialized = false;

/** Register the node-wrapped stackList push. Idempotent. */
export function initStacks(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    onAgentEvent("stackList", (raw) => {
        if (!raw || typeof raw !== "object") {
            return;
        }
        const push = raw as StackListPush;
        if (push.ok && push.stackList) {
            applyStackList(push.endpoint ?? "", push.stackList);
        }
    });
    onAgentEvent(SNAPSHOT_JOB_EVENT, (raw) => {
        if (!raw || typeof raw !== "object") {
            return;
        }
        const payload = raw as SnapshotJobPayload;
        if (payload.ok === false || !payload.job) {
            return;
        }
        if (payload.job.status === "running") {
            return;
        }
        refreshStatusesAfterJob(payload);
    });
}

async function mutate<T extends BaseRes>(endpoint: string, event: string, ...args: unknown[]): Promise<T> {
    const res = await agentAck<T>(endpoint, event, ...args);
    return notifyAck(res);
}

/**
 * Refresh the stack list of one endpoint (default: local) and toast the result.
 * Do not use ALL_ENDPOINTS here: the backend only forwards it to paired nodes,
 * so the local host would never refresh (discovery §3.3).
 */
export async function requestStackList(endpoint = "", options: { silent?: boolean } = {}): Promise<BaseRes> {
    stackListLoading[endpoint] = true;
    try {
        const res = await agentAck<BaseRes>(endpoint, "requestStackList");
        if (!options.silent) {
            notifyAck(res);
        }
        return res;
    } finally {
        stackListLoading[endpoint] = false;
    }
}

/** Refresh the local host and every paired node (replacement for ALL_ENDPOINTS). */
export async function requestStackListAll(): Promise<void> {
    const targets = endpoints.value.map((item) => item.endpoint);
    const results = await Promise.all(targets.map((endpoint) => requestStackList(endpoint, { silent: true })));
    const failed = results.find((res) => !res.ok);
    if (failed) {
        notifyAck(failed);
    } else {
        notify("success", translate("Updated"));
    }
}

export async function getStack(name: string, endpoint = ""): Promise<GetStackRes> {
    const res = await agentAck<GetStackRes>(endpoint, "getStack", name);
    if (res.ok && res.stack) {
        const key = stackKey(name, endpoint);
        stacks[key] = {
            ...stacks[key],
            ...res.stack,
            name: res.stack.name || name,
            endpoint: res.stack.endpoint || endpoint,
        };
        const names = stackNamesByEndpoint[endpoint] ?? [];
        if (!names.includes(name)) {
            stackNamesByEndpoint[endpoint] = [...names, name];
        }
    }
    return res;
}

export async function getStackOperation(stackName: string, endpoint = ""): Promise<StackOperationRes> {
    const res = await agentAck<StackOperationRes>(endpoint, "getStackOperation", stackName);
    if (res.ok) {
        const current = stacks[stackKey(stackName, endpoint)];
        if (current) {
            current.operation = res.operation ?? null;
        }
    }
    return res;
}

export function deployStack(
    name: string,
    composeYAML: string,
    composeENV: string,
    isAdd: boolean,
    build = false,
    endpoint = "",
    tags?: string[],
): Promise<BaseRes> {
    return mutate(endpoint, "deployStack", name, composeYAML, composeENV, isAdd, build, tags);
}

export function saveStack(
    name: string,
    composeYAML: string,
    composeENV: string,
    isAdd: boolean,
    endpoint = "",
    tags?: string[],
): Promise<BaseRes> {
    return mutate(endpoint, "saveStack", name, composeYAML, composeENV, isAdd, tags);
}

export function startStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "startStack", stackName);
}

export function stopStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "stopStack", stackName);
}

export function restartStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "restartStack", stackName);
}

export function updateStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "updateStack", stackName);
}

export function downStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "downStack", stackName);
}

export function deleteStack(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "deleteStack", stackName);
}

export function stopStackOperation(stackName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "stopStackOperation", stackName);
}

/** Read-only polls: no toasts; callers own their loading UI. */
export function serviceStatusList(stackName: string, endpoint = ""): Promise<ServiceStatusListRes> {
    return agentAck<ServiceStatusListRes>(endpoint, "serviceStatusList", stackName);
}

export function dockerStats(endpoint = ""): Promise<DockerStatsRes> {
    return agentAck<DockerStatsRes>(endpoint, "dockerStats");
}

export function startService(stackName: string, serviceName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "startService", stackName, serviceName);
}

export function stopService(stackName: string, serviceName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "stopService", stackName, serviceName);
}

export function restartService(stackName: string, serviceName: string, endpoint = ""): Promise<BaseRes> {
    return mutate(endpoint, "restartService", stackName, serviceName);
}
