<template>
    <div class="ops-ports" data-cy="ops-ports-section">
        <BaseCard padding="md">
            <div class="ops-card-head">
                <div class="ops-card-heading">
                    <h2 class="section-label ops-card-title">{{ t("ops.ports.title") }}</h2>
                    <p class="ops-desc">{{ t("ops.ports.description") }}</p>
                </div>
                <div class="ops-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="loading"
                        :disabled="disabled || loading"
                        data-cy="ops-ports-refresh"
                        @click="emit('refresh')"
                    >
                        {{ t("ops.ports.refresh") }}
                    </BaseButton>
                </div>
            </div>
            <div v-if="focusedNodeId" class="ports-focus" role="status" data-cy="ops-ports-focus">
                <Icon name="list" :size="14" />
                <span class="ports-focus-text">{{ t("ops.ports.focusBanner", { name: focusedNodeLabel }) }}</span>
                <BaseButton size="sm" variant="ghost" data-cy="ops-ports-clear-focus" @click="emit('clear-focus')">
                    {{ t("ops.ports.showAllNodes") }}
                </BaseButton>
            </div>
            <p v-if="loading && nodes.length === 0" class="ops-state" role="status" data-cy="ops-ports-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </p>
            <div v-else-if="error" class="ops-error" role="alert" data-cy="ops-ports-error">
                <Icon name="alert" :size="14" />
                <span class="ops-error-text">{{ error }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="disabled || loading" @click="emit('refresh')">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <BaseEmptyState
                v-else-if="nodes.length === 0"
                icon="list"
                :title="t('ops.ports.empty')"
                :description="t('ops.ports.emptyDescription')"
            />
            <div v-else class="ports-node-grid" :aria-busy="loading ? 'true' : undefined">
                <article
                    v-for="(node, nodeIndex) in nodes"
                    :key="node.nodeId"
                    :ref="(el) => setCardRef(node.nodeId, el)"
                    class="ports-node-card"
                    :class="{ 'is-focused': isFocusedNode(node) }"
                    :data-node-status="node.status"
                    :data-focused="isFocusedNode(node) ? 'true' : undefined"
                    :aria-current="isFocusedNode(node) ? 'true' : undefined"
                    :aria-labelledby="'ops-ports-node-' + nodeIndex"
                    data-cy="ops-ports-node"
                >
                    <header class="ports-node-head">
                        <div class="ports-node-title">
                            <Icon name="server" :size="15" class="ports-node-icon" />
                            <h3 :id="'ops-ports-node-' + nodeIndex" class="ports-node-name">{{ node.name }}</h3>
                            <BaseBadge :tone="statusTone(node.status)" dot>{{ statusLabel(node.status) }}</BaseBadge>
                            <BaseBadge v-if="node.stale" tone="warn" :title="staleTitle(node)">{{ staleBadgeLabel(node) }}</BaseBadge>
                        </div>
                        <span class="ports-node-id mono" :title="node.nodeId">{{ node.nodeId }}</span>
                    </header>
                    <div v-if="node.entries.length > 0 || nodeViewFor(node).ingressCount > 0" class="ports-node-meta">
                        <span>
                            {{
                                t("ops.ports.summary", {
                                    stacks: nodeViewFor(node).stacks,
                                    ports: node.entries.length,
                                    ingress: nodeViewFor(node).ingressCount,
                                })
                            }}
                        </span>
                        <span class="ports-node-meta-badges">
                            <BaseBadge v-if="nodeViewFor(node).conflicts > 0" tone="warn">
                                {{ t("ops.ports.conflictCount", nodeViewFor(node).conflicts) }}
                            </BaseBadge>
                        </span>
                    </div>
                    <section v-if="node.warnings.length > 0" class="ports-warnings" data-cy="ops-ports-warnings">
                        <h4 class="ports-section-label">{{ t("ops.ports.warnings") }}</h4>
                        <ul class="ports-warning-list">
                            <li v-for="(warning, index) in node.warnings" :key="index" class="ports-warning">
                                <Icon name="alert" :size="12" />
                                <span>
                                    {{ warningText(warning) }}
                                </span>
                            </li>
                        </ul>
                    </section>
                    <div v-if="node.entries.length > 0" class="ports-stacks">
                        <section
                            v-for="(stack, stackIndex) in nodeViewFor(node).groups"
                            :key="stack.stackName"
                            class="ports-stack"
                            :aria-labelledby="'ops-ports-stack-' + nodeIndex + '-' + stackIndex"
                            data-cy="ops-ports-stack"
                        >
                            <header class="ports-stack-head">
                                <div class="ports-stack-title">
                                    <Icon name="layers" :size="13" class="ports-stack-icon" />
                                    <h4 :id="'ops-ports-stack-' + nodeIndex + '-' + stackIndex" class="ports-stack-name mono">
                                        {{ stack.hostListener ? t("ops.ports.hostListeners") : stack.stackName }}
                                    </h4>
                                </div>
                                <BaseBadge :tone="stack.running ? 'ok' : 'neutral'" dot>
                                    {{ stack.running ? t("ops.ports.running") : t("ops.ports.stopped") }}
                                </BaseBadge>
                            </header>
                            <div v-for="service in stack.services" :key="service.service" class="ports-service" data-cy="ops-ports-service">
                                <div class="ports-service-name mono">
                                    {{ service.rows.some((row) => row.entry.hostListener) ? t("ops.ports.hostListener") : service.service }}
                                </div>
                                <ul class="ports-bindings">
                                    <li
                                        v-for="row in service.rows"
                                        :key="row.key"
                                        class="ports-binding"
                                        :class="{ 'is-conflict': row.conflict, 'is-live': row.entry.declared === false }"
                                        data-cy="ops-ports-entry"
                                    >
                                        <BaseBadge tone="neutral" mono>{{ row.entry.protocol }}</BaseBadge>
                                        <span class="ports-address mono">
                                            {{ formatHostIpLabel(row.entry.hostIp) }}:{{ row.entry.hostPort }}
                                        </span>
                                        <BaseBadge v-if="row.entry.hostListener" tone="accent" :title="t('ops.ports.hostHint')">
                                            {{ t("ops.ports.hostBadge") }}
                                        </BaseBadge>
                                        <BaseBadge v-else-if="row.entry.declared === false" tone="accent" :title="t('ops.ports.liveHint')">
                                            {{ t("ops.ports.liveBadge") }}
                                        </BaseBadge>
                                        <BaseBadge
                                            v-else-if="row.entry.observed === true"
                                            tone="neutral"
                                            dot
                                            :title="t('ops.ports.observedHint')"
                                        >
                                            {{ t("ops.ports.observedBadge") }}
                                        </BaseBadge>
                                        <BaseBadge v-if="row.conflict" tone="warn">{{ t("ops.ports.conflictBadge") }}</BaseBadge>
                                    </li>
                                </ul>
                            </div>
                        </section>
                    </div>
                    <section v-if="nodeViewFor(node).ingressGroups.length > 0" class="ports-ingress-section" data-cy="ops-ports-ingress">
                        <div class="ports-ingress-head">
                            <h4 class="ports-section-label">{{ t("ops.ports.ingressTitle") }}</h4>
                            <BaseBadge tone="neutral">
                                {{ t("ops.ports.ingressCount", nodeViewFor(node).ingressCount) }}
                            </BaseBadge>
                        </div>
                        <section
                            v-for="(stack, stackIndex) in nodeViewFor(node).ingressGroups"
                            :key="stack.stackName"
                            class="ports-stack"
                            :aria-labelledby="'ops-ports-ingress-stack-' + nodeIndex + '-' + stackIndex"
                            data-cy="ops-ports-ingress-stack"
                        >
                            <header class="ports-stack-head">
                                <div class="ports-stack-title">
                                    <Icon name="link" :size="13" class="ports-stack-icon" />
                                    <h4 :id="'ops-ports-ingress-stack-' + nodeIndex + '-' + stackIndex" class="ports-stack-name mono">
                                        {{ ingressStackLabel(stack.stackName) }}
                                    </h4>
                                </div>
                                <BaseBadge :tone="stack.running ? 'ok' : 'neutral'" dot>
                                    {{ stack.running ? t("ops.ports.running") : t("ops.ports.stopped") }}
                                </BaseBadge>
                            </header>
                            <div
                                v-for="service in stack.services"
                                :key="service.service"
                                class="ports-service"
                                data-cy="ops-ports-ingress-service"
                            >
                                <div class="ports-service-name mono">{{ service.service }}</div>
                                <ul class="ports-bindings">
                                    <li
                                        v-for="row in service.rows"
                                        :key="row.key"
                                        class="ports-binding ports-ingress-row"
                                        :class="{ 'is-conflict': row.conflict }"
                                        data-cy="ops-ports-ingress-entry"
                                    >
                                        <div class="ports-ingress-main">
                                            <BaseBadge
                                                :tone="row.entry.source === 'gateway' ? 'accent' : 'neutral'"
                                                :mono="row.entry.source !== 'gateway'"
                                            >
                                                {{ row.sourceLabel }}
                                            </BaseBadge>
                                            <span class="ports-address mono">{{ row.entry.host }}</span>
                                            <span v-if="row.contextLabel" class="ports-ingress-context" :title="row.routeTitle">
                                                {{ row.contextLabel }}
                                            </span>
                                            <BaseBadge v-if="row.conflict" tone="warn">
                                                {{ t("ops.ports.duplicateHostBadge") }}
                                            </BaseBadge>
                                        </div>
                                        <ul v-if="row.targets.length > 0" class="ports-ingress-targets">
                                            <li
                                                v-for="target in row.targets"
                                                :key="target.stackName + '-' + target.service + '-' + target.host"
                                                class="ports-ingress-target"
                                            >
                                                <span>
                                                    {{
                                                        target.nodeId
                                                            ? t("ops.ports.ingressConflictTargetHostNode", {
                                                                  stack: target.stackName || "—",
                                                                  service: target.service,
                                                                  host: target.host || row.entry.host,
                                                                  node: nodeLabelFor(target.nodeId),
                                                              })
                                                            : t("ops.ports.ingressConflictTargetHost", {
                                                                  stack: target.stackName || "—",
                                                                  service: target.service,
                                                                  host: target.host || row.entry.host,
                                                              })
                                                    }}
                                                </span>
                                                <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                                    {{ target.running ? t("ops.ports.running") : t("ops.ports.stopped") }}
                                                </BaseBadge>
                                            </li>
                                        </ul>
                                    </li>
                                </ul>
                            </div>
                        </section>
                    </section>
                    <p v-if="showNodeNote(node)" class="ports-note" role="note" data-cy="ops-ports-node-note">
                        <Icon name="info" :size="14" />
                        <span>{{ nodeNote(node) }}</span>
                    </p>
                </article>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import { formatDuration } from "../../lib/format";
import {
    findConflictingEntries,
    findIngressConflictsForEntry,
    findNodeIngressConflicts,
    formatHostIpLabel,
    GATEWAY_ENDPOINT_STACK_NAME,
    gatewayIngressContextKey,
    groupIngressByStack,
    groupInventoryByStack,
    ingressEntriesWithNodeId,
    portInventoryAgeMs,
    portInventoryWarningLine,
} from "../../lib/ports";
import type {
    IngressConflictTarget,
    OpsPortsNode,
    OpsPortsNodeStatus,
    PortIngressEntry,
    PortInventoryEntry,
    PortInventoryWarning,
} from "../../lib/ports";

const props = withDefaults(
    defineProps<{
        nodes?: OpsPortsNode[];
        loading?: boolean;
        error?: string;
        disabled?: boolean;
        focusNode?: string;
    }>(),
    {
        nodes: () => [],
        loading: false,
        error: "",
        disabled: false,
        focusNode: "",
    },
);

const emit = defineEmits<{ (e: "refresh"): void; (e: "clear-focus"): void }>();

const { t } = useI18n();

interface PortRow {
    key: string;
    entry: PortInventoryEntry;
    conflict: boolean;
}

interface ServiceGroup {
    service: string;
    rows: PortRow[];
}

interface StackGroup {
    stackName: string;
    running: boolean;
    hostListener?: boolean;
    services: ServiceGroup[];
}

interface IngressRow {
    key: string;
    entry: PortIngressEntry;
    conflict: boolean;
    targets: IngressConflictTarget[];
    sourceLabel: string;
    contextLabel: string;
    routeTitle?: string;
}

interface IngressServiceGroup {
    service: string;
    rows: IngressRow[];
}

interface IngressStackGroup {
    stackName: string;
    running: boolean;
    services: IngressServiceGroup[];
}

interface NodeView {
    groups: StackGroup[];
    stacks: number;
    conflicts: number;
    ingressGroups: IngressStackGroup[];
    ingressCount: number;
}

function buildNodeView(node: OpsPortsNode, allNodes: readonly OpsPortsNode[]): NodeView {
    const entries = Array.isArray(node.entries) ? node.entries : [];
    const conflicted = findConflictingEntries(entries);
    const groups = groupInventoryByStack(entries).map((group) => ({
        stackName: group.stackName,
        running: group.running,
        hostListener: group.hostListener,
        services: group.services.map((service) => ({
            service: service.service,
            rows: service.entries.map((entry) => ({
                key: [entry.service, entry.protocol, entry.hostPort, entry.hostIp ?? "any"].join("|"),
                entry,
                conflict: conflicted.has(entry),
            })),
        })),
    }));
    const ingressEntries = ingressEntriesWithNodeId(node.nodeId, node.ingress);
    const ingressConflicts = findNodeIngressConflicts(node, allNodes);
    const ingressGroups = groupIngressByStack(ingressEntries).map((group) => ({
        stackName: group.stackName,
        running: group.running,
        services: group.services.map((service) => ({
            service: service.service,
            rows: service.entries.map((entry) => {
                const targets = findIngressConflictsForEntry(entry, ingressConflicts).flatMap((conflict) => conflict.conflicts);
                const contextKey = gatewayIngressContextKey(entry);
                const routeTitle = entry.gatewayRouteId ? t("ops.ports.ingressGatewayRoute", { id: entry.gatewayRouteId }) : undefined;
                return {
                    key: [entry.nodeId ?? "", entry.stackName, entry.service, entry.host, entry.source].join("|"),
                    entry,
                    conflict: targets.length > 0,
                    targets,
                    sourceLabel: entry.source === "gateway" ? t("ops.ports.ingressSourceGateway") : entry.source,
                    contextLabel: contextKey ? t(contextKey) : "",
                    routeTitle,
                };
            }),
        })),
    }));
    const stackNames = new Set<string>();
    for (const group of groups) {
        stackNames.add(group.stackName);
    }
    for (const group of ingressGroups) {
        stackNames.add(group.stackName);
    }
    return {
        groups,
        stacks: stackNames.size,
        conflicts: conflicted.size,
        ingressGroups,
        ingressCount: ingressEntries.length,
    };
}

const nodeViews = computed(() => {
    const map = new Map<string, NodeView>();
    for (const node of props.nodes) {
        map.set(node.nodeId, buildNodeView(node, props.nodes));
    }
    return map;
});

const emptyNodeView: NodeView = { groups: [], stacks: 0, conflicts: 0, ingressGroups: [], ingressCount: 0 };

function ingressStackLabel(stackName: string): string {
    return stackName === GATEWAY_ENDPOINT_STACK_NAME ? t("ops.ports.ingressGatewayEndpointStack") : stackName;
}

function nodeViewFor(node: OpsPortsNode): NodeView {
    return nodeViews.value.get(node.nodeId) ?? emptyNodeView;
}

const focusedNodeId = computed(() => (props.focusNode ?? "").trim());
const focusedNodeLabel = computed(() => {
    const id = focusedNodeId.value;
    if (!id) {
        return "";
    }
    const node = props.nodes.find((item) => item.nodeId === id);
    return node ? node.name || node.nodeId : id;
});
const cardElements = new Map<string, HTMLElement>();

function setCardRef(nodeId: string, el: unknown): void {
    if (el instanceof HTMLElement) {
        cardElements.set(nodeId, el);
    } else {
        cardElements.delete(nodeId);
    }
}

function isFocusedNode(node: OpsPortsNode): boolean {
    return focusedNodeId.value.length > 0 && node.nodeId === focusedNodeId.value;
}

watch(
    () => [focusedNodeId.value, props.nodes.map((node) => node.nodeId).join("|")] as const,
    async ([focused]) => {
        if (!focused) {
            return;
        }
        await nextTick();
        const target = cardElements.get(focused);
        if (target && typeof target.scrollIntoView === "function") {
            target.scrollIntoView({ block: "center", behavior: "smooth" });
        }
    },
    { flush: "post", immediate: true },
);

function statusTone(status: OpsPortsNodeStatus): "accent" | "ok" | "neutral" | "warn" {
    if (status === "local") {
        return "accent";
    }
    if (status === "online") {
        return "ok";
    }
    if (status === "unreachable") {
        return "warn";
    }
    return "neutral";
}

function statusLabel(status: OpsPortsNodeStatus): string {
    return t(`ops.ports.status.${status}`);
}

function nodeNote(node: OpsPortsNode): string {
    if (node.stale) {
        return t("ops.ports.staleNote", { age: staleAgeLabel(node) });
    }
    if (node.status === "unsupported") {
        return t("ops.ports.unsupported");
    }
    if (node.status === "offline" || node.status === "unreachable") {
        return t("ops.ports.offline");
    }
    return t("ops.ports.noEntries");
}

function staleAgeLabel(node: OpsPortsNode): string {
    const ageMs = portInventoryAgeMs(node);
    return ageMs === undefined ? "" : formatDuration(ageMs);
}

function staleTitle(node: OpsPortsNode): string {
    return node.capturedAt ? t("ops.ports.staleCapturedAt", { when: node.capturedAt }) : "";
}

function staleBadgeLabel(node: OpsPortsNode): string {
    const age = staleAgeLabel(node);
    return age ? t("ops.ports.staleBadgeAge", { age }) : t("ops.ports.staleBadge");
}

function warningText(warning: PortInventoryWarning): string {
    return portInventoryWarningLine(warning, (stack, message) => t("ops.ports.warningLine", { stack, message }));
}

function nodeLabelFor(nodeId: string | undefined): string {
    if (!nodeId) {
        return "";
    }
    const node = props.nodes.find((item) => item.nodeId === nodeId);
    return node ? node.name || node.nodeId : nodeId;
}

function showNodeNote(node: OpsPortsNode): boolean {
    if (node.stale) {
        return true;
    }
    if (node.status === "unsupported" || node.status === "offline" || node.status === "unreachable") {
        return true;
    }
    const view = nodeViewFor(node);
    return view.groups.length === 0 && view.ingressGroups.length === 0;
}
</script>

<style scoped>
.ops-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.ops-card-heading {
    min-width: 0;
}

.ops-card-title {
    margin: 0;
}

.ops-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.ops-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.ops-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.ops-error-text {
    flex: 1;
    min-width: 140px;
}

.ports-focus {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 12px;
    padding: 8px 12px;
    border: 1px solid var(--accent-line);
    border-radius: var(--radius-control);
    background: var(--accent-soft);
    color: var(--ink);
    font-size: 11.5px;
    line-height: 1.4;
}

.ports-focus :deep(.icon) {
    flex: none;
    color: var(--accent);
}

.ports-focus-text {
    flex: 1;
    min-width: 140px;
    overflow-wrap: anywhere;
}

.ports-node-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
    align-items: start;
    gap: 12px;
    margin-top: 12px;
}

