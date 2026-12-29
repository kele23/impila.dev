<template>
    <BaseCard padding="md" class="ops-machines" data-cy="ops-machine-strip">
        <div class="ms-head">
            <div class="ms-heading">
                <h2 class="section-label ms-title">{{ t("ops.machine.title") }}</h2>
                <p class="ms-desc">{{ t("ops.machine.description") }}</p>
            </div>
            <RouterLink to="/nodes" class="btn btn-secondary btn-sm ms-nodes-link" data-cy="ops-machines-nodes-link">
                <Icon name="nodes" :size="14" />
                <span>{{ t("ops.machine.nodesLink") }}</span>
            </RouterLink>
        </div>

        <p v-if="loading && nodes.length === 0" class="ms-state" role="status" data-cy="ops-machines-loading">
            <BaseSpinner size="sm" />
            <span>{{ t("ops.machine.loading") }}</span>
        </p>
        <div v-else-if="error && nodes.length === 0" class="ms-error" role="alert" data-cy="ops-machines-error">
            <Icon name="alert" :size="14" />
            <span class="ms-error-text">{{ error }}</span>
            <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="disabled || loading" @click="emit('refresh')">
                {{ t("ops.actions.retry") }}
            </BaseButton>
        </div>
        <p v-else-if="nodes.length === 0" class="ms-state" data-cy="ops-machines-empty">
            {{ t("ops.machine.empty") }}
        </p>
        <div v-else class="ms-grid" role="group" :aria-label="t('ops.machine.selectorLabel')" :aria-busy="loading ? 'true' : undefined">
            <button
                v-for="node in nodes"
                :key="node.nodeId"
                type="button"
                class="ms-card"
                :class="{ 'is-selected': node.nodeId === selectedNodeId }"
                :aria-pressed="node.nodeId === selectedNodeId ? 'true' : 'false'"
                :aria-label="t('ops.machine.selectLabel', { name: node.name })"
                :data-node-status="node.status"
                data-cy="ops-machine-card"
                @click="emit('select', node.nodeId)"
            >
                <span class="ms-card-top">
                    <span class="ms-name">
                        <Icon name="server" :size="15" class="ms-icon" />
                        <span class="ms-name-text">{{ node.name }}</span>
                    </span>
                    <BaseBadge :tone="statusTone(node.status)" dot>{{ statusLabel(node.status) }}</BaseBadge>
                </span>
                <span class="ms-stats">
                    <span class="ms-stat">
                        <span class="ms-stat-k">{{ t("ops.machine.stats.stacks") }}</span>
                        <span class="ms-stat-v">{{ stacksLabel(node) }}</span>
                    </span>
                    <span class="ms-stat">
                        <span class="ms-stat-k">{{ t("ops.machine.stats.load") }}</span>
                        <span class="ms-stat-v mono">{{ loadLabel(node) }}</span>
                    </span>
                    <span class="ms-stat">
                        <span class="ms-stat-k">{{ t("ops.machine.stats.memory") }}</span>
                        <span class="ms-stat-v mono">{{ memoryLabel(node) }}</span>
                    </span>
                    <span class="ms-stat">
                        <span class="ms-stat-k">{{ t("ops.machine.stats.disk") }}</span>
                        <span class="ms-stat-v mono">{{ diskLabel(node) }}</span>
                    </span>
                </span>
                <span v-if="node.nodeId === selectedNodeId" class="ms-selected">
                    <Icon name="check" :size="13" />
                    <span>{{ t("ops.machine.selected") }}</span>
                </span>
            </button>
        </div>
    </BaseCard>
</template>

<script setup lang="ts">
import { RouterLink } from "vue-router";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import type { OpsInventoryNode, OpsInventoryNodeStatus } from "../../lib/ops";

withDefaults(
    defineProps<{
        nodes?: OpsInventoryNode[];
        selectedNodeId?: string;
        loading?: boolean;
        error?: string;
        disabled?: boolean;
    }>(),
    {
        nodes: () => [],
        selectedNodeId: "",
        loading: false,
        error: "",
        disabled: false,
    },
);

const emit = defineEmits<{
    (e: "select", nodeId: string): void;
    (e: "refresh"): void;
}>();

const { t } = useI18n();

function statusTone(status: OpsInventoryNodeStatus): "accent" | "ok" | "neutral" | "warn" {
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

function statusLabel(status: OpsInventoryNodeStatus): string {
    if (status === "local" || status === "online" || status === "offline" || status === "unreachable") {
        return t("ops.inventory.status." + status);
    }
    return String(status);
}

function hasMetrics(node: OpsInventoryNode): boolean {
    if (node.status === "offline" || node.status === "unreachable") {
        return false;
    }
    return node.cpus > 0 || node.totalMemBytes > 0 || node.stacks > 0 || node.hostname.length > 0;
}

function stacksLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node)) {
        return t("ops.inventory.noData");
    }
    return t("ops.machine.stats.stacksValue", { running: node.runningStacks, total: node.stacks });
}

function loadLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node)) {
        return "—";
    }
    return node.load1.toFixed(2);
}

function memoryPercent(node: OpsInventoryNode): number {
    if (node.totalMemBytes <= 0) {
        return 0;
    }
    const used = Math.min(node.totalMemBytes, Math.max(0, node.totalMemBytes - node.freeMemBytes));
    return Math.round((used / node.totalMemBytes) * 100);
}

function memoryLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node) || node.totalMemBytes <= 0) {
        return "—";
    }
    return memoryPercent(node) + "%";
}

function diskLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node) || node.disk.length === 0) {
        return "—";
    }
    let highest = 0;
    for (const disk of node.disk) {
        if (disk.totalBytes > 0 && disk.usedPercent > highest) {
            highest = disk.usedPercent;
        }
    }
    return Math.round(highest) + "%";
}
</script>

<style scoped>
.ops-machines {
    padding: 14px 16px;
}

.ms-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.ms-heading {
    min-width: 0;
}

.ms-title {
    margin: 0;
}

.ms-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.ms-nodes-link {
    flex: none;
}

.ms-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 10px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.ms-error {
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

.ms-error-text {
    flex: 1;
    min-width: 140px;
}

.ms-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px;
    margin-top: 12px;
}

.ms-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 11px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
    color: var(--ink);
    text-align: left;
    cursor: pointer;
    transition:
        background 0.16s ease,
        border-color 0.16s ease;
}

.ms-card:hover {
    border-color: var(--accent-line);
    background: var(--raised);
}

.ms-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}

.ms-card.is-selected {
    border-color: var(--accent-line);
    background: var(--accent-soft);
}

.ms-card-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ms-name {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
}

.ms-icon {
    color: var(--muted);
    flex: none;
}

.ms-name-text {
    font-size: 13px;
    font-weight: 650;
    overflow-wrap: anywhere;
}

.ms-stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
    gap: 7px 10px;
}

.ms-stat {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.ms-stat-k {
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.ms-stat-v {
    font-size: 12px;
    overflow-wrap: anywhere;
}

.ms-selected {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--accent);
    font-size: 11px;
    font-weight: 600;
}

@media (max-width: 767px) {
    .ms-grid {
        grid-template-columns: 1fr;
    }
}
</style>
