<template>
    <div class="gateway-page" data-cy="gateway-page">
        <header class="page-head">
            <div>
                <h1>{{ t("gateway.title") }}</h1>
                <p class="page-sub">{{ t("gateway.subtitle") }}</p>
            </div>
            <BaseButton
                v-if="isAdmin"
                variant="secondary"
                icon="rotate"
                :loading="refreshing"
                :disabled="offline || loading || refreshing"
                data-cy="gateway-refresh"
                @click="refresh"
            >
                {{ t("stacks.balancing.refresh") }}
            </BaseButton>
        </header>

        <BaseCard v-if="session.role === null" padding="md">
            <div class="gw-state" role="status">
                <BaseSpinner size="md" :label="t('stacks.balancing.loading')" />
                <p>{{ t("stacks.balancing.loading") }}</p>
            </div>
        </BaseCard>

        <BaseCard v-else-if="!isAdmin" padding="md" data-cy="gateway-admin-only">
            <BaseEmptyState icon="shield" :title="t('gateway.adminOnly.title')" :description="adminOnlyDescription" />
        </BaseCard>

        <template v-else>
            <p v-if="offline" class="gw-alert" role="status" data-cy="gateway-offline">
                <Icon name="alert" :size="15" />
                <span class="gw-alert-text">{{ t("gateway.offline") }}</span>
            </p>

            <div v-if="loading && !overview" class="gw-state" role="status" data-cy="gateway-loading">
                <BaseSpinner size="md" :label="t('stacks.balancing.loading')" />
                <p>{{ t("stacks.balancing.loading") }}</p>
            </div>

            <BaseCard v-else-if="!overview" padding="md">
                <BaseEmptyState icon="alert" :title="t('gateway.errors.load')" :description="fetchError">
                    <template #action>
                        <BaseButton
                            variant="secondary"
                            icon="rotate"
                            :loading="refreshing"
                            :disabled="offline || loading"
                            data-cy="gateway-retry"
                            @click="refresh"
                        >
                            {{ t("stacks.balancing.refresh") }}
                        </BaseButton>
                    </template>
                </BaseEmptyState>
            </BaseCard>

            <template v-else>
                <p v-if="fetchError" class="gw-alert" role="alert" data-cy="gateway-load-error">
                    <Icon name="alert" :size="15" />
                    <span class="gw-alert-text">{{ fetchError }}</span>
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="refreshing"
                        :disabled="offline || refreshing"
                        @click="refresh"
                    >
                        {{ t("stacks.balancing.refresh") }}
                    </BaseButton>
                </p>
                <p v-if="overview?.error" class="gw-alert" role="alert" data-cy="gateway-error">
                    <Icon name="alert" :size="15" />
                    <span class="gw-alert-text">{{ overview.error }}</span>
                </p>

                <BaseCard v-if="warningViews.length > 0" padding="md" data-cy="gateway-warnings">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.warnings.title") }}</h2>
                        </div>
                    </div>
                    <ul class="gw-warnings">
                        <li
                            v-for="(warning, index) in warningViews"
                            :key="warning.code + '|' + (warning.peerNodeId ?? '') + '|' + (warning.routeId ?? '') + '|' + index"
                            class="gw-warning"
                            role="status"
                        >
                            <Icon name="alert" :size="14" />
                            <span class="gw-warning-body">
                                <span class="gw-warning-title">{{ t(warning.titleKey) }}</span>
                                <span v-if="warning.message" class="gw-warning-message">{{ warning.message }}</span>
                            </span>
                        </li>
                    </ul>
                </BaseCard>

                <BaseTabs :model-value="activeTab" :tabs="tabs" :label="t('gateway.tabs.label')" @update:model-value="setTab" />
                <div class="gw-tab-panel">
                    <GatewayClusterPanel
                        v-if="activeTab !== 'settings'"
                        :view="clusterView"
                        :nodes="clusterNodes"
                        :publications="publications"
                        :admin-node-name="adminNode?.name ?? ''"
                        :busy-ids="savingIds"
                        @publish="publishModal = true"
                        @custom="openCustomUpstream"
                        @edit="openPublicationEdit"
                        @toggle="onTogglePublication"
                        @delete="onDeletePublication"
                    />

                    <BaseCard v-if="activeTab === 'settings'" padding="md">
                        <form class="gw-form" novalidate data-cy="gateway-settings-form" @submit.prevent="saveSettings">
                            <div class="gw-card-head">
                                <div class="gw-card-heading">
                                    <h2 class="section-label gw-card-title">{{ t("gateway.settings.title") }}</h2>
                                    <p class="gw-desc">{{ t("gateway.settings.description") }}</p>
                                </div>
                            </div>
                            <section class="gw-form-section">
                                <h3 class="gw-section-title">{{ t("gateway.settings.sections.network") }}</h3>
                                <p class="gw-desc">{{ t("gateway.settings.portsHint") }}</p>
                                <dl class="gw-facts">
                                    <div class="gw-fact">
                                        <dt class="label">{{ t("stacks.balancing.gateway.httpPort") }}</dt>
                                        <dd class="mono">{{ formatPort(gatewaySettings?.httpPort ?? null) }}</dd>
                                    </div>
                                    <div class="gw-fact">
                                        <dt class="label">{{ t("stacks.balancing.gateway.httpsPort") }}</dt>
                                        <dd class="mono">{{ formatPort(gatewaySettings?.httpsPort ?? null) }}</dd>
                                    </div>
                                    <div class="gw-fact">
                                        <dt class="label">{{ t("stacks.balancing.gateway.portPool") }}</dt>
                                        <dd class="mono">{{ portPoolLabel(gatewaySettings?.portPool ?? []) }}</dd>
                                    </div>
                                </dl>
                                <div class="gw-form-grid">
                                    <BaseField
                                        id="gateway-settings-dns"
                                        :label="t('gateway.settings.fields.dnsServers')"
                                        :hint="t('gateway.settings.fields.dnsServersHint')"
                                        :error="settingsErrorFor('dnsServers')"
                                    >
                                        <textarea
                                            id="gateway-settings-dns"
                                            v-model="settingsForm.dnsServersInput"
                                            class="field-input gw-textarea"
                                            rows="3"
                                            spellcheck="false"
                                            placeholder="1.1.1.1, 9.9.9.9"
                                            :disabled="savingSettings || offline"
                                            :aria-invalid="settingsErrorFor('dnsServers') ? 'true' : undefined"
                                            data-cy="gateway-settings-dns"
                                        ></textarea>
                                    </BaseField>
                                    <BaseField
                                        id="gateway-settings-trusted-proxies"
                                        :label="t('gateway.settings.fields.trustedProxies')"
                                        :hint="t('gateway.settings.fields.trustedProxiesHint')"
                                        :error="settingsErrorFor('trustedProxies')"
                                    >
                                        <textarea
                                            id="gateway-settings-trusted-proxies"
                                            v-model="settingsForm.trustedProxiesInput"
                                            class="field-input gw-textarea"
                                            rows="3"
                                            spellcheck="false"
                                            placeholder="10.0.0.0/8, 192.168.1.10"
                                            :disabled="savingSettings || offline"
                                            :aria-invalid="settingsErrorFor('trustedProxies') ? 'true' : undefined"
                                            data-cy="gateway-settings-trusted-proxies"
                                        ></textarea>
                                    </BaseField>
                                </div>
                            </section>
                            <section class="gw-form-section">
                                <h3 class="gw-section-title">{{ t("gateway.settings.sections.tls") }}</h3>
                                <div class="gw-form-grid">
                                    <BaseField
                                        id="gateway-settings-acme-directory"
                                        class="gw-field-wide"
                                        :label="t('gateway.settings.fields.acmeDirectory')"
                                        :hint="t('gateway.settings.fields.acmeDirectoryHint')"
                                        :error="settingsErrorFor('acmeDirectory')"
                                    >
                                        <BaseInput
                                            id="gateway-settings-acme-directory"
                                            v-model="settingsForm.acmeDirectory"
                                            :disabled="savingSettings || offline"
                                            :invalid="Boolean(settingsErrorFor('acmeDirectory'))"
                                            placeholder="https://step-ca.example.com/acme/acme/directory"
                                            mono
                                            data-cy="gateway-settings-acme-directory"
                                        />
                                    </BaseField>
                                    <BaseField
                                        id="gateway-settings-acme-root"
                                        class="gw-field-wide"
                                        :label="t('gateway.settings.fields.acmeTrustedRootPem')"
                                        :hint="t('gateway.settings.fields.acmeTrustedRootPemHint')"
                                    >
                                        <textarea
                                            id="gateway-settings-acme-root"
                                            v-model="settingsForm.acmeTrustedRootPem"
                                            class="field-input gw-textarea"
                                            rows="4"
                                            spellcheck="false"
                                            placeholder="-----BEGIN CERTIFICATE-----"
                                            :disabled="savingSettings || offline"
                                            data-cy="gateway-settings-acme-root"
                                        ></textarea>
                                    </BaseField>
                                    <label class="gw-check">
                                        <input
                                            v-model="settingsForm.acmeDisableTlsAlpn"
                                            type="checkbox"
                                            :disabled="savingSettings || offline"
                                            data-cy="gateway-settings-acme-disable-tls-alpn"
                                        />
                                        <span class="gw-check-body">
                                            <span class="gw-check-label">{{ t("gateway.settings.fields.acmeDisableTlsAlpn") }}</span>
                                            <span class="gw-check-hint">{{ t("gateway.settings.fields.acmeDisableTlsAlpnHint") }}</span>
                                        </span>
                                    </label>
                                    <label class="gw-check">
                                        <input
                                            v-model="settingsForm.hstsEnabled"
                                            type="checkbox"
                                            :disabled="savingSettings || offline"
                                            data-cy="gateway-settings-hsts-enabled"
                                        />
                                        <span class="gw-check-body">
                                            <span class="gw-check-label">{{ t("gateway.settings.fields.hstsEnabled") }}</span>
                                            <span class="gw-check-hint">{{ t("gateway.settings.fields.hstsEnabledHint") }}</span>
                                        </span>
                                    </label>
                                </div>
                            </section>
                            <section class="gw-form-section">
                                <h3 class="gw-section-title">{{ t("gateway.settings.sections.container") }}</h3>
                                <div class="gw-form-grid">
                                    <BaseField
                                        id="gateway-settings-image"
                                        :label="t('gateway.settings.fields.image')"
                                        :hint="t('gateway.settings.fields.imageHint')"
                                        :error="settingsErrorFor('image')"
                                        required
                                    >
                                        <BaseInput
                                            id="gateway-settings-image"
                                            v-model="settingsForm.image"
                                            :disabled="savingSettings || offline"
                                            :invalid="Boolean(settingsErrorFor('image'))"
                                            mono
                                            data-cy="gateway-settings-image"
                                        />
                                    </BaseField>
                                    <label class="gw-check">
                                        <input
                                            v-model="settingsForm.enabled"
                                            type="checkbox"
                                            :disabled="savingSettings || offline"
                                            data-cy="gateway-settings-enabled"
                                        />
                                        <span class="gw-check-body">
                                            <span class="gw-check-label">{{ t("gateway.settings.fields.enabled") }}</span>
                                            <span class="gw-check-hint">{{ t("gateway.settings.fields.enabledHint") }}</span>
                                        </span>
                                    </label>
                                </div>
                            </section>
                            <p v-if="settingsError" class="gw-form-error" role="alert" data-cy="gateway-settings-error">
                                <Icon name="alert" :size="15" />
                                <span>{{ settingsError }}</span>
                            </p>
                            <p v-if="settingsSaved" class="gw-success" role="status" data-cy="gateway-settings-saved">
                                <Icon name="check" :size="15" />
                                <span>{{ t("gateway.settings.saved") }}</span>
                            </p>
                            <div class="gw-settings-actions">
                                <BaseButton
                                    type="submit"
                                    variant="primary"
                                    icon="save"
                                    :loading="savingSettings"
                                    :disabled="offline || savingSettings"
                                    data-cy="gateway-settings-save"
                                >
                                    {{ savingSettings ? t("gateway.settings.saving") : t("gateway.settings.save") }}
                                </BaseButton>
                            </div>
                        </form>
                    </BaseCard>
                </div>
            </template>
        </template>

        <GatewayEndpointRouteModal
            v-if="routeModal"
            :open="true"
            :existing-route="routeModal.route"
            :overview="routeModal.overview"
            :endpoint="routeModal.endpoint"
            @saved="onRouteSaved"
            @close="routeModal = null"
        />

        <GatewayRouteModal
            v-if="stackRouteModal"
            :open="true"
            :stack-name="stackRouteModal.stackName"
            :endpoint="stackRouteModal.endpoint"
            :service="stackRouteModal.service"
            :existing-route="stackRouteModal.existingRoute"
            :status="stackRouteModal.status"
            @saved="onStackRouteSaved"
            @close="stackRouteModal = null"
        />

        <GatewayPublishModal :open="publishModal" @saved="onPublishSaved" @close="publishModal = false" />
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { LocationQuery } from "vue-router";
import { GATEWAY_MAX_TRUSTED_PROXIES } from "../../../common/gateway";
import type {
    GatewayAlgorithm,
    GatewayOverview,
    GatewayRoute,
    GatewayRouteStatus,
    GatewayServicePorts,
    GatewaySettings,
    GatewayStatus,
} from "../../../common/gateway";
import GatewayClusterPanel from "../components/gateway/GatewayClusterPanel.vue";
import GatewayEndpointRouteModal from "../components/gateway/GatewayEndpointRouteModal.vue";
import GatewayPublishModal from "../components/gateway/GatewayPublishModal.vue";
import GatewayRouteModal from "../components/stacks/GatewayRouteModal.vue";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseCard from "../components/ui/BaseCard.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import BaseTabs from "../components/ui/BaseTabs.vue";
import Icon from "../components/ui/Icon.vue";
import {
    deleteGatewayEndpointRoute,
    deleteGatewayRoute,
    getGatewayOverview,
    getGatewayStatus,
    saveGatewayEndpointRoute,
    saveGatewayRoute,
    saveGatewaySettings,
} from "../lib/gateway";
import {
    buildGatewaySettingsPatch,
    defaultGatewaySettingsFormState,
    isValidGatewayAcmeDirectoryUrl,
    isValidGatewayImage,
    mapGatewayWarnings,
    parseGatewayDnsServersInput,
    parseGatewayTrustedProxiesInput,
} from "../lib/gateway-admin";
import type { GatewaySettingsFormState } from "../lib/gateway-admin";
import { buildGatewayPublications, loadGatewayCluster, mergeGatewayCertificates, publicationEditorRoute } from "../lib/gateway-cluster";
import type { GatewayClusterNode, GatewayPublication } from "../lib/gateway-cluster";
import { translateMessage, useI18n } from "../lib/i18n";
import { connection } from "../lib/socket";
import type { BaseRes, TabItem } from "../lib/types";
import { confirm } from "../stores/confirm";
import { currentNode, endpoints } from "../stores/nodes";
import { session } from "../stores/session";
import { toastError, toastSuccess } from "../stores/toasts";

