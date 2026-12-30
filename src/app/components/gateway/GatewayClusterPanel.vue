<template>
    <div class="gcp" data-cy="gateway-cluster-panel">
        <BaseCard v-if="showNodes" padding="md" data-cy="gateway-nodes">
            <div class="gw-card-head">
                <div class="gw-card-heading">
                    <h2 class="section-label gw-card-title">{{ t("gateway.nodes.title") }}</h2>
                    <p class="gw-desc">{{ t("gateway.nodes.description") }}</p>
                </div>
            </div>
            <div class="gcp-nodes">
                <article
                    v-for="node in nodeCards"
                    :key="node.endpoint"
                    class="gcp-node"
                    :class="{ 'is-local': node.isLocal }"
                    :data-cy="'gateway-node-' + (node.endpoint || 'local')"
                >
                    <header class="gcp-node-head">
                        <span class="gcp-node-name">{{ node.name }}</span>
                        <BaseBadge v-if="node.isLocal" tone="accent">{{ t("gateway.nodes.thisNode") }}</BaseBadge>
                        <BaseBadge :tone="node.tone" dot>{{ node.stateLabel }}</BaseBadge>
                    </header>
                    <dl class="gcp-node-facts">
                        <div class="gcp-node-fact">
                            <dt class="label">{{ t("gateway.nodes.httpPort") }}</dt>
                            <dd class="mono">{{ node.httpPort === null ? "—" : node.httpPort }}</dd>
                        </div>
                        <div class="gcp-node-fact">
                            <dt class="label">{{ t("gateway.nodes.httpsPort") }}</dt>
                            <dd class="mono">{{ node.httpsPort === null ? "—" : node.httpsPort }}</dd>
                        </div>
                        <div class="gcp-node-fact">
                            <dt class="label">{{ t("gateway.nodes.routes") }}</dt>
                            <dd class="mono">{{ node.routeCount }}</dd>
                        </div>
                        <div class="gcp-node-fact">
                            <dt class="label">{{ t("gateway.nodes.version") }}</dt>
                            <dd class="mono" :title="node.version ?? ''">{{ node.version ?? "—" }}</dd>
                        </div>
                    </dl>
                    <p v-if="node.error" class="gcp-node-error" role="alert">
                        <Icon name="alert" :size="13" />
                        <span>{{ node.error }}</span>
                    </p>
                    <ul v-if="node.peers.length > 0" class="gcp-node-peers">
                        <li v-for="peer in node.peers" :key="peer.nodeId" class="gcp-node-peer">
                            <span class="gcp-peer-name">{{ peer.name }}</span>
                            <BaseBadge :tone="peer.tone" dot>{{ peer.label }}</BaseBadge>
                        </li>
                    </ul>
                    <p v-else-if="node.dataPlaneUnavailable" class="gcp-node-muted">{{ t("gateway.nodes.dataPlaneUnavailable") }}</p>
                </article>
            </div>
        </BaseCard>

        <BaseCard v-if="showPublications" padding="md" data-cy="gateway-publications">
            <div class="gw-card-head gcp-pub-head">
                <div class="gw-card-heading">
                    <h2 class="section-label gw-card-title">{{ t("gateway.publications.title") }}</h2>
                    <p class="gw-desc">{{ t("gateway.publications.description") }}</p>
                </div>
                <div class="gcp-toolbar">
                    <BaseButton variant="primary" icon="plus" data-cy="gateway-publish-open" @click="emit('publish')">
                        {{ t("gateway.publications.publishService") }}
                    </BaseButton>
                    <BaseButton variant="secondary" icon="plus" data-cy="gateway-custom-open" @click="emit('custom')">
                        {{ t("gateway.publications.addCustomUpstream") }}
                    </BaseButton>
                </div>
            </div>
            <p v-if="adminNodeName" class="gw-desc gcp-custom-hint">
                {{ t("gateway.publications.customNodeHint", { node: adminNodeName }) }}
            </p>
            <BaseEmptyState
                v-if="publicationViews.length === 0"
                icon="boxes"
                :title="t('gateway.publications.empty')"
                :description="t('gateway.publications.emptyHint')"
            />
            <div v-else class="gcp-pubs">
                <article v-for="pub in publicationViews" :key="pub.id" class="gcp-pub" :data-cy="'gateway-publication-' + pub.id">
                    <header class="gcp-pub-head">
                        <div class="gcp-pub-title">
                            <span class="gcp-pub-address mono">{{ pub.address }}</span>
                            <BaseBadge :tone="pub.tone" dot>{{ pub.stateLabel }}</BaseBadge>
                            <BaseBadge tone="neutral">{{ pub.tlsLabel }}</BaseBadge>
                            <BaseBadge v-if="pub.kind === 'endpoint'" tone="neutral">
                                {{ t("gateway.publications.custom") }}
                            </BaseBadge>
                        </div>
                    </header>

                    <div class="gcp-flow">
                        <div class="gcp-flow-box">
                            <span class="label">{{ t("gateway.publications.entry") }}</span>
                            <strong class="gcp-flow-value">{{ pub.entryLabel }}</strong>
                        </div>
                        <span class="gcp-flow-arrow" aria-hidden="true">→</span>
                        <div class="gcp-flow-box">
                            <span class="label">{{ t("gateway.publications.route") }}</span>
                            <strong class="gcp-flow-value">{{ pub.routeLabel }}</strong>
                            <span v-if="pub.kind === 'stack'" class="gcp-flow-sub">
                                {{ t("gateway.publications.algorithm") }}: {{ pub.algorithmLabel }}
                            </span>
                        </div>
                        <span class="gcp-flow-arrow" aria-hidden="true">→</span>
                        <div class="gcp-flow-box">
                            <span class="label">{{ t("gateway.publications.backend") }}</span>
                            <strong class="gcp-flow-value">{{ pub.backendLabel }}</strong>
                            <span class="gcp-flow-sub">{{ pub.targetsLabel }}</span>
                        </div>
                    </div>

                    <p v-if="pub.error" class="gcp-pub-error" role="alert">
                        <Icon name="alert" :size="13" />
                        <span>{{ pub.error }}</span>
                    </p>
                    <p v-if="pub.note" class="gcp-pub-note">{{ pub.note }}</p>

                    <div v-if="pub.targets.length > 0" class="gcp-pub-targets">
                        <span class="label">{{ t("gateway.publications.targets") }}</span>
                        <ul class="gcp-targets">
                            <li
                                v-for="(item, index) in pub.targets"
                                :key="item.endpoint + '|' + item.target.address + '|' + index"
                                class="gcp-target"
                            >
                                <BaseBadge :tone="pub.healthChecks ? healthTone(item.target.health) : 'neutral'" dot>
                                    {{ pub.healthChecks ? healthLabel(item.target.health) : t("gateway.publications.healthOff") }}
                                </BaseBadge>
                                <span class="mono">{{ item.target.address }}</span>
                                <span v-if="item.target.containerName" class="gcp-target-name">
                                    {{ item.target.containerName }}
                                </span>
                                <span class="gcp-target-node">{{ item.nodeName }}</span>
                            </li>
                        </ul>
                    </div>

                    <footer class="gcp-pub-actions">
                        <label class="gcp-toggle" :title="t('gateway.publications.actions.toggle', { name: pub.address })">
                            <input
                                type="checkbox"
                                :checked="pub.enabled"
                                :disabled="busyIds.includes(pub.id)"
                                :aria-label="t('gateway.publications.actions.toggle', { name: pub.address })"
                                :data-cy="'gateway-publication-enabled-' + pub.id"
                                @change="onToggle(pub, $event)"
                            />
                            <span>{{ t("gateway.publications.enabled") }}</span>
                            <BaseSpinner v-if="busyIds.includes(pub.id)" size="sm" />
                        </label>
                        <div class="gcp-pub-buttons">
                            <BaseButton
                                v-if="pub.canEdit"
                                size="sm"
                                variant="secondary"
                                icon="edit"
                                :disabled="busyIds.includes(pub.id)"
                                :data-cy="'gateway-publication-edit-' + pub.id"
                                @click="emit('edit', pub.raw)"
                            >
                                {{ t("stacks.balancing.actions.edit") }}
                            </BaseButton>
                            <BaseButton
                                size="sm"
                                variant="danger"
                                icon="trash"
                                :disabled="busyIds.includes(pub.id)"
                                :data-cy="'gateway-publication-delete-' + pub.id"
                                @click="emit('delete', pub.raw)"
                            >
                                {{ t("stacks.balancing.actions.delete") }}
                            </BaseButton>
                        </div>
                    </footer>
                </article>
            </div>
        </BaseCard>

        <BaseCard v-if="showCertificates" padding="md" data-cy="gateway-certificates">
            <div class="gw-card-head">
                <div class="gw-card-heading">
                    <h2 class="section-label gw-card-title">{{ t("gateway.certificates.title") }}</h2>
                    <p class="gw-desc">{{ t("gateway.certificates.description") }}</p>
                </div>
            </div>
            <BaseEmptyState
                v-if="certificateViews.length === 0"
                icon="shield"
                :title="t('gateway.certificates.empty')"
                :description="t('gateway.certificates.emptyHint')"
            />
            <div v-else class="gcp-certs">
                <article v-for="certificate in certificateViews" :key="certificate.key" class="gcp-cert">
                    <header class="gcp-cert-head">
                        <span class="gcp-cert-name mono">{{ certificate.hostnamesLabel }}</span>
                        <BaseBadge :tone="certificate.source === 'acme' ? 'ok' : 'neutral'" dot>{{
                            t(certificate.sourceLabelKey)
                        }}</BaseBadge>
                        <BaseBadge v-if="certificate.shared" tone="accent">{{ t("gateway.certificates.shared") }}</BaseBadge>
                        <BaseBadge :tone="certificate.expiryTone">{{ t(certificate.expiryStatusKey) }}</BaseBadge>
                    </header>
                    <dl class="gw-route-facts">
                        <div class="gw-route-fact gw-route-fact-wide">
                            <dt class="label">{{ t("gateway.certificates.facts.issuer") }}</dt>
                            <dd>{{ certificate.issuer }}</dd>
                        </div>
                        <div class="gw-route-fact">
                            <dt class="label">{{ t("gateway.certificates.facts.expiry") }}</dt>
                            <dd class="mono">{{ certificate.expiryLabel }}</dd>
                        </div>
                        <div class="gw-route-fact gw-route-fact-wide">
                            <dt class="label">{{ t("gateway.certificates.facts.holders") }}</dt>
                            <dd>{{ certificate.holderNamesLabel }}</dd>
                        </div>
                    </dl>
                </article>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { GatewayAlgorithm, GatewayTargetHealth, GatewayTlsMode } from "../../../../common/gateway";
