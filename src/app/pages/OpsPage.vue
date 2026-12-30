<template>
    <div class="page-shell ops-page">
        <header class="page-head">
            <div>
                <h1>{{ t("ops.title") }}</h1>
                <p class="page-sub">{{ t("ops.subtitle") }}</p>
            </div>
            <div v-if="isAdmin" class="page-actions">
                <BaseButton
                    variant="secondary"
                    icon="rotate"
                    :loading="refreshing"
                    :disabled="offline || refreshing"
                    data-cy="ops-refresh"
                    @click="refreshAll"
                >
                    {{ t("ops.refresh") }}
                </BaseButton>
            </div>
        </header>

        <section v-if="session.role === null" class="ops-card card">
            <div class="ops-loading" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </div>
        </section>

        <section v-else-if="!isAdmin" class="ops-card card" data-cy="ops-admin-only">
            <BaseEmptyState icon="shield" :title="t('ops.adminOnly.title')" :description="t('ops.adminOnly.description')" />
        </section>

        <template v-else>
            <div v-if="offline" class="ops-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("ops.offline") }}</span>
            </div>

            <OpsMachineStrip
                :nodes="inventory"
                :selected-node-id="resolvedSelectedNodeId"
                :loading="inventoryLoading"
                :error="inventoryError"
                :disabled="offline"
                @select="selectNode"
                @refresh="loadInventory"
            />
            <BaseTabs :model-value="activeTab" :tabs="tabs" :label="t('ops.tabs.label')" @update:model-value="setTab" />
            <div class="ops-tab-panel">
                <template v-if="requiresConfig">
                    <section v-if="configLoading && !config" class="ops-card card">
                        <div class="ops-loading" role="status" data-cy="ops-loading">
                            <BaseSpinner size="sm" />
                            <span>{{ t("ops.loading") }}</span>
                        </div>
                    </section>
                    <section v-else-if="configError && !config" class="ops-card card">
                        <div class="ops-error" role="alert" data-cy="ops-config-error">
                            <Icon name="alert" :size="14" />
                            <span class="ops-error-text">{{ configError }}</span>
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                icon="rotate"
                                :disabled="offline"
                                data-cy="ops-config-retry"
                                @click="loadConfig"
                            >
                                {{ t("ops.retry") }}
                            </BaseButton>
                        </div>
                    </section>
                    <template v-else-if="config">
                        <div v-if="configError" class="ops-offline" role="alert">
                            <Icon name="alert" :size="14" />
                            <span>{{ configError }}</span>
                        </div>
                        <OpsAlertsSection
                            v-if="activeTab === 'alerts'"
                            :config="config"
                            :events="events"
                            :loading="eventsLoading"
                            :error="eventsError"
                            :limit="eventsLimit"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            @saved="onConfigSaved"
                            @refresh-events="loadEvents"
                            @update:limit="setEventsLimit"
                        />
                        <OpsPoliciesSection
                            v-else-if="activeTab === 'policies'"
                            :config="config"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            @ran="onTaskRan"
                        />
                        <OpsHygieneSection
                            v-else-if="activeTab === 'hygiene'"
                            :config="config"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            @saved="onConfigSaved"
                            @ran="onTaskRan"
                        />
                        <OpsSelfUpdateSection
                            v-else-if="activeTab === 'selfUpdate'"
                            :config="config"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            @saved="onConfigSaved"
                        />
                        <OpsPlacementSection
                            v-else-if="activeTab === 'placement'"
                            :config="config"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            :preselected-stack="focusStack"
                            @saved="onConfigSaved"
                        />
                        <OpsAutoSleepSection
                            v-else-if="activeTab === 'autoSleep'"
                            :config="config"
                            :disabled="offline"
                            :endpoint="selectedEndpoint"
                            @saved="onConfigSaved"
                        />
                    </template>
                    <section v-else class="ops-card card">
                        <div class="ops-loading" role="status">
                            <BaseSpinner size="sm" />
                            <span>{{ t("ops.loading") }}</span>
                        </div>
                    </section>
                </template>
                <OpsInventorySection
                    v-else-if="activeTab === 'inventory'"
                    :inventory="selectedInventory"
                    :loading="inventoryLoading"
                    :error="inventoryError"
                    :disabled="offline"
                    @refresh="loadInventory"
                />
                <OpsPortsSection
                    v-else-if="activeTab === 'ports'"
                    :nodes="selectedPorts"
                    :loading="portsLoading"
                    :error="portsError"
                    :disabled="offline"
                    @refresh="loadPorts"
                />
                <OpsActivitySection
                    v-else-if="activeTab === 'activity'"
                    :runs="runs"
                    :loading="runsLoading"
                    :error="runsError"
                    :limit="runsLimit"
                    :disabled="offline"
                    @refresh="loadRuns"
                    @update:limit="setRunsLimit"
                />
            </div>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { LocationQuery } from "vue-router";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import BaseTabs from "../components/ui/BaseTabs.vue";
