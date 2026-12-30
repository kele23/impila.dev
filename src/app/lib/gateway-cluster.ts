import { getGatewayOverview } from "./gateway";
import { translateMessage } from "./i18n";
import { endpoints } from "../stores/nodes";
import type { GatewayClusterNode } from "./gateway-publications";

export * from "./gateway-publications";

/** Load and merge the gateway overview of every node the user can see. */
export async function loadGatewayCluster(): Promise<GatewayClusterNode[]> {
    const options = endpoints.value;
    const nodes = await Promise.all(
        options.map(async (option): Promise<GatewayClusterNode> => {
            const name = option.name || (option.isLocal ? "local" : option.endpoint);
            if (!option.isLocal && option.status !== "online") {
                return { endpoint: option.endpoint, name, isLocal: option.isLocal, online: false, overview: null, error: "" };
            }
            const res = await getGatewayOverview(option.endpoint);
            if (!res.ok || !res.overview) {
                return {
                    endpoint: option.endpoint,
                    name,
                    isLocal: option.isLocal,
                    online: true,
                    overview: null,
                    error: translateMessage(res.msg, res.msgi18n === true) || "Gateway state unavailable",
                };
            }
            return {
                endpoint: option.endpoint,
                name,
                isLocal: option.isLocal,
                online: true,
                overview: res.overview,
                error: "",
            };
        }),
    );
    return nodes;
}