import type { GatewayClusterNode, GatewayPublication, GatewayPublicationRoute } from "../../lib/gateway-cluster";
import { mergeGatewayCertificates, publicationEditorRoute } from "../../lib/gateway-cluster";
import { healthTone as clusterHealthTone } from "../../lib/gateway-cluster";
import { mapGatewayCertificates } from "../../lib/gateway-admin";
import { useI18n } from "../../lib/i18n";
import { nodes as nodeStore } from "../../stores/nodes";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

type Tone = "neutral" | "ok" | "warn" | "err" | "accent";

const props = withDefaults(
    defineProps<{
        nodes: GatewayClusterNode[];
        publications: GatewayPublication[];
        adminNodeName?: string;
        busyIds?: string[];
        view?: "all" | "nodes" | "publications" | "certificates";
    }>(),
    { adminNodeName: "", busyIds: () => [], view: "all" },
);
const emit = defineEmits<{
    (e: "publish"): void;
    (e: "custom"): void;
    (e: "edit", pub: GatewayPublication): void;
    (e: "toggle", pub: GatewayPublication, enabled: boolean): void;
    (e: "delete", pub: GatewayPublication): void;
}>();
const { t, locale } = useI18n();

const showNodes = computed(() => props.view === "all" || props.view === "nodes");
const showPublications = computed(() => props.view === "all" || props.view === "publications");
const showCertificates = computed(() => (props.view === "all" && certificateViews.value.length > 0) || props.view === "certificates");