type Tone = "neutral" | "ok" | "warn" | "err" | "accent";
type GatewayTab = "overview" | "routes" | "certificates" | "settings";

const TAB_KEYS: readonly GatewayTab[] = ["overview", "routes", "certificates", "settings"];

function isGatewayTab(value: unknown): value is GatewayTab {
    return typeof value === "string" && (TAB_KEYS as readonly string[]).includes(value);
}

interface GatewayFact {
    key: string;
    label: string;
    value: string;
}

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const activeTab = computed<GatewayTab>(() => {
    const raw = route.query.tab;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return isGatewayTab(value) ? value : "overview";
});

function replaceQuery(mutate: (query: LocationQuery) => void): void {
    const query: LocationQuery = { ...route.query };
    mutate(query);
    void router.replace({ query });
}

function setTab(value: string): void {
    if (!isGatewayTab(value)) {
        return;
    }
    replaceQuery((query) => {
        if (value === "overview") {
            delete query.tab;
        } else {
            query.tab = value;
        }
    });
}

const overview = ref<GatewayOverview | null>(null);
const clusterNodes = ref<GatewayClusterNode[]>([]);
const loading = ref(false);
const refreshing = ref(false);
const fetchError = ref("");
const savingIds = ref<string[]>([]);
const routeModal = ref<{ route: GatewayRouteStatus | null; endpoint: string; overview: GatewayOverview } | null>(null);
const stackRouteModal = ref<{
    stackName: string;
    endpoint: string;
    service: GatewayServicePorts;
    existingRoute: GatewayRoute | null;
    status: GatewayStatus;
} | null>(null);
const publishModal = ref(false);
const settingsForm = reactive<GatewaySettingsFormState>(defaultGatewaySettingsFormState());
const savingSettings = ref(false);
const settingsTouched = ref(false);
const settingsError = ref("");
const settingsSaved = ref(false);
let syncingSettings = false;
let alive = true;
let requestSeq = 0;