import Icon from "../components/ui/Icon.vue";
import OpsActivitySection from "../components/ops/OpsActivitySection.vue";
import OpsAlertsSection from "../components/ops/OpsAlertsSection.vue";
import OpsAutoSleepSection from "../components/ops/OpsAutoSleepSection.vue";
import OpsHygieneSection from "../components/ops/OpsHygieneSection.vue";
import OpsInventorySection from "../components/ops/OpsInventorySection.vue";
import OpsMachineStrip from "../components/ops/OpsMachineStrip.vue";
import OpsPlacementSection from "../components/ops/OpsPlacementSection.vue";
import OpsPoliciesSection from "../components/ops/OpsPoliciesSection.vue";
import OpsPortsSection from "../components/ops/OpsPortsSection.vue";
import OpsSelfUpdateSection from "../components/ops/OpsSelfUpdateSection.vue";
import { translateMessage, useI18n } from "../lib/i18n";
import { OPS_LIST_DEFAULT_LIMIT, getOpsConfig, getOpsInventory, listAlertEvents, listOpsRuns } from "../lib/ops";
import { getOpsPorts } from "../lib/ports";
import type { OpsAlertEvent, OpsConfigPublic, OpsInventoryNode, OpsRun } from "../lib/ops";
import type { OpsPortsNode } from "../lib/ports";
import { connection } from "../lib/socket";
import type { TabItem } from "../lib/types";
import { session } from "../stores/session";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

type OpsTab = "alerts" | "policies" | "hygiene" | "inventory" | "ports" | "activity" | "selfUpdate" | "placement" | "autoSleep";

/** Tabs that edit node-local Ops settings and therefore need getOpsConfig. */
const CONFIG_TABS: ReadonlySet<OpsTab> = new Set(["alerts", "policies", "hygiene", "selfUpdate", "placement", "autoSleep"]);

function isOpsTabValue(value: unknown): value is OpsTab {
    return (
        value === "alerts" ||
        value === "policies" ||
        value === "hygiene" ||
        value === "inventory" ||
        value === "ports" ||
        value === "activity" ||
        value === "selfUpdate" ||
        value === "placement" ||
        value === "autoSleep"
    );
}

function queryNodeId(): string {
    const raw = route.query.node;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value : "";
}

function queryStackName(): string {
    const raw = route.query.stack;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value : "";
}

const activeTab = computed<OpsTab>(() => {
    const raw = route.query.tab;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return isOpsTabValue(value) ? value : "inventory";
});
const requiresConfig = computed(() => CONFIG_TABS.has(activeTab.value));
const focusNode = computed(queryNodeId);
const focusStack = computed(queryStackName);
const isAdmin = computed(() => session.role === "admin");
const offline = computed(() => !connection.connected);

const config = ref<OpsConfigPublic | null>(null);
const configLoading = ref(false);
const configError = ref("");