interface NodePeerView {
    nodeId: string;
    name: string;
    label: string;
    tone: Tone;
}

interface NodeCardView {
    endpoint: string;
    name: string;
    isLocal: boolean;
    tone: Tone;
    stateLabel: string;
    httpPort: number | null;
    httpsPort: number | null;
    routeCount: number;
    version: string | null;
    error: string;
    peers: NodePeerView[];
    dataPlaneUnavailable: boolean;
}

interface PublicationView {
    id: string;
    raw: GatewayPublication;
    address: string;
    stateLabel: string;
    tone: Tone;
    tlsLabel: string;
    entryLabel: string;
    routeLabel: string;
    backendLabel: string;
    targetsLabel: string;
    algorithmLabel: string;
    error: string | null;
    note: string | null;
    enabled: boolean;
    canEdit: boolean;
    healthChecks: boolean;
    kind: GatewayPublication["kind"];
    targets: GatewayPublication["targets"];
}

const nodeNameByNodeId = computed<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const node of props.nodes) {
        const nodeId = node.overview?.dataPlane?.nodeId;
        if (nodeId) {
            map[nodeId] = node.name;
        }
        if (node.endpoint) {
            map[node.endpoint] = node.name;
        }
    }
    for (const [id, info] of Object.entries(nodeStore.list)) {
        map[id] = info.name || id;
    }
    return map;
});