const isAdmin = computed(() => session.role === "admin");
const offline = computed(() => !connection.connected);
const gatewaySettings = computed<GatewaySettings | null>(() => overview.value?.settings ?? null);
const adminNode = computed<GatewayClusterNode | null>(
    () =>
        clusterNodes.value.find((node) => node.endpoint === currentNode.value.endpoint) ??
        clusterNodes.value.find((node) => node.isLocal) ??
        clusterNodes.value[0] ??
        null,
);
const publications = computed(() => buildGatewayPublications(clusterNodes.value));
const warningViews = computed(() =>
    clusterNodes.value.flatMap((node) =>
        mapGatewayWarnings(node.overview?.warnings).map((warning) => ({
            ...warning,
            message: warning.message ? node.name + ": " + warning.message : node.name,
        })),
    ),
);
const certificateCount = computed(() => mergeGatewayCertificates(clusterNodes.value).length);
const tabs = computed<TabItem[]>(() => [
    { key: "overview", label: t("gateway.tabs.overview"), icon: "grid" },
    { key: "routes", label: t("gateway.tabs.routes"), icon: "link", count: publications.value.length },
    { key: "certificates", label: t("gateway.tabs.certificates"), icon: "shield", count: certificateCount.value },
    { key: "settings", label: t("gateway.tabs.settings"), icon: "sliders" },
]);
const clusterView = computed<"nodes" | "publications" | "certificates">(() => {
    if (activeTab.value === "routes") {
        return "publications";
    }
    if (activeTab.value === "certificates") {
        return "certificates";
    }
    return "nodes";
});
const adminOnlyDescription = computed(() => fetchError.value || t("gateway.adminOnly.description"));

