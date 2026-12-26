import { computed, reactive } from "vue";
import { connection, onEvent } from "../lib/socket";
import { toastError } from "./toasts";
import type { AgentInfo, AgentListRes, AgentStatusKind, AgentStatusPush } from "../lib/types";

export interface AgentOption {
    endpoint: string;
    name: string;
    url: string;
    status: AgentStatusKind;
    isLocal: boolean;
}

function emptyLocalAgent(): AgentInfo {
    return {
        url: "",
        username: "",
        endpoint: "",
        name: "",
    };
}

export const agents = reactive<{
    list: Record<string, AgentInfo>;
    status: Record<string, AgentStatusKind>;
    currentEndpoint: string;
}>({
    list: {},
    status: {},
    currentEndpoint: "",
});

const CURRENT_ENDPOINT_KEY = "agentEndpoint";

function displayName(info: AgentInfo | undefined, endpoint: string): string {
    const name = info?.name?.trim();
    return name ? name : endpoint;
}

/** Display label for an endpoint; the local endpoint is rendered by the component via i18n. */
export function agentLabel(endpoint: string): string {
    if (!endpoint) {
        return "";
    }
    return displayName(agents.list[endpoint], endpoint);
}

export const endpoints = computed<AgentOption[]>(() => {
    const localStatus = agents.status[""] ?? (connection.connected ? "online" : "offline");
    const result: AgentOption[] = [
        {
            endpoint: "",
            name: "",
            url: "",
            status: localStatus,
            isLocal: true,
        },
    ];
    const remotes = Object.entries(agents.list)
        .filter(([endpoint]) => endpoint !== "")
        .sort(([aEndpoint, aInfo], [bEndpoint, bInfo]) => displayName(aInfo, aEndpoint).localeCompare(displayName(bInfo, bEndpoint)));
    for (const [endpoint, info] of remotes) {
        result.push({
            endpoint,
            name: displayName(info, endpoint),
            url: info.url ?? "",
            status: agents.status[endpoint] ?? "offline",
            isLocal: false,
        });
    }
    return result;
});

export const currentAgent = computed<AgentOption>(() => {
    const found = endpoints.value.find((item) => item.endpoint === agents.currentEndpoint);
    return found ?? endpoints.value[0];
});

/** Select the agent used by the screens; persisted across reloads. */
export function setCurrentEndpoint(endpoint: string): void {
    const exists = endpoints.value.some((item) => item.endpoint === endpoint);
    const next = exists ? endpoint : "";
    agents.currentEndpoint = next;
    if (next) {
        localStorage.setItem(CURRENT_ENDPOINT_KEY, next);
    } else {
        localStorage.removeItem(CURRENT_ENDPOINT_KEY);
    }
}

export function resetAgents(): void {
    agents.list = {};
    agents.status = {};
    agents.currentEndpoint = "";
    localStorage.removeItem(CURRENT_ENDPOINT_KEY);
}

function applyAgentList(res: AgentListRes): void {
    if (!res.ok || !res.agentList) {
        return;
    }
    const list = { ...res.agentList };
    if (!list[""]) {
        list[""] = emptyLocalAgent();
    }
    agents.list = list;
    agents.status[""] = connection.connected ? "online" : "offline";
    for (const endpoint of Object.keys(list)) {
        if (!agents.status[endpoint]) {
            agents.status[endpoint] = "offline";
        }
    }
    // Drop a stored selection that no longer exists.
    if (agents.currentEndpoint && agents.currentEndpoint !== "" && !list[agents.currentEndpoint]) {
        setCurrentEndpoint("");
    }
}

let initialized = false;

/** Register agent list/status pushes and local connection status. Idempotent. */
export function initAgents(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    agents.currentEndpoint = localStorage.getItem(CURRENT_ENDPOINT_KEY) ?? "";
    agents.status[""] = connection.connected ? "online" : "offline";

    onEvent("agentList", (raw) => {
        if (raw && typeof raw === "object") {
            applyAgentList(raw as AgentListRes);
        }
    });
    onEvent("agentStatus", (raw) => {
        if (!raw || typeof raw !== "object") {
            return;
        }
        const push = raw as AgentStatusPush;
        if (typeof push.endpoint !== "string") {
            return;
        }
        agents.status[push.endpoint] = push.status;
        if (push.msg) {
            toastError(push.msg);
        }
    });
    onEvent("connect", () => {
        agents.status[""] = "online";
    });
    onEvent("disconnect", () => {
        agents.status[""] = "offline";
    });
    onEvent("connect_error", () => {
        agents.status[""] = "offline";
    });
    onEvent("reconnect_attempt", () => {
        agents.status[""] = "connecting";
    });
}