const nodeCards = computed<NodeCardView[]>(() =>
    props.nodes.map((node) => {
        const gateway = node.overview?.gateway ?? null;
        const settings = node.overview?.settings ?? null;
        let tone: Tone = "neutral";
        let stateLabel = t("gateway.nodes.notCreated");
        if (!node.online) {
            tone = "neutral";
            stateLabel = t("gateway.nodes.offline");
        } else if (node.error) {
            tone = "err";
            stateLabel = t("gateway.nodes.unavailable");
        } else if (settings?.enabled === false) {
            tone = "warn";
            stateLabel = t("gateway.nodes.disabled");
        } else if (gateway?.running) {
            tone = "ok";
            stateLabel = t("gateway.nodes.running");
        } else if (gateway?.present) {
            tone = "warn";
            stateLabel = t("gateway.nodes.stopped");
        }
        const dataPlane = node.overview?.dataPlane ?? null;
        const peers: NodePeerView[] = (dataPlane?.peers ?? []).map((peer) => {
            const mode = peer.mode ?? "—";
            const state = peer.state ?? "—";
            return {
                nodeId: peer.nodeId,
                name: nodeNameByNodeId.value[peer.nodeId] || peer.nodeId,
                label: mode + " · " + state,
                tone: peer.state === "connected" ? "ok" : peer.state === "error" ? "err" : "neutral",
            };
        });
        return {
            endpoint: node.endpoint,
            name: node.name,
            isLocal: node.isLocal,
            tone,
            stateLabel,
            httpPort: gateway?.httpPort ?? settings?.httpPort ?? null,
            httpsPort: gateway?.httpsPort ?? settings?.httpsPort ?? null,
            routeCount: node.overview?.routes.length ?? 0,
            version: gateway?.version ?? null,
            error: node.error,
            peers,
            dataPlaneUnavailable:
                !node.error &&
                node.online &&
                dataPlane === null &&
                gateway?.present === true &&
                settings?.image !== undefined &&
                settings.image.includes("impila-gateway"),
        };
    }),
);

function nodeName(endpoint: string): string {
    return props.nodes.find((node) => node.endpoint === endpoint)?.name ?? endpoint;
}

function nodeListLabel(items: readonly GatewayPublicationRoute[]): string {
    const names = Array.from(new Set(items.map((item) => item.nodeName || nodeName(item.endpoint))));
    return names.length > 0 ? names.join(", ") : "—";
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

function healthTone(health: GatewayTargetHealth): Tone {
    return clusterHealthTone(health);
}

function publicationAddress(pub: GatewayPublication): string {
    if (pub.ingressMode === "port") {
        return pub.listenPort === null ? "—" : ":" + pub.listenPort;
    }
    return pub.hostnames.length > 0 ? pub.hostnames.join(", ") : "—";
}

function targetCountLabel(pub: GatewayPublication): string {
    if (pub.kind === "endpoint") {
        return t("gateway.publications.upstreamsCount", { count: pub.customUpstreams.length });
    }
    if (pub.targetCount === 0) {
        return t("gateway.publications.noTargets");
    }
    if (!pub.healthChecks) {
        return t("gateway.publications.targetsCountPlain", { count: pub.targetCount });
    }
    const known = pub.targets.filter((item) => item.target.health !== "unknown").length;
    if (known === 0) {
        return t("gateway.publications.targetsCountPlain", { count: pub.targetCount });
    }
    return t("gateway.publications.targetsCount", { count: pub.targetCount, healthy: pub.healthyCount });
}

function publicationState(pub: GatewayPublication): { label: string; tone: Tone } {
    if (!pub.enabled) {
        return { label: t("gateway.publications.stateDisabled"), tone: "warn" };
    }
    if (pub.error) {
        return { label: t("gateway.publications.stateError"), tone: "err" };
    }
    if (!pub.applied) {
        return { label: t("gateway.publications.stateNotApplied"), tone: "warn" };
    }
    if (pub.kind === "stack" && pub.entryNodes.length === 0) {
        return { label: t("gateway.publications.stateBackendOnly"), tone: "warn" };
    }
    return { label: t("gateway.publications.statePublished"), tone: "ok" };
}

const publicationViews = computed<PublicationView[]>(() =>
    props.publications.map((pub) => {
        const state = publicationState(pub);
        const backendTargetPort =
            pub.backendNodes.find((item) => item.route.role === "backend")?.route.targetPort ??
            pub.backendNodes[0]?.route.targetPort ??
            pub.routes[0]?.route.targetPort ??
            0;
        const editor = publicationEditorRoute(pub);
        const canEdit = editor !== null && (pub.kind === "endpoint" || editor.role !== "entry");
        return {
            id: pub.id,
            raw: pub,
            address: publicationAddress(pub),
            stateLabel: state.label,
            tone: state.tone,
            tlsLabel: tlsLabel(pub.tlsMode),
            entryLabel: nodeListLabel(pub.entryNodes),
            routeLabel:
                pub.kind === "endpoint"
                    ? t("gateway.publications.custom")
                    : pub.label + (backendTargetPort > 0 ? " : " + backendTargetPort : ""),
            backendLabel: pub.kind === "endpoint" ? pub.customUpstreams.join(", ") || "—" : nodeListLabel(pub.backendNodes),
            targetsLabel: targetCountLabel(pub),
            algorithmLabel: algorithmLabel(pub.algorithm),
            error: pub.error,
            note: !pub.enabled
                ? t("gateway.publications.disabledNote")
                : pub.kind === "stack" && pub.entryNodes.length === 0
                  ? t("gateway.publications.backendOnlyNote")
                  : null,
            enabled: pub.enabled,
            canEdit,
            healthChecks: pub.healthChecks,
            kind: pub.kind,
            targets: pub.targets,
        };
    }),
);

const certificateViews = computed(() =>
    mapGatewayCertificates(mergeGatewayCertificates(props.nodes), nodeNameByNodeId.value, { locale: locale.value }),
);

function onToggle(pub: PublicationView, event: Event): void {
    const input = event.target as HTMLInputElement;
    emit("toggle", pub.raw, input.checked);
}
</script>

<style scoped>
.gcp {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
}

.gw-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 12px;
}