function formatPort(port: number | null): string {
    return port === null ? "—" : String(port);
}

function portPoolLabel(ports: readonly number[]): string {
    return ports.length > 0 ? ports.join(", ") : t("stacks.balancing.gateway.portPoolEmpty");
}

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function assignSettingsForm(settings?: GatewaySettings | null): void {
    syncingSettings = true;
    Object.assign(settingsForm, defaultGatewaySettingsFormState(settings));
    syncingSettings = false;
}

function syncSettingsForm(): void {
    assignSettingsForm(overview.value?.settings);
    settingsTouched.value = false;
    settingsError.value = "";
    settingsSaved.value = false;
}

async function loadOverview(manual = false): Promise<void> {
    if (!isAdmin.value || offline.value) {
        return;
    }
    const seq = ++requestSeq;
    if (manual) {
        refreshing.value = true;
    }
    if (!overview.value) {
        loading.value = true;
    }
    const nodes = await loadGatewayCluster();
    if (!alive || seq !== requestSeq) {
        return;
    }
    clusterNodes.value = nodes;
    const admin =
        nodes.find((node) => node.endpoint === currentNode.value.endpoint) ?? nodes.find((node) => node.isLocal) ?? nodes[0] ?? null;
    overview.value = admin?.overview ?? null;
    loading.value = false;
    refreshing.value = false;
    if (admin?.overview) {
        fetchError.value = "";
        syncSettingsForm();
        return;
    }
    fetchError.value = admin?.error || t("gateway.errors.load");
    syncSettingsForm();
}