.ports-node-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
    scroll-margin: 12px;
    padding: 12px 16px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.ports-node-card.is-focused {
    border-color: var(--accent-line);
    box-shadow: 0 0 0 2px var(--accent-soft);
}

.ports-node-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ports-node-title {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.ports-node-icon {
    flex: none;
    color: var(--muted);
}

.ports-node-name {
    margin: 0;
    font-size: 13.5px;
    font-weight: 650;
    overflow-wrap: anywhere;
}

.ports-node-id {
    color: var(--muted);
    font-size: 10.5px;
    overflow-wrap: anywhere;
}

.ports-node-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.ports-node-meta-badges {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
}

.ports-section-label {
    margin: 0;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.ports-warnings {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
}

.ports-warnings .ports-section-label {
    color: var(--warn);
}

.ports-warning-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ports-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--warn);
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.ports-warning :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.ports-stacks {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.ports-ingress-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding-top: 10px;
    border-top: 1px solid var(--line-soft);
}

.ports-ingress-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ports-stack {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding-top: 10px;
    border-top: 1px solid var(--line-soft);
}

.ports-stack:first-child {
    padding-top: 0;
    border-top: none;
}

.ports-stack-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ports-stack-title {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.ports-stack-icon {
    flex: none;
    color: var(--muted);
}

.ports-stack-name {
    margin: 0;
    min-width: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.ports-service {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    margin-left: 6px;
    padding-left: 10px;
    border-left: 1px solid var(--line-soft);
}

.ports-service-name {
    color: var(--muted);
    font-size: 11.5px;
    overflow-wrap: anywhere;
}

.ports-bindings {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ports-binding {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
    padding: 4px 8px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-control);
    background: var(--surface);
    font-size: 11.5px;
    line-height: 1.3;
}

.ports-binding.is-conflict {
    border-color: var(--warn-line);
    background: var(--warn-soft);
}

.ports-binding.is-live:not(.is-conflict) {
    border-style: dashed;
}

.ports-binding.ports-ingress-row {
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
}

.ports-ingress-main {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.ports-ingress-context {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.ports-ingress-targets {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ports-ingress-target {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.ports-ingress-target > span {
    min-width: 0;
    overflow-wrap: anywhere;
}

.ports-address {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.ports-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.ports-note :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

@media (max-width: 767px) {
    .ports-node-grid {
        grid-template-columns: 1fr;
        gap: 12px;
    }
}
</style>