const events = ref<OpsAlertEvent[]>([]);
const eventsLoading = ref(false);
const eventsError = ref("");
const eventsLimit = ref(OPS_LIST_DEFAULT_LIMIT);

const runs = ref<OpsRun[]>([]);
const runsLoading = ref(false);
const runsError = ref("");
const runsLimit = ref(OPS_LIST_DEFAULT_LIMIT);

const inventory = ref<OpsInventoryNode[]>([]);
const inventoryLoading = ref(false);
const inventoryError = ref("");

const ports = ref<OpsPortsNode[]>([]);
const portsLoading = ref(false);
const portsError = ref("");

const selectedNodeId = ref(focusNode.value);
const refreshing = ref(false);

const selectedNode = computed(() => inventory.value.find((node) => node.nodeId === selectedNodeId.value) ?? null);
const resolvedSelectedNodeId = computed(() => selectedNode.value?.nodeId ?? selectedNodeId.value);
/** Agent endpoint for node-local Ops calls: "" targets this node, a peer id targets that node. */
const selectedEndpoint = computed(() => {
    const node = selectedNode.value;
    if (!node || node.status === "local") {
        return "";
    }
    return node.nodeId;
});
const selectedInventory = computed(() => (selectedNode.value ? [selectedNode.value] : inventory.value));
const selectedPorts = computed(() => {
    const node = selectedNode.value;
    if (!node) {
        return ports.value;
    }
    return ports.value.filter((item) => item.nodeId === node.nodeId);
});

let configRequest = 0;
let eventsRequest = 0;
let runsRequest = 0;
let inventoryRequest = 0;
let portsRequest = 0;

const tabs = computed<TabItem[]>(() => [
    { key: "inventory", label: t("ops.tabs.inventory"), icon: "server" },
    { key: "ports", label: t("ops.tabs.ports"), icon: "list" },
    { key: "alerts", label: t("ops.tabs.alerts"), icon: "alert" },
    { key: "policies", label: t("ops.tabs.policies"), icon: "sliders" },
    { key: "hygiene", label: t("ops.tabs.hygiene"), icon: "boxes" },
    { key: "selfUpdate", label: t("ops.tabs.selfUpdate"), icon: "download" },
    { key: "placement", label: t("ops.tabs.placement"), icon: "nodes" },
    { key: "autoSleep", label: t("ops.tabs.autoSleep"), icon: "moon" },
    { key: "activity", label: t("ops.tabs.activity"), icon: "activity" },
]);

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function isOpsTab(value: string): value is OpsTab {
    return isOpsTabValue(value);
}

function syncSelectedNode(): void {
    const preferred = focusNode.value;
    if (preferred && inventory.value.some((node) => node.nodeId === preferred)) {
        selectedNodeId.value = preferred;
        return;
    }
    if (selectedNodeId.value && inventory.value.some((node) => node.nodeId === selectedNodeId.value)) {
        return;
    }
    const local = inventory.value.find((node) => node.status === "local");
    selectedNodeId.value = local?.nodeId ?? inventory.value[0]?.nodeId ?? "";
}

function replaceQuery(mutate: (query: LocationQuery) => void): void {
    const query: LocationQuery = { ...route.query };
    mutate(query);
    void router.replace({ query });
}

function selectNode(nodeId: string): void {
    if (!nodeId) {
        return;
    }
    selectedNodeId.value = nodeId;
    if (route.query.node === nodeId) {
        return;
    }
    replaceQuery((query) => {
        query.node = nodeId;
    });
}

function setTab(value: string): void {
    if (!isOpsTab(value)) {
        return;
    }
    replaceQuery((query) => {
        if (value === "inventory") {
            delete query.tab;
        } else {
            query.tab = value;
        }
    });
}

watch(focusNode, (nodeId) => {
    if (nodeId && inventory.value.some((node) => node.nodeId === nodeId)) {
        selectedNodeId.value = nodeId;
    }
});