function refresh(): void {
    if (loading.value || refreshing.value) {
        return;
    }
    void loadOverview(true);
}

function isSaving(id: string): boolean {
    return savingIds.value.includes(id);
}

function startSaving(id: string): void {
    if (!savingIds.value.includes(id)) {
        savingIds.value = [...savingIds.value, id];
    }
}

function stopSaving(id: string): void {
    savingIds.value = savingIds.value.filter((item) => item !== id);
}

function openCustomUpstream(): void {
    if (!overview.value || !adminNode.value) {
        toastError(t("gateway.errors.load"));
        return;
    }
    routeModal.value = { route: null, endpoint: adminNode.value.endpoint, overview: overview.value };
}

function openEndpointModal(routeStatus: GatewayRouteStatus, endpoint: string): void {
    const node = clusterNodes.value.find((item) => item.endpoint === endpoint);
    if (!node?.overview) {
        toastError(t("gateway.errors.load"));
        return;
    }
    routeModal.value = { route: routeStatus, endpoint, overview: node.overview };
}

function onRouteSaved(): void {
    routeModal.value = null;
    void loadOverview();
}

function onStackRouteSaved(): void {
    stackRouteModal.value = null;
    void loadOverview();
}

function onPublishSaved(): void {
    publishModal.value = false;
    void loadOverview();
}

