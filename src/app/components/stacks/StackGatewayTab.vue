<template>
    <div class="gateway-view" data-cy="stack-gateway-tab">
        <div class="gw-head">
            <div class="gw-heading">
                <h2 class="section-label gw-title">{{ t("stacks.balancing.title") }}</h2>
                <p class="gw-desc">{{ t("stacks.balancing.description") }}</p>
            </div>
            <BaseButton
                size="sm"
                variant="secondary"
                icon="rotate"
                :loading="refreshing"
                :disabled="loading || refreshing"
                data-cy="gateway-refresh"
                @click="refresh"
            >
                {{ t("stacks.balancing.refresh") }}
            </BaseButton>
        </div>

        <div v-if="loading && !status" class="gw-state" role="status" data-cy="gateway-loading">
            <BaseSpinner size="md" :label="t('stacks.balancing.loading')" />
            <p>{{ t("stacks.balancing.loading") }}</p>
        </div>
        <BaseCard v-else-if="!status" padding="md">
            <BaseEmptyState icon="alert" :title="t('stacks.balancing.errors.load')" :description="fetchError">
                <template #action>
                    <BaseButton variant="secondary" icon="rotate" :loading="refreshing" data-cy="gateway-retry" @click="refresh">
                        {{ t("stacks.balancing.refresh") }}
                    </BaseButton>
                </template>
            </BaseEmptyState>
        </BaseCard>
        <template v-else>
            <p v-if="fetchError" class="gw-alert" role="alert" data-cy="gateway-load-error">
                <Icon name="alert" :size="15" />
                <span class="gw-alert-text">{{ fetchError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :loading="refreshing" @click="refresh">
                    {{ t("stacks.balancing.refresh") }}
                </BaseButton>
            </p>
            <p v-if="status.error" class="gw-alert" role="alert" data-cy="gateway-error">
                <Icon name="alert" :size="15" />
                <span class="gw-alert-text">{{ status.error }}</span>
            </p>

            <BaseCard padding="md">
                <div class="gw-card-head">
                    <div class="gw-card-heading">
                        <h3 class="section-label gw-card-title">{{ t("stacks.balancing.gateway.title") }}</h3>
                        <span class="gw-gateway-name mono">{{ status.gateway.name }}</span>
                    </div>
                    <div class="gw-badges">
                        <BaseBadge v-if="!status.enabled" tone="warn" dot>{{ t("stacks.balancing.gateway.disabled") }}</BaseBadge>
                        <BaseBadge :tone="gatewayTone" dot data-cy="gateway-state">{{ gatewayLabel }}</BaseBadge>
                    </div>
                </div>
                <dl class="gw-facts">
                    <div v-for="fact in gatewayFacts" :key="fact.key" class="gw-fact">
                        <dt class="label">{{ fact.label }}</dt>
                        <dd class="mono" :title="fact.value">{{ fact.value }}</dd>
                    </div>
                </dl>
            </BaseCard>

            <BaseCard padding="md">
                <div class="gw-card-head">
                    <div class="gw-card-heading">
                        <h3 class="section-label gw-card-title">{{ t("stacks.balancing.services.title") }}</h3>
                    </div>
                </div>
                <BaseEmptyState
                    v-if="serviceRows.length === 0"
                    icon="boxes"
                    :title="t('stacks.balancing.services.empty')"
                    :description="t('stacks.balancing.services.emptyHint')"
                />
                <div v-else class="gw-services">
                    <article v-for="row in serviceRows" :key="row.name" class="gw-service" :data-cy="'gateway-service-' + row.name">
                        <header class="gw-service-head">
                            <div class="gw-service-title">
                                <span class="svc-ico"><Icon name="boxes" :size="15" /></span>
                                <span class="gw-service-name">{{ row.name }}</span>
                                <BaseBadge :tone="routeTone(row.route)" dot>{{ routeLabel(row.route) }}</BaseBadge>
                            </div>
                            <div class="gw-service-actions">
                                <template v-if="row.route">
                                    <label class="gw-toggle" :title="t('stacks.balancing.actions.toggle', { service: row.name })">
                                        <input
                                            type="checkbox"
                                            :checked="row.route.enabled"
                                            :disabled="isSaving(row.route.id)"
                                            :aria-label="t('stacks.balancing.actions.toggle', { service: row.name })"
                                            :data-cy="'gateway-route-enabled-' + row.name"
                                            @change="onToggle(row.route, $event)"
                                        />
                                        <span>{{ t("stacks.balancing.actions.enabled") }}</span>
                                        <BaseSpinner v-if="isSaving(row.route.id)" size="sm" />
                                    </label>
                                    <BaseButton
                                        size="sm"
                                        variant="secondary"
                                        icon="edit"
                                        :disabled="isSaving(row.route.id)"
                                        :data-cy="'gateway-edit-' + row.name"
                                        @click="openEdit(row)"
                                    >
                                        {{ t("stacks.balancing.actions.edit") }}
                                    </BaseButton>
                                    <BaseButton
                                        size="sm"
                                        variant="danger"
                                        icon="trash"
                                        :disabled="isSaving(row.route.id)"
                                        :data-cy="'gateway-delete-' + row.name"
                                        @click="onDelete(row.route)"
                                    >
                                        {{ t("stacks.balancing.actions.delete") }}
                                    </BaseButton>
                                </template>
                                <BaseButton
                                    v-else
                                    size="sm"
                                    variant="primary"
                                    icon="play"
                                    :data-cy="'gateway-balance-' + row.name"
                                    @click="openCreate(row)"
                                >
                                    {{ t("stacks.balancing.actions.balance") }}
                                </BaseButton>
                            </div>
                        </header>
                        <p class="gw-ports">
                            <span class="label">{{ t("stacks.balancing.services.containerPorts") }}</span>
                            <span class="mono">{{ formatPorts(row.containerPorts) }}</span>
                        </p>
                        <template v-if="row.route">
                            <dl class="gw-route-facts">
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.ingress") }}</dt>
                                    <dd class="mono">{{ ingressLabel(row.route) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.targetPort") }}</dt>
                                    <dd class="mono">{{ row.route.targetPort }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.healthPath") }}</dt>
                                    <dd class="mono">{{ row.route.healthPath }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.algorithm") }}</dt>
                                    <dd>{{ algorithmLabel(row.route.algorithm) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.tlsMode") }}</dt>
                                    <dd>{{ tlsLabel(row.route.tlsMode) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.applied") }}</dt>
                                    <dd>
                                        <BaseBadge :tone="row.route.applied ? 'ok' : 'warn'" dot>
                                            {{
                                                row.route.applied
                                                    ? t("stacks.balancing.services.applied")
                                                    : t("stacks.balancing.services.notApplied")
                                            }}
                                        </BaseBadge>
                                    </dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.participants.entry") }}</dt>
                                    <dd>{{ t(routeEntryKey(row.route)) }}</dd>
                                </div>
                            </dl>
                            <p v-if="row.route.error" class="gw-route-error" role="alert">
                                <Icon name="alert" :size="14" />
                                <span>{{ row.route.error }}</span>
                            </p>
                            <div class="gw-targets-block">
                                <span class="label">{{ t("stacks.balancing.services.targets") }}</span>
                                <p v-if="row.route.targets.length === 0" class="gw-targets-empty">
                                    {{ t("stacks.balancing.services.noTargets") }}
                                </p>
                                <ul v-else class="gw-targets">
                                    <li
                                        v-for="target in row.route.targets"
                                        :key="target.containerId + '|' + target.address + '|' + target.port"
                                        class="gw-target"
                                    >
                                        <span class="gw-target-main">
                                            <BaseBadge :tone="healthTone(target.health)" dot>{{ healthLabel(target.health) }}</BaseBadge>
                                            <span class="gw-target-address mono" :title="target.containerName + ' · ' + target.network">{{
                                                target.address
                                            }}</span>
                                            <span class="gw-target-name">{{ target.containerName }}</span>
                                        </span>
                                        <span v-if="hasCount(target.requests) || hasCount(target.fails)" class="gw-target-stats mono">
                                            <span v-if="hasCount(target.requests)">
                                                {{ t("stacks.balancing.services.requests") }}: {{ target.requests }}
                                            </span>
                                            <span v-if="hasCount(target.fails)">
                                                {{ t("stacks.balancing.services.fails") }}: {{ target.fails }}
                                            </span>
                                        </span>
                                    </li>
                                </ul>
                            </div>
                            <div v-if="routeWarnings(row.route).length > 0" class="gw-route-warnings" data-cy="gateway-route-warnings">
                                <p v-for="warning in routeWarnings(row.route)" :key="warning.key" class="gw-route-warning" role="status">
                                    <Icon name="alert" :size="13" />
                                    <span>{{ warning.text }}</span>
                                </p>
                            </div>
                            <GatewayRouteParticipants :participants="row.route.participants" />
                        </template>
                        <div
                            v-if="!row.route && joinableAnnouncementsFor(row).length > 0"
                            class="gw-joinable"
                            data-cy="gateway-joinable-announcements"
                        >
                            <p
                                v-for="remote in joinableAnnouncementsFor(row)"
                                :key="remote.id + '|' + remote.peerNodeId"
                                class="gw-joinable-row"
                            >
                                <span class="gw-joinable-text">
                                    {{ t("gateway.shared.availableFrom", { peer: remote.peerName }) }}
                                </span>
                                <BaseButton
                                    size="sm"
                                    variant="primary"
                                    icon="link"
                                    :data-cy="'gateway-join-' + row.name + '-' + remote.id"
                                    @click="openJoin(row, remote)"
                                >
                                    {{ t("gateway.shared.join") }}
                                </BaseButton>
                            </p>
                        </div>
                    </article>
                </div>
            </BaseCard>

            <GatewayRouteModal
                v-if="routeModal"
                :open="true"
                :stack-name="stack.name"
                :endpoint="endpoint"
                :service="routeModal.service"
                :existing-route="routeModal.route"
                :status="status"
                @saved="onRouteSaved"
                @close="routeModal = null"
            />

            <GatewayJoinRouteModal
                v-if="joinModal"
                :open="true"
                :remote="joinModal.remote"
                :stack="stack.name"
                :service="joinModal.service"
                :endpoint="endpoint"
                @saved="onJoinSaved"
                @close="joinModal = null"
            />
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type {
    GatewayAlgorithm,
    GatewayOverview,
    GatewayRemoteRoute,
    GatewayRoute,
    GatewayRouteStatus,
    GatewayServicePorts,
    GatewayStackStatus,
    GatewayStatus,
    GatewayTargetHealth,
    GatewayTlsMode,
} from "../../../../common/gateway";
import GatewayJoinRouteModal from "../gateway/GatewayJoinRouteModal.vue";
import GatewayRouteParticipants from "../gateway/GatewayRouteParticipants.vue";
import { deleteGatewayRoute, getGatewayOverview, getGatewayStatus, saveGatewayRoute } from "../../lib/gateway";
import { gatewayWarningsForRoute, summarizeGatewayRouteParticipants } from "../../lib/gateway-admin";
import { translateMessage, useI18n } from "../../lib/i18n";
import type { BaseRes, StackInfo } from "../../lib/types";
import { confirm } from "../../stores/confirm";
import { session } from "../../stores/session";
import { toastError, toastSuccess } from "../../stores/toasts";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import GatewayRouteModal from "./GatewayRouteModal.vue";

type Tone = "neutral" | "ok" | "warn" | "err" | "accent";

interface ServiceRow {
    name: string;
    containerPorts: number[];
    route: GatewayRouteStatus | null;
}

interface GatewayFact {
    key: string;
    label: string;
    value: string;
}

interface RouteWarning {
    key: string;
    text: string;
}

const props = defineProps<{ stack: StackInfo; endpoint: string }>();
const { t } = useI18n();

const POLL_INTERVAL_MS = 10_000;

const status = ref<GatewayStatus | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const fetchError = ref("");
const savingIds = ref<string[]>([]);
const routeModal = ref<{ service: GatewayServicePorts; route: GatewayRoute | null } | null>(null);
const joinModal = ref<{ remote: GatewayRemoteRoute; service: string } | null>(null);
const overview = ref<GatewayOverview | null>(null);
const canReadOverview = computed(() => session.role === "admin");

let alive = true;
let requestSeq = 0;
let pollTimer: ReturnType<typeof setInterval> | undefined;

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function loadOverview(): Promise<void> {
    if (!alive || !canReadOverview.value) {
        return;
    }
    const res = await getGatewayOverview();
    if (!alive) {
        return;
    }
    if (res.ok && res.overview) {
        overview.value = res.overview;
    }
}

async function loadStatus(manual = false): Promise<void> {
    const seq = ++requestSeq;
    if (!status.value) {
        loading.value = true;
    }
    if (manual) {
        refreshing.value = true;
    }
    const res = await getGatewayStatus(props.stack.name, props.endpoint);
    if (!alive || seq !== requestSeq) {
        return;
    }
    loading.value = false;
    refreshing.value = false;
    if (res.ok && res.status) {
        status.value = res.status;
        fetchError.value = "";
        void loadOverview();
        return;
    }
    fetchError.value = message(res, "stacks.balancing.errors.load");
}

function refresh(): void {
    void loadStatus(true);
}

function startPolling(): void {
    if (pollTimer !== undefined) {
        return;
    }
    pollTimer = setInterval(() => {
        if (alive) {
            void loadStatus();
        }
    }, POLL_INTERVAL_MS);
}

function stopPolling(): void {
    if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
    }
}

const gateway = computed<GatewayStackStatus | null>(() => status.value?.gateway ?? null);

const gatewayTone = computed<Tone>(() => {
    const current = gateway.value;
    if (!current) {
        return "neutral";
    }
    return current.running ? "ok" : current.present ? "warn" : "neutral";
});

const gatewayLabel = computed(() => {
    const current = gateway.value;
    if (!current) {
        return "";
    }
    if (current.running) {
        return t("stacks.balancing.gateway.running");
    }
    return current.present ? t("stacks.balancing.gateway.stopped") : t("stacks.balancing.gateway.notCreated");
});

const gatewayFacts = computed<GatewayFact[]>(() => {
    const current = gateway.value;
    if (!current) {
        return [];
    }
    return [
        { key: "image", label: t("stacks.balancing.gateway.image"), value: current.image ?? "—" },
        {
            key: "httpPort",
            label: t("stacks.balancing.gateway.httpPort"),
            value: current.httpPort === null ? "—" : String(current.httpPort),
        },
        {
            key: "httpsPort",
            label: t("stacks.balancing.gateway.httpsPort"),
            value: current.httpsPort === null ? "—" : String(current.httpsPort),
        },
        {
            key: "portPool",
            label: t("stacks.balancing.gateway.portPool"),
            value: current.portPool.length === 0 ? t("stacks.balancing.gateway.portPoolEmpty") : current.portPool.join(", "),
        },
        { key: "version", label: t("stacks.balancing.gateway.version"), value: current.version ?? "—" },
    ];
});

const serviceRows = computed<ServiceRow[]>(() => {
    const current = status.value;
    if (!current) {
        return [];
    }
    const routesByService = new Map(current.routes.map((route) => [route.service, route] as const));
    const rows: ServiceRow[] = current.services.map((service) => ({
        name: service.service,
        containerPorts: Array.isArray(service.containerPorts) ? service.containerPorts : [],
        route: routesByService.get(service.service) ?? null,
    }));
    const known = new Set(rows.map((row) => row.name));
    for (const route of current.routes) {
        if (!known.has(route.service)) {
            rows.push({ name: route.service, containerPorts: [], route });
            known.add(route.service);
        }
    }
    return rows;
});

function formatPorts(ports: readonly number[]): string {
    return ports.length > 0 ? ports.join(", ") : "—";
}

function routeLabel(route: GatewayRoute | null): string {
    if (!route) {
        return t("stacks.balancing.services.notBalanced");
    }
    return route.enabled ? t("stacks.balancing.services.active") : t("stacks.balancing.services.disabled");
}

function routeTone(route: GatewayRoute | null): Tone {
    if (!route) {
        return "neutral";
    }
    return route.enabled ? "ok" : "warn";
}

function ingressLabel(route: GatewayRoute): string {
    if (route.ingressMode === "port") {
        return t("stacks.balancing.services.port", { port: route.listenPort === null ? "—" : route.listenPort });
    }
    const hostnames = route.hostnames.filter((hostname) => hostname.length > 0);
    return hostnames.length > 0 ? hostnames.join(", ") : "—";
}

function algorithmLabel(algorithm: GatewayAlgorithm): string {
    return algorithm === "round_robin"
        ? t("stacks.balancing.options.algorithmRoundRobin")
        : t("stacks.balancing.options.algorithmLeastConn");
}

function tlsLabel(mode: GatewayTlsMode): string {
    switch (mode) {
        case "external":
            return t("stacks.balancing.options.tlsExternal");
        case "acme":
            return t("stacks.balancing.options.tlsAcme");
        case "none":
            return t("stacks.balancing.options.tlsNone");
        default:
            return mode;
    }
}

function healthLabel(health: GatewayTargetHealth): string {
    switch (health) {
        case "healthy":
            return t("stacks.balancing.health.healthy");
        case "unhealthy":
            return t("stacks.balancing.health.unhealthy");
        default:
            return t("stacks.balancing.health.unknown");
    }
}

function healthTone(health: GatewayTargetHealth): Tone {
    if (health === "healthy") {
        return "ok";
    }
    if (health === "unhealthy") {
        return "err";
    }
    return "neutral";
}

function hasCount(value: number | null | undefined): boolean {
    return typeof value === "number" && Number.isFinite(value);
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

function applyStatus(next?: GatewayStatus): void {
    if (next) {
        status.value = next;
        fetchError.value = "";
    }
    // Always re-read after a mutation so target counters and applied flags stay fresh.
    void loadStatus();
}

function openCreate(row: ServiceRow): void {
    routeModal.value = {
        service: { service: row.name, containerPorts: [...row.containerPorts] },
        route: null,
    };
}

function openEdit(row: ServiceRow): void {
    if (!row.route) {
        return;
    }
    routeModal.value = {
        service: { service: row.name, containerPorts: [...row.containerPorts] },
        route: row.route,
    };
}

function onRouteSaved(next?: GatewayStatus): void {
    applyStatus(next);
}

const joinableAnnouncements = computed<Record<string, GatewayRemoteRoute[]>>(() => {
    const byService: Record<string, GatewayRemoteRoute[]> = {};
    if (!canReadOverview.value) {
        return byService;
    }
    for (const remote of overview.value?.remoteRoutes ?? []) {
        if (!remote.joinable || remote.stack !== props.stack.name || !remote.service) {
            continue;
        }
        const existing = byService[remote.service];
        if (existing) {
            existing.push(remote);
        } else {
            byService[remote.service] = [remote];
        }
    }
    return byService;
});

function joinableAnnouncementsFor(row: ServiceRow): GatewayRemoteRoute[] {
    return joinableAnnouncements.value[row.name] ?? [];
}

function openJoin(row: ServiceRow, remote: GatewayRemoteRoute): void {
    joinModal.value = { remote, service: row.name };
}

function onJoinSaved(result: { status?: GatewayStatus }): void {
    joinModal.value = null;
    applyStatus(result.status);
    void loadOverview();
}

function routeEntryKey(route: GatewayRouteStatus): string {
    const shared = (route.participants ?? []).some((participant) => !participant.isLocal && participant.weight > 0);
    return shared ? "gateway.participants.entryShared" : "gateway.participants.entryLocal";
}

function routeWarnings(route: GatewayRouteStatus): RouteWarning[] {
    const warnings: RouteWarning[] = [];
    for (const participant of summarizeGatewayRouteParticipants(route.participants)) {
        if (participant.warningKey) {
            warnings.push({
                key: participant.warningKey + ":" + participant.nodeId,
                text: t(participant.warningKey, participant.warningParams),
            });
        }
    }
    for (const warning of gatewayWarningsForRoute(overview.value?.warnings, route)) {
        const text = warning.message || t(warning.titleKey);
        if (text && !warnings.some((existing) => existing.text === text)) {
            warnings.push({
                key: warning.code + ":" + (warning.peerNodeId ?? "") + ":" + (warning.routeId ?? ""),
                text,
            });
        }
    }
    return warnings;
}

async function onToggle(route: GatewayRouteStatus, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const enabled = input.checked;
    if (isSaving(route.id)) {
        input.checked = route.enabled;
        return;
    }
    startSaving(route.id);
    const res = await saveGatewayRoute(props.stack.name, { id: route.id, enabled }, props.endpoint);
    stopSaving(route.id);
    if (!alive) {
        return;
    }
    if (res.ok) {
        toastSuccess(t(enabled ? "stacks.balancing.toasts.enabled" : "stacks.balancing.toasts.disabled"));
        applyStatus(res.status);
        return;
    }
    input.checked = route.enabled;
    toastError(message(res, "stacks.balancing.errors.toggle"));
}

async function onDelete(route: GatewayRouteStatus): Promise<void> {
    if (isSaving(route.id)) {
        return;
    }
    const confirmed = await confirm({
        title: t("stacks.balancing.confirm.deleteTitle"),
        message: t("stacks.balancing.confirm.deleteBody", { service: route.service }),
        confirmLabel: t("stacks.balancing.actions.delete"),
        cancelLabel: t("stacks.balancing.actions.cancel"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    startSaving(route.id);
    const res = await deleteGatewayRoute(props.stack.name, route.id, props.endpoint);
    stopSaving(route.id);
    if (!alive) {
        return;
    }
    if (res.ok) {
        toastSuccess(t("stacks.balancing.toasts.deleted"));
        applyStatus(res.status);
        return;
    }
    toastError(message(res, "stacks.balancing.errors.delete"));
}

watch(
    () => [props.stack.name, props.endpoint] as const,
    (next, previous) => {
        if (previous && next[0] === previous[0] && next[1] === previous[1]) {
            return;
        }
        requestSeq += 1;
        status.value = null;
        loading.value = true;
        fetchError.value = "";
        savingIds.value = [];
        routeModal.value = null;
        joinModal.value = null;
        overview.value = null;
        void loadStatus();
    },
);

watch(
    () => session.role,
    (role) => {
        if (role === "admin") {
            void loadOverview();
        } else {
            overview.value = null;
        }
    },
);

onMounted(() => {
    alive = true;
    void loadStatus();
    startPolling();
});

onBeforeUnmount(() => {
    alive = false;
    requestSeq += 1;
    stopPolling();
});
</script>

<style scoped>
.gateway-view {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.gw-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-heading {
    min-width: 0;
}

.gw-title {
    margin: 0;
}

.gw-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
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

.gw-services {
    display: flex;
    flex-direction: column;
    margin-top: 8px;
}

.gw-service {
    padding: 12px 0;
    border-top: 1px solid var(--line-soft);
    min-width: 0;
}

.gw-service:first-child {
    border-top: 0;
    padding-top: 4px;
}

.gw-service:last-child {
    padding-bottom: 0;
}

.gw-service-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-service-title {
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

.gw-service-name {
    color: var(--ink);
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-service-actions {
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

.gw-ports {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
    margin: 8px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-ports .mono {
    color: var(--ink);
    overflow-wrap: anywhere;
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

.gw-route-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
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

.gw-route-warnings {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 10px;
}

.gw-route-warning {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-joinable {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 10px;
}

.gw-joinable-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--accent-line);
    border-radius: var(--radius-panel);
    background: var(--accent-soft);
    font-size: 11.5px;
    line-height: 1.4;
}

.gw-joinable-text {
    color: var(--ink);
    overflow-wrap: anywhere;
}

@media (max-width: 767px) {
    .gw-service-actions {
        width: 100%;
    }
}
</style>