.gw-card-heading {
    display: flex;
    flex-direction: column;
    min-width: 0;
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

.gw-route-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px 16px;
    margin: 12px 0 0;
    padding: 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--raised);
}

.gw-route-fact {
    display: flex;
    flex-direction: column;
    gap: 4px;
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

.gcp-nodes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 12px;
}

.gcp-node {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.gcp-node.is-local {
    border-color: var(--accent-line, var(--line));
    background: var(--surface-2, transparent);
}

.gcp-node-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.gcp-node-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
}

.gcp-node-facts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
    margin: 0;
}

.gcp-node-fact {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.gcp-node-fact dt {
    font-size: 10px;
}

.gcp-node-fact dd {
    margin: 0;
    font-size: 11.5px;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gcp-node-error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gcp-node-peers {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.gcp-node-peer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--muted);
}

.gcp-peer-name {
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gcp-node-muted {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gcp-pub-head {
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 12px;
}

.gcp-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.gcp-custom-hint {
    margin-top: -4px;
    margin-bottom: 12px;
}

.gcp-pubs {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.gcp-pub {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.gcp-pub-title {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.gcp-pub-address {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gcp-flow {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: stretch;
    gap: 8px;
}

.gcp-flow-box {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface-2, transparent);
    padding: 8px 12px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gcp-flow-box .label {
    font-size: 10px;
}

.gcp-flow-value {
    font-size: 12px;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gcp-flow-sub {
    font-size: 11px;
    color: var(--muted);
    overflow-wrap: anywhere;
}

.gcp-flow-arrow {
    align-self: center;
    color: var(--muted);
    font-size: 13px;
}

.gcp-pub-error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.4;
}

.gcp-pub-note {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
}

.gcp-pub-targets {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.gcp-pub-targets .label {
    font-size: 10px;
}

.gcp-targets {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.gcp-target {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 11.5px;
    color: var(--muted);
}

.gcp-target-name {
    color: var(--ink);
}

.gcp-target-node {
    margin-left: auto;
    font-size: 10.5px;
}

.gcp-pub-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    border-top: 1px solid var(--line);
    padding-top: 8px;
}

.gcp-pub-buttons {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.gcp-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    color: var(--muted);
    cursor: pointer;
}

.gcp-toggle input {
    accent-color: var(--accent);
}

.gcp-certs {
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-height: min(520px, 55vh);
    overflow-y: auto;
    padding-right: 4px;
}

.gcp-cert {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
}

.gcp-cert-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.gcp-cert-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
}

@media (max-width: 720px) {
    .gcp-flow {
        grid-template-columns: 1fr;
    }

    .gcp-flow-arrow {
        display: none;
    }
}
</style>