async function openPublicationEdit(pub: GatewayPublication): Promise<void> {
    const editor = publicationEditorRoute(pub);
    if (!editor) {
        return;
    }
    if (pub.kind === "endpoint") {
        openEndpointModal(editor.route, editor.endpoint);
        return;
    }
    if (editor.role === "entry") {
        return;
    }
    const res = await getGatewayStatus(pub.stack, editor.endpoint);
    if (!alive) {
        return;
    }
    if (!res.ok || !res.status) {
        toastError(message(res, "stacks.balancing.errors.load"));
        return;
    }
    const service = res.status.services.find((item) => item.service === pub.service) ?? {
        service: pub.service,
        containerPorts: [editor.route.targetPort],
    };
    stackRouteModal.value = {
        stackName: pub.stack,
        endpoint: editor.endpoint,
        service,
        existingRoute: editor.route,
        status: res.status,
    };
}

function publicationEnabledLabel(enabled: boolean): string {
    return enabled ? t("stacks.balancing.services.active") : t("stacks.balancing.services.disabled");
}

function publicationRouteRank(item: GatewayPublication["routes"][number]): number {
    return item.role === "entry" ? 0 : 1;
}

async function onTogglePublication(pub: GatewayPublication, enabled: boolean): Promise<void> {
    if (isSaving(pub.id)) {
        return;
    }
    startSaving(pub.id);
    const ordered = [...pub.routes].sort((a, b) =>
        enabled ? publicationRouteRank(b) - publicationRouteRank(a) : publicationRouteRank(a) - publicationRouteRank(b),
    );
    for (const item of ordered) {
        const res =
            pub.kind === "endpoint"
                ? await saveGatewayEndpointRoute({ id: item.route.id, enabled }, item.endpoint)
                : await saveGatewayRoute(pub.stack, { id: item.route.id, enabled }, item.endpoint);
        if (!res.ok) {
            stopSaving(pub.id);
            if (!alive) {
                return;
            }
            toastError(message(res, "gateway.publications.errors.toggle"));
            void loadOverview();
            return;
        }
    }
    stopSaving(pub.id);
    if (!alive) {
        return;
    }
    toastSuccess(t(enabled ? "gateway.publications.toasts.enabled" : "gateway.publications.toasts.disabled"));
    void loadOverview();
}

