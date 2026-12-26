import { ref, watch } from "vue";
import { parse } from "yaml";
import { connection } from "../../lib/socket";
import { getStack as fetchStack, serviceStatusList } from "../../stores/stacks";
import type { StackInfo } from "../../lib/types";

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    return await new Promise<T | null>((resolve) => {
        let settled = false;
        const timer = window.setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(null);
            }
        }, ms);
        promise.then(
            (value) => {
                if (!settled) {
                    settled = true;
                    window.clearTimeout(timer);
                    resolve(value);
                }
            },
            () => {
                if (!settled) {
                    settled = true;
                    window.clearTimeout(timer);
                    resolve(null);
                }
            },
        );
    });
}

function collectServiceNames(yamlText: string | undefined): string[] {
    if (!yamlText) {
        return [];
    }
    try {
        const parsed = parse(yamlText) as unknown;
        if (!parsed || typeof parsed !== "object") {
            return [];
        }
        const servicesNode = (parsed as { services?: unknown }).services;
        if (!servicesNode || typeof servicesNode !== "object" || Array.isArray(servicesNode)) {
            return [];
        }
        return Object.keys(servicesNode as Record<string, unknown>);
    } catch {
        return [];
    }
}

/**
 * Resolve the service names of a stack for the interactive terminal picker.
 * Primary source is the compose YAML (covers not-yet-created containers);
 * fallback is the running/created service list from "docker compose ps".
 */
export function useStackServices(getStackInfo: () => StackInfo) {
    const services = ref<string[]>([]);
    const loading = ref(true);
    let requestSeq = 0;

    async function load(): Promise<void> {
        const seq = ++requestSeq;
        const stackInfo = getStackInfo();
        const name = stackInfo.name;
        const endpoint = stackInfo.endpoint || "";
        services.value = [];
        loading.value = true;
        let names: string[] = [];

        try {
            if (!name) {
                return;
            }
            let yamlText = stackInfo.composeYAML;
            if (!yamlText && connection.connected) {
                const res = await withTimeout(fetchStack(name, endpoint), 3000);
                if (seq !== requestSeq) {
                    return;
                }
                if (res?.ok && res.stack?.composeYAML) {
                    yamlText = res.stack.composeYAML;
                }
            }
            names = collectServiceNames(yamlText);
            if (names.length === 0 && connection.connected) {
                const res = await withTimeout(serviceStatusList(name, endpoint), 3000);
                if (seq !== requestSeq) {
                    return;
                }
                if (res?.ok && res.serviceStatusList) {
                    names = Object.keys(res.serviceStatusList);
                }
            }
        } finally {
            if (seq === requestSeq) {
                services.value = names;
                loading.value = false;
            }
        }
    }

    watch(
        [() => getStackInfo().name, () => getStackInfo().endpoint],
        () => {
            void load();
        },
        { immediate: true },
    );

    // If the picker was opened while the socket was offline, retry once it connects.
    watch(
        () => connection.connected,
        (connected) => {
            if (connected && services.value.length === 0 && getStackInfo().name) {
                void load();
            }
        },
    );

    return {
        services,
        loading,
        reload: load,
    };
}