async function loadConfig(): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const current = ++configRequest;
    configLoading.value = true;
    const res = await getOpsConfig(selectedEndpoint.value);
    if (current !== configRequest) {
        return;
    }
    configLoading.value = false;
    if (!res.ok || !res.config) {
        configError.value = errorText(res, "ops.errors.loadConfig");
        return;
    }
    configError.value = "";
    config.value = res.config;
}

async function loadEvents(): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const current = ++eventsRequest;
    eventsLoading.value = true;
    eventsError.value = "";
    const res = await listAlertEvents({ limit: eventsLimit.value }, selectedEndpoint.value);
    if (current !== eventsRequest) {
        return;
    }
    eventsLoading.value = false;
    if (!res.ok) {
        eventsError.value = errorText(res, "ops.errors.loadEvents");
        return;
    }
    events.value = res.events ?? [];
}

async function loadRuns(): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const current = ++runsRequest;
    runsLoading.value = true;
    runsError.value = "";
    const res = await listOpsRuns({ limit: runsLimit.value }, selectedEndpoint.value);
    if (current !== runsRequest) {
        return;
    }
    runsLoading.value = false;
    if (!res.ok) {
        runsError.value = errorText(res, "ops.errors.loadRuns");
        return;
    }
    runs.value = res.runs ?? [];
}

async function loadInventory(): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const current = ++inventoryRequest;
    inventoryLoading.value = true;
    inventoryError.value = "";
    const res = await getOpsInventory();
    if (current !== inventoryRequest) {
        return;
    }
    inventoryLoading.value = false;
    if (!res.ok) {
        inventoryError.value = errorText(res, "ops.errors.loadInventory");
        return;
    }
    inventory.value = res.inventory ?? [];
    syncSelectedNode();
}

async function loadPorts(): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const current = ++portsRequest;
    portsLoading.value = true;
    portsError.value = "";
    const res = await getOpsPorts();
    if (current !== portsRequest) {
        return;
    }
    portsLoading.value = false;
    if (!res.ok) {
        portsError.value = errorText(res, "ops.errors.loadPorts");
        return;
    }
    ports.value = res.nodes ?? [];
}

async function refreshAll(): Promise<void> {
    if (!isAdmin.value || offline.value || refreshing.value) {
        return;
    }
    refreshing.value = true;
    await Promise.all([loadConfig(), loadEvents(), loadRuns(), loadInventory(), loadPorts()]);
    refreshing.value = false;
}

function onConfigSaved(updated: OpsConfigPublic): void {
    config.value = updated;
    configError.value = "";
}

function setEventsLimit(limit: number): void {
    eventsLimit.value = limit;
    void loadEvents();
}

function setRunsLimit(limit: number): void {
    runsLimit.value = limit;
    void loadRuns();
}

function onTaskRan(): void {
    void loadRuns();
    void loadEvents();
}

watch(selectedEndpoint, () => {
    config.value = null;
    configError.value = "";
    events.value = [];
    eventsError.value = "";
    runs.value = [];
    runsError.value = "";
    if (!isAdmin.value || offline.value) {
        return;
    }
    void loadConfig();
    void loadEvents();
    void loadRuns();
});

watch(
    () => [session.role, connection.connected] as const,
    ([role, online]) => {
        if (role !== "admin" || !online) {
            return;
        }
        void refreshAll();
    },
    { immediate: true },
);
</script>

<style scoped>
.ops-page {
    --page-max-width: 1200px;
}

.ops-card {
    padding: 16px;
}

.ops-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 16px 4px;
    color: var(--muted);
    font-size: 12px;
}

.ops-offline {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: 4px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
}

.ops-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--err-line);
    border-radius: 4px;
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.ops-error-text {
    flex: 1;
    min-width: 160px;
}

.ops-tab-panel {
    min-width: 0;
}
</style>
