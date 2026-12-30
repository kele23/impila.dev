<template>
    <div class="sp-view" data-cy="stack-gateway-tab">
        <div class="sp-head">
            <div class="sp-heading">
                <h2 class="section-label sp-title">{{ t("stacks.publications.title") }}</h2>
                <p class="sp-desc">{{ t("stacks.publications.description") }}</p>
            </div>
            <div class="sp-head-actions">
                <RouterLink to="/gateway" class="btn btn-secondary" data-cy="stack-publications-manage">
                    {{ t("stacks.publications.manage") }}
                </RouterLink>
                <BaseButton
                    size="sm"
                    variant="secondary"
                    icon="rotate"
                    :loading="refreshing"
                    :disabled="loading || refreshing"
                    data-cy="gateway-refresh"
                    @click="refresh"
                >
                    {{ t("stacks.publications.refresh") }}
                </BaseButton>
            </div>
        </div>

        <div v-if="loading && !status" class="sp-state" role="status" data-cy="gateway-loading">
            <BaseSpinner size="md" :label="t('stacks.publications.loading')" />
            <p>{{ t("stacks.publications.loading") }}</p>
        </div>
        <BaseCard v-else-if="!status" padding="md">
            <BaseEmptyState icon="alert" :title="t('stacks.publications.loadError')" :description="fetchError">
                <template #action>
                    <BaseButton variant="secondary" icon="rotate" :loading="refreshing" data-cy="gateway-retry" @click="refresh">
                        {{ t("stacks.publications.refresh") }}
                    </BaseButton>
                </template>
            </BaseEmptyState>
        </BaseCard>
        <template v-else>
            <p v-if="fetchError" class="sp-alert" role="alert" data-cy="gateway-load-error">
                <Icon name="alert" :size="15" />
                <span class="sp-alert-text">{{ fetchError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :loading="refreshing" @click="refresh">
                    {{ t("stacks.publications.refresh") }}
                </BaseButton>
            </p>
            <p v-if="status.error" class="sp-alert" role="alert" data-cy="gateway-error">
                <Icon name="alert" :size="15" />
                <span class="sp-alert-text">{{ status.error }}</span>
            </p>

            <BaseCard padding="md">
                <div class="sp-card-head">
                    <h3 class="section-label sp-card-title">{{ t("stacks.publications.services") }}</h3>
                    <span class="sp-card-hint">{{ t("stacks.publications.readOnlyHint") }}</span>
                </div>
                <BaseEmptyState
                    v-if="serviceRows.length === 0"
                    icon="boxes"
                    :title="t('stacks.publications.noServices')"
                    :description="t('stacks.publications.noServicesHint')"
                />
                <div v-else class="sp-services">
                    <article
                        v-for="row in serviceRows"
                        :key="row.name"
                        class="sp-service"
                        :data-cy="'stack-publication-service-' + row.name"
                    >
                        <header class="sp-service-head">
                            <div class="sp-service-title">
                                <span class="svc-ico"><Icon name="boxes" :size="15" /></span>
                                <span class="sp-service-name">{{ row.name }}</span>
                                <BaseBadge :tone="row.tone" dot>{{ row.label }}</BaseBadge>
                            </div>
                            <span v-if="row.containerPorts.length > 0" class="sp-ports">
                                {{ t("stacks.publications.containerPorts") }}
                                <span class="mono">{{ row.containerPorts.join(", ") }}</span>
                            </span>
                        </header>

                        <ul v-if="row.publications.length > 0" class="sp-pubs">
                            <li v-for="pub in row.publications" :key="pub.id" class="sp-pub">
                                <div class="sp-pub-head">
                                    <span class="sp-pub-address mono">{{ pub.address }}</span>
                                    <BaseBadge :tone="pub.tone" dot>{{ pub.statusLabel }}</BaseBadge>
                                    <BaseBadge tone="neutral">{{ pub.tlsLabel }}</BaseBadge>
                                </div>
                                <p class="sp-pub-flow">
                                    <span class="label">{{ t("stacks.publications.entry") }}</span>
                                    <span>{{ pub.entryLabel }}</span>
                                    <span class="sp-arrow" aria-hidden="true">→</span>
                                    <span class="label">{{ t("stacks.publications.backend") }}</span>
                                    <span>{{ pub.backendLabel }}</span>
                                </p>
                                <p class="sp-pub-meta">
                                    <span>{{ t("stacks.publications.targets") }}: {{ pub.targetLabel }}</span>
                                    <span v-if="pub.healthPath"
                                        >· {{ t("stacks.balancing.services.healthPath") }}
                                        <span class="mono">{{ pub.healthPath }}</span></span
                                    >
                                </p>
                                <p v-if="pub.error" class="sp-pub-error" role="alert">
                                    <Icon name="alert" :size="13" />
                                    <span>{{ pub.error }}</span>
                                </p>
                                <p v-if="pub.note" class="sp-pub-note">{{ pub.note }}</p>
                            </li>
                        </ul>
                        <p v-else class="sp-empty">{{ t("stacks.publications.noPublications") }}</p>
                    </article>
                </div>
            </BaseCard>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import type { GatewayAlgorithm, GatewayRouteStatus, GatewayStatus, GatewayTargetHealth, GatewayTlsMode } from "../../../../common/gateway";
import { getGatewayStatus } from "../../lib/gateway";
import { translateMessage, useI18n } from "../../lib/i18n";
import type { BaseRes, StackInfo } from "../../lib/types";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

type Tone = "neutral" | "ok" | "warn" | "err" | "accent";

interface PublicationView {
    id: string;
    address: string;
    statusLabel: string;
    tone: Tone;
    tlsLabel: string;
    entryLabel: string;
    backendLabel: string;
    targetLabel: string;
    healthPath: string;
    error: string | null;
    note: string | null;
    published: boolean;
    enabled: boolean;
}

interface ServiceRow {
    name: string;
    containerPorts: number[];
    label: string;
    tone: Tone;
    publications: PublicationView[];
}

const props = defineProps<{ stack: StackInfo; endpoint: string }>();
const { t } = useI18n();

const POLL_INTERVAL_MS = 10_000;
const status = ref<GatewayStatus | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const fetchError = ref("");
let alive = true;
let requestSeq = 0;
let pollTimer: ReturnType<typeof setInterval> | undefined;

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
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
        return;
    }
    fetchError.value = message(res, "stacks.publications.loadError");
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

function tlsLabel(mode: GatewayTlsMode): string {
    switch (mode) {
        case "external":
            return t("stacks.balancing.options.tlsExternal");
        case "acme":
            return t("stacks.balancing.options.tlsAcme");
        case "static":
            return t("stacks.balancing.options.tlsStatic");
        case "none":
            return t("stacks.balancing.options.tlsNone");
        default:
            return mode;
    }
}

function algorithmLabel(algorithm: GatewayAlgorithm): string {
    return algorithm === "round_robin"
        ? t("stacks.balancing.options.algorithmRoundRobin")
        : t("stacks.balancing.options.algorithmLeastConn");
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

function addressOf(route: GatewayRouteStatus): string {
    if (route.ingressMode === "port") {
        return route.listenPort === null ? "—" : ":" + route.listenPort;
    }
    return route.hostnames.length > 0 ? route.hostnames.join(", ") : "—";
}

function targetLabel(route: GatewayRouteStatus): string {
    const count = route.targets.length;
    if (count === 0) {
        return t("stacks.publications.targetsNone");
    }
    if (!route.healthChecks) {
        return String(count);
    }
    const known = route.targets.filter((target) => target.health !== "unknown");
    if (known.length === 0) {
        return String(count);
    }
    const healthy = route.targets.filter((target) => target.health === "healthy").length;
    return t("stacks.publications.targetsCount", { count, healthy, total: route.targets.length });
}

function localNodeName(route: GatewayRouteStatus): string {
    const local = (route.participants ?? []).find((participant) => participant.isLocal);
    return local?.name || t("nodes.local");
}

function buildPublication(route: GatewayRouteStatus): PublicationView {
    const localName = localNodeName(route);
    const participants = route.participants ?? [];
    let entryNodes: string[] = [];
    if (route.role === "local") {
        entryNodes = [localName];
        for (const participant of participants) {
            if (!participant.isLocal && participant.role === "local" && participant.weight > 0) {
                entryNodes.push(participant.name || participant.nodeId);
            }
        }
    } else if (route.role === "backend") {
        entryNodes = participants
            .filter((participant) => !participant.isLocal && participant.role === "entry")
            .map((participant) => participant.name || participant.nodeId);
    } else {
        entryNodes = [localName];
    }
    entryNodes = Array.from(new Set(entryNodes));
    const backendLabel = localName;
    const hasEntry = entryNodes.length > 0;
    let label = t("stacks.balancing.services.active");
    let tone: Tone = "ok";
    if (!route.enabled) {
        label = t("stacks.publications.disabled");
        tone = "warn";
    } else if (route.error) {
        label = t("stacks.publications.error");
        tone = "err";
    } else if (!route.applied) {
        label = t("stacks.balancing.services.notApplied");
        tone = "warn";
    } else if (route.role === "backend" && !hasEntry) {
        label = t("stacks.publications.notPublished");
        tone = "neutral";
    }
    const published = route.enabled && hasEntry && !route.error;
    return {
        id: route.id,
        address: addressOf(route),
        statusLabel: label,
        tone,
        tlsLabel: tlsLabel(route.tlsMode),
        entryLabel: hasEntry ? entryNodes.join(", ") : "—",
        backendLabel,
        targetLabel: targetLabel(route),
        healthPath: route.healthChecks ? route.healthPath : "",
        error: route.error,
        note:
            route.role === "backend" && !hasEntry
                ? t("stacks.publications.backendOnlyNote")
                : route.healthChecks
                  ? null
                  : t("stacks.publications.healthDisabledNote"),
        published,
        enabled: route.enabled,
    };
}

const serviceRows = computed<ServiceRow[]>(() => {
    const current = status.value;
    if (!current) {
        return [];
    }
    const routes = current.routes.filter((route) => route.kind === "stack");
    const byService = new Map<string, GatewayRouteStatus[]>();
    for (const route of routes) {
        const list = byService.get(route.service);
        if (list) {
            list.push(route);
        } else {
            byService.set(route.service, [route]);
        }
    }
    const names = new Set<string>(current.services.map((service) => service.service));
    for (const route of routes) {
        names.add(route.service);
    }
    return Array.from(names)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => {
            const service = current.services.find((item) => item.service === name);
            const publications = (byService.get(name) ?? []).map(buildPublication);
            const published = publications.some((pub) => pub.published);
            const anyEnabled = publications.some((pub) => pub.enabled);
            return {
                name,
                containerPorts: service?.containerPorts ?? [],
                label: published
                    ? t("stacks.publications.published")
                    : anyEnabled && publications.length > 0
                      ? t("stacks.publications.notPublished")
                      : publications.length > 0
                        ? t("stacks.publications.disabled")
                        : t("stacks.publications.notPublished"),
                tone: published ? "ok" : publications.length > 0 ? "warn" : "neutral",
                publications,
            };
        });
});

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
.sp-view {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.sp-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.sp-heading {
    min-width: 0;
}

.sp-title {
    margin: 0;
}

.sp-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.sp-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.sp-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 32px 16px;
    color: var(--muted);
    font-size: 12px;
}

.sp-state p {
    margin: 0;
}

.sp-alert {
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

.sp-alert-text {
    flex: 1;
    min-width: 140px;
}

.sp-card-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.sp-card-title {
    margin: 0;
}

.sp-card-hint {
    color: var(--muted);
    font-size: 11.5px;
}

.sp-services {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.sp-service {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
}

.sp-service-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.sp-service-title {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex-wrap: wrap;
}

.svc-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 1px solid var(--line);
    border-radius: 7px;
    color: var(--muted);
    flex: none;
}

.sp-service-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.sp-ports {
    color: var(--muted);
    font-size: 11.5px;
}

.sp-pubs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.sp-pub {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface-2, transparent);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
}

.sp-pub-head {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
}

.sp-pub-address {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.sp-pub-flow {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    color: var(--ink);
    font-size: 12px;
}

.sp-pub-flow .label {
    font-size: 10px;
    letter-spacing: 0.05em;
}

.sp-arrow {
    color: var(--muted);
}

.sp-pub-meta {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
}

.sp-pub-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin: 0;
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.4;
}

.sp-pub-note {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
}

.sp-empty {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
}
</style>
