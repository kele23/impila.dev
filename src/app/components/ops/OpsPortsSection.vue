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
                    class="ports-node-card"
                    :data-node-status="node.status"
                    :aria-labelledby="'ops-ports-node-' + nodeIndex"
                    data-cy="ops-ports-node"
                >
                    <header class="ports-node-head">
                        <div class="ports-node-title">
                            <Icon name="server" :size="15" class="ports-node-icon" />
                            <h3 :id="'ops-ports-node-' + nodeIndex" class="ports-node-name">{{ node.name }}</h3>
                            <BaseBadge :tone="statusTone(node.status)" dot>{{ statusLabel(node.status) }}</BaseBadge>
                        </div>
                        <span class="ports-node-id mono" :title="node.nodeId">{{ node.nodeId }}</span>
                    </header>
                    <div v-if="node.entries.length > 0" class="ports-node-meta">
                        <span>
                            {{
                                t("ops.ports.summary", {
                                    stacks: nodeViewFor(node).stacks,
                                    ports: node.entries.length,
                                })
                            }}
                        </span>
                        <BaseBadge v-if="nodeViewFor(node).conflicts > 0" tone="warn">
                            {{ t("ops.ports.conflictCount", nodeViewFor(node).conflicts) }}
                        </BaseBadge>
                    </div>
                    <section v-if="node.warnings.length > 0" class="ports-warnings" data-cy="ops-ports-warnings">
                        <h4 class="ports-section-label">{{ t("ops.ports.warnings") }}</h4>
                        <ul class="ports-warning-list">
                            <li v-for="(warning, index) in node.warnings" :key="index" class="ports-warning">
                                <Icon name="alert" :size="12" />
                                <span>
                                    {{
                                        t("ops.ports.warningLine", {
                                            stack: warning.stackName || "—",
                                            message: warning.message,
                                        })
                                    }}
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
                                        {{ stack.stackName }}
                                    </h4>
                                </div>
                                <BaseBadge :tone="stack.running ? 'ok' : 'neutral'" dot>
                                    {{ stack.running ? t("ops.ports.running") : t("ops.ports.stopped") }}
                                </BaseBadge>
                            </header>
                            <div v-for="service in stack.services" :key="service.service" class="ports-service" data-cy="ops-ports-service">
                                <div class="ports-service-name mono">{{ service.service }}</div>
                                <ul class="ports-bindings">
                                    <li
                                        v-for="row in service.rows"
                                        :key="row.key"
                                        class="ports-binding"
                                        :class="{ 'is-conflict': row.conflict }"
                                        data-cy="ops-ports-entry"
                                    >
                                        <BaseBadge tone="neutral" mono>{{ row.entry.protocol }}</BaseBadge>
                                        <span class="ports-address mono">
                                            {{ formatHostIpLabel(row.entry.hostIp) }}:{{ row.entry.hostPort }}
                                        </span>
                                        <BaseBadge v-if="row.conflict" tone="warn">{{ t("ops.ports.conflictBadge") }}</BaseBadge>
                                    </li>
                                </ul>
                            </div>
                        </section>
                    </div>
                    <p v-else class="ports-note" role="note" data-cy="ops-ports-node-note">
                        <Icon name="info" :size="14" />
                        <span>{{ nodeNote(node) }}</span>
                    </p>
                </article>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import { findConflictingEntries, formatHostIpLabel, groupInventoryByStack } from "../../lib/ports";
import type { OpsPortsNode, OpsPortsNodeStatus, PortInventoryEntry } from "../../lib/ports";

const props = withDefaults(
    defineProps<{
        nodes?: OpsPortsNode[];
        loading?: boolean;
        error?: string;
        disabled?: boolean;
    }>(),
    {
        nodes: () => [],
        loading: false,
        error: "",
        disabled: false,
    },
);

const emit = defineEmits<{ (e: "refresh"): void }>();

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
    services: ServiceGroup[];
}

interface NodeView {
    groups: StackGroup[];
    stacks: number;
    conflicts: number;
}

function buildNodeView(node: OpsPortsNode): NodeView {
    const conflicted = findConflictingEntries(node.entries);
    const groups = groupInventoryByStack(node.entries).map((group) => ({
        stackName: group.stackName,
        running: group.running,
        services: group.services.map((service) => ({
            service: service.service,
            rows: service.entries.map((entry) => ({
                key: [entry.service, entry.protocol, entry.hostPort, entry.hostIp ?? "any"].join("|"),
                entry,
                conflict: conflicted.has(entry),
            })),
        })),
    }));
    return { groups, stacks: groups.length, conflicts: conflicted.size };
}

const nodeViews = computed(() => {
    const map = new Map<string, NodeView>();
    for (const node of props.nodes) {
        map.set(node.nodeId, buildNodeView(node));
    }
    return map;
});

function nodeViewFor(node: OpsPortsNode): NodeView {
    return nodeViews.value.get(node.nodeId) ?? { groups: [], stacks: 0, conflicts: 0 };
}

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
    if (node.status === "unsupported") {
        return t("ops.ports.unsupported");
    }
    if (node.status === "offline" || node.status === "unreachable") {
        return t("ops.ports.offline");
    }
    return t("ops.ports.noEntries");
}
</script>

<style scoped>
.ops-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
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
    margin: 10px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.ops-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 10px 0 0;
    padding: 9px 11px;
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
    gap: 10px;
    min-width: 0;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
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
    gap: 6px;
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
    padding: 7px 9px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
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
    gap: 5px;
    min-width: 0;
    padding: 8px 10px;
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
    gap: 6px;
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
    gap: 10px;
    min-width: 0;
}

.ports-stack {
    display: flex;
    flex-direction: column;
    gap: 6px;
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
    gap: 5px;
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
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
    padding: 5px 8px;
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
    padding: 8px 10px;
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
        gap: 10px;
    }
}
</style>