async function onDeletePublication(pub: GatewayPublication): Promise<void> {
    if (isSaving(pub.id)) {
        return;
    }
    const label = pub.hostnames.length > 0 ? pub.hostnames.join(", ") : pub.listenPort !== null ? ":" + pub.listenPort : pub.label;
    const confirmed = await confirm({
        title: t("gateway.publications.confirm.deleteTitle"),
        message:
            pub.kind === "stack"
                ? t("gateway.publications.confirm.deleteStackBody", { name: label, count: pub.routes.length })
                : t("gateway.publications.confirm.deleteBody", { name: label }),
        confirmLabel: t("stacks.balancing.actions.delete"),
        cancelLabel: t("stacks.balancing.actions.cancel"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    startSaving(pub.id);
    const ordered = [...pub.routes].sort((a, b) => (a.role === "entry" ? 0 : 1) - (b.role === "entry" ? 0 : 1));
    for (const item of ordered) {
        const res =
            pub.kind === "endpoint"
                ? await deleteGatewayEndpointRoute(item.route.id, item.endpoint)
                : await deleteGatewayRoute(pub.stack, item.route.id, item.endpoint);
        if (!res.ok) {
            stopSaving(pub.id);
            if (!alive) {
                return;
            }
            toastError(message(res, "gateway.publications.errors.delete"));
            void loadOverview();
            return;
        }
    }
    stopSaving(pub.id);
    if (!alive) {
        return;
    }
    toastSuccess(t("gateway.publications.toasts.deleted"));
    void loadOverview();
}

const settingsErrors = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (!isValidGatewayImage(settingsForm.image)) {
        out.image = t("gateway.settings.errors.image");
    }
    if (!isValidGatewayAcmeDirectoryUrl(settingsForm.acmeDirectory)) {
        out.acmeDirectory = t("gateway.settings.errors.acmeDirectory");
    }
    const dns = parseGatewayDnsServersInput(settingsForm.dnsServersInput);
    if (dns.invalid.length > 0) {
        out.dnsServers = t("gateway.settings.errors.dnsServers", { server: dns.invalid[0] });
    }
    const trustedProxies = parseGatewayTrustedProxiesInput(settingsForm.trustedProxiesInput);
    if (trustedProxies.invalid.length > 0) {
        out.trustedProxies = t("gateway.settings.errors.trustedProxies", { proxy: trustedProxies.invalid[0] });
    } else if (trustedProxies.proxies.length > GATEWAY_MAX_TRUSTED_PROXIES) {
        out.trustedProxies = t("gateway.settings.errors.trustedProxiesLimit", { count: GATEWAY_MAX_TRUSTED_PROXIES });
    }
    return out;
});

function settingsErrorFor(field: string): string {
    return settingsTouched.value ? (settingsErrors.value[field] ?? "") : "";
}

async function saveSettings(): Promise<void> {
    if (savingSettings.value || offline.value) {
        return;
    }
    settingsTouched.value = true;
    settingsError.value = "";
    settingsSaved.value = false;
    if (Object.keys(settingsErrors.value).length > 0) {
        settingsError.value = t("gateway.settings.errors.fixErrors");
        return;
    }
    savingSettings.value = true;
    const res = await saveGatewaySettings(buildGatewaySettingsPatch(settingsForm), currentNode.value.endpoint);
    if (!alive) {
        return;
    }
    savingSettings.value = false;
    if (!res.ok || !res.settings) {
        settingsError.value = message(res, "gateway.settings.errors.save");
        return;
    }
    assignSettingsForm(res.settings);
    settingsTouched.value = false;
    settingsError.value = "";
    toastSuccess(t("gateway.settings.saved"));
    await loadOverview();
    if (!alive) {
        return;
    }
    settingsSaved.value = true;
}

watch(
    settingsForm,
    () => {
        if (syncingSettings) {
            return;
        }
        settingsError.value = "";
        settingsSaved.value = false;
    },
    { deep: true, flush: "sync" },
);

watch(
    () => [session.role, connection.connected] as const,
    ([role, online]) => {
        if (role === null || !online) {
            return;
        }
        void loadOverview();
    },
    { immediate: true },
);

watch(
    () => currentNode.value.endpoint,
    () => {
        if (isAdmin.value) {
            void loadOverview();
        }
    },
);

// The peer list arrives after the first render; reload the cluster when the
// set of nodes, their names or reachability changes so remote entries appear.
watch(
    () => endpoints.value.map((item) => `${item.endpoint}|${item.name}|${item.status}`).join(","),
    () => {
        if (isAdmin.value && !offline.value) {
            void loadOverview();
        }
    },
);

onBeforeUnmount(() => {
    alive = false;
    requestSeq += 1;
});
</script>

<style scoped>
.gateway-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1200px;
    margin: 0 auto;
    padding: 20px 24px 26px;
}

.gw-tab-panel {
    min-width: 0;
}

.page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.page-head h1 {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
}

.page-sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 32px 16px;
    color: var(--muted);
    font-size: 12px;
}

