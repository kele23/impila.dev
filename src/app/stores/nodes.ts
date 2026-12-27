import { computed, reactive } from "vue";
import { translateMessage } from "../lib/i18n";
import { connection, onEvent } from "../lib/socket";
import { toastError } from "./toasts";
import type { DiscoveredNodeInfo, DiscoveredNodesRes, LocalNodeInfo, PeerInfo, PeerListRes, PeerStatus } from "../lib/types";

export interface NodeOption {
    endpoint: string;
    name: string;
    url: string;
    status: PeerStatus;
    isLocal: boolean;
    /** Peer capabilities from the info handshake; empty for the local node. */
    capabilities: string[];
}

export const nodes = reactive<{
    local: LocalNodeInfo | null;
    list: Record<string, PeerInfo>;
    discovered: Record<string, DiscoveredNodeInfo>;
    currentEndpoint: string;
}>({
    local: null,
    list: {},
    discovered: {},
    currentEndpoint: "",
});

const CURRENT_ENDPOINT_KEY = "nodeEndpoint";

function displayName(info: { name?: string } | undefined, endpoint: string): string {
    const name = info?.name?.trim();
    return name ? name : endpoint;
}

/** Display label for a node endpoint; the local endpoint is rendered by the component via i18n. */
export function nodeLabel(endpoint: string): string {
    if (!endpoint) {
        return "";
    }
    return displayName(nodes.list[endpoint], endpoint);
}

export const endpoints = computed<NodeOption[]>(() => {
    const localStatus: PeerStatus = connection.connected ? "online" : "offline";
    const result: NodeOption[] = [
        {
            endpoint: "",
            name: nodes.local?.name ?? "",
            url: nodes.local?.url ?? "",
            status: localStatus,
            isLocal: true,
            capabilities: [],
        },
    ];
    const remotes = Object.entries(nodes.list).sort(([aEndpoint, aInfo], [bEndpoint, bInfo]) =>
        displayName(aInfo, aEndpoint).localeCompare(displayName(bInfo, bEndpoint)),
    );
    for (const [endpoint, info] of remotes) {
        if (!endpoint) {
            continue;
        }
        result.push({
            endpoint,
            name: displayName(info, endpoint),
            url: info.url ?? "",
            status: info.status ?? "offline",
            isLocal: false,
            capabilities: Array.isArray(info.capabilities) ? info.capabilities : [],
        });
    }
    return result;
});

export const currentNode = computed<NodeOption>(() => {
    const found = endpoints.value.find((item) => item.endpoint === nodes.currentEndpoint);
    return found ?? endpoints.value[0];
});

/** Select the node used by the screens; persisted across reloads. */
export function setCurrentEndpoint(endpoint: string): void {
    const exists = endpoints.value.some((item) => item.endpoint === endpoint);
    const next = exists ? endpoint : "";
    nodes.currentEndpoint = next;
    if (next) {
        localStorage.setItem(CURRENT_ENDPOINT_KEY, next);
    } else {
        localStorage.removeItem(CURRENT_ENDPOINT_KEY);
    }
}

export function resetNodes(): void {
    nodes.local = null;
    nodes.list = {};
    nodes.discovered = {};
    nodes.currentEndpoint = "";
    localStorage.removeItem(CURRENT_ENDPOINT_KEY);
}

/** Apply a `peerList` push or RPC reply to the store. */
export function applyPeerList(res: PeerListRes): void {
    if (!res.ok) {
        if (res.msg) {
            toastError(translateMessage(res.msg, res.msgi18n === true));
        }
        return;
    }
    if (res.local) {
        nodes.local = res.local;
    }
    if (Array.isArray(res.peers)) {
        const list: Record<string, PeerInfo> = {};
        for (const peer of res.peers) {
            if (peer && typeof peer.nodeId === "string" && peer.nodeId !== "") {
                list[peer.nodeId] = {
                    ...peer,
                    capabilities: Array.isArray(peer.capabilities)
                        ? peer.capabilities.filter((capability) => typeof capability === "string")
                        : [],
                };
            }
        }
        nodes.list = list;
    }
    // Drop a stored selection that no longer exists.
    if (nodes.currentEndpoint && !nodes.list[nodes.currentEndpoint]) {
        setCurrentEndpoint("");
    }
}

/** Apply a `discoveredNodes` push or RPC reply to the store. */
export function applyDiscoveredNodes(res: DiscoveredNodesRes): void {
    if (!res.ok) {
        if (res.msg) {
            toastError(translateMessage(res.msg, res.msgi18n === true));
        }
        return;
    }
    if (Array.isArray(res.discovered)) {
        const discovered: Record<string, DiscoveredNodeInfo> = {};
        for (const node of res.discovered) {
            if (node && typeof node.nodeId === "string" && node.nodeId !== "") {
                discovered[node.nodeId] = node;
            }
        }
        nodes.discovered = discovered;
    }
}

let initialized = false;

/** Register the peer list push; local status follows the socket connection. Idempotent. */
export function initNodes(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    nodes.currentEndpoint = localStorage.getItem(CURRENT_ENDPOINT_KEY) ?? "";

    onEvent("peerList", (raw) => {
        if (raw && typeof raw === "object") {
            applyPeerList(raw as PeerListRes);
        }
    });

    onEvent("discoveredNodes", (raw) => {
        if (raw && typeof raw === "object") {
            applyDiscoveredNodes(raw as DiscoveredNodesRes);
        }
    });
}