.gw-state p {
    margin: 0;
}

.gw-alert {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.gw-alert-text {
    flex: 1;
    min-width: 140px;
    overflow-wrap: anywhere;
}

.gw-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-card-heading {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
}

.gw-card-title {
    margin: 0;
}

.gw-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.gw-gateway-name {
    color: var(--subtle);
    font-size: 11px;
    overflow-wrap: anywhere;
}

.gw-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.gw-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 10px 16px;
    margin: 12px 0 0;
}

.gw-fact {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.gw-fact dt,
.gw-route-fact dt {
    margin: 0;
}

.gw-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.gw-routes {
    display: flex;
    flex-direction: column;
    margin-top: 8px;
}

.gw-route {
    padding: 12px 0;
    border-top: 1px solid var(--line-soft);
    min-width: 0;
}

.gw-route:first-child {
    border-top: 0;
    padding-top: 4px;
}

.gw-route:last-child {
    padding-bottom: 0;
}

.gw-route-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-route-title {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
}

.svc-ico {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--raised);
    color: var(--muted);
}

.gw-route-name {
    color: var(--ink);
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-route-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.gw-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 11.5px;
    cursor: pointer;
}

.gw-toggle input {
    accent-color: var(--accent);
}

.gw-route-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px 14px;
    margin: 10px 0 0;
    padding: 10px 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--raised);
}

.gw-route-fact {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-route-fact-wide {
    grid-column: 1 / -1;
}

.gw-route-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.gw-cert-expiry-warn {
    color: var(--warn) !important;
    font-weight: 600;
}

.gw-cert-expiry-err {
    color: var(--err) !important;
    font-weight: 600;
}

.gw-cert-holders {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
}

.gw-route-error {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 8px 0 0;
    padding: 8px 10px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-targets-block {
    margin-top: 10px;
}

.gw-targets-empty {
    margin: 5px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-targets {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-target {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    font-size: 11.5px;
    min-width: 0;
}

.gw-target-main {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
}

.gw-target-address {
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gw-target-name {
    color: var(--muted);
    overflow-wrap: anywhere;
}

.gw-target-stats {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    color: var(--muted);
}

.gw-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.gw-form-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.gw-form-section + .gw-form-section {
    padding-top: 14px;
    border-top: 1px solid var(--line-soft);
}

.gw-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
}

.gw-form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px 14px;
    align-items: start;
}

.gw-field-wide {
    grid-column: 1 / -1;
}

.gw-textarea {
    min-height: 84px;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
}

.gw-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
    cursor: pointer;
}

.gw-check input {
    flex: none;
    margin-top: 2px;
    accent-color: var(--accent);
}

.gw-check-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-check-label {
    color: var(--ink);
    font-size: 12px;
    font-weight: 550;
}

.gw-check-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
}

.gw-form-error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.gw-success {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--ok-line, var(--line));
    border-radius: var(--radius-panel);
    background: var(--ok-soft, var(--raised));
    color: var(--ok, var(--ink));
    font-size: 12px;
    line-height: 1.45;
}

.gw-settings-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
}

.gw-warnings {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 10px 0 0;
    padding: 0;
    list-style: none;
}

.gw-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.gw-warning-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-warning-title {
    font-weight: 600;
}

.gw-warning-message {
    overflow-wrap: anywhere;
}

.gw-remote-reason {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 8px 0 0;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-dp-peers {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-dp-peer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    font-size: 11.5px;
    min-width: 0;
}

.gw-dp-peer-main {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
}

.gw-dp-peer-name {
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-dp-peer-mode,
.gw-dp-peer-streams {
    color: var(--muted);
    font-size: 11px;
}

.gw-dp-peer-streams {
    margin-left: auto;
}

.gw-dp-peer-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    flex-basis: 100%;
    margin: 0;
    color: var(--err);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-dp-routes {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-dp-route {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    color: var(--muted);
    font-size: 11px;
}

.gw-hint {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

@media (max-width: 767px) {
    .gateway-page {
        padding: 14px 12px 22px;
    }

    .gw-route-actions {
        width: 100%;
    }
}

@media (max-width: 560px) {
    .gw-form-grid {
        grid-template-columns: 1fr;
    }
}
</style>
