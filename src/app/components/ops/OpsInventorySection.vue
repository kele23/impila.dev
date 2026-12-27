<template>
    <div class="ops-inventory" data-cy="ops-inventory-section">
        <BaseCard padding="md">
            <div class="ops-card-head">
                <div class="ops-card-heading">
                    <h2 class="section-label ops-card-title">{{ t("ops.inventory.title") }}</h2>
                    <p class="ops-desc">{{ t("ops.inventory.description") }}</p>
                </div>
                <div class="ops-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="loading"
                        :disabled="disabled || loading"
                        data-cy="ops-inventory-refresh"
                        @click="emit('refresh')"
                    >
                        {{ t("ops.inventory.refresh") }}
                    </BaseButton>
                </div>
            </div>
            <p v-if="loading && inventory.length === 0" class="ops-state" role="status" data-cy="ops-inventory-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </p>
            <div v-else-if="error" class="ops-error" role="alert" data-cy="ops-inventory-error">
                <Icon name="alert" :size="14" />
                <span class="ops-error-text">{{ error }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="disabled || loading" @click="emit('refresh')">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <BaseEmptyState
                v-else-if="inventory.length === 0"
                icon="server"
                :title="t('ops.inventory.empty')"
                :description="t('ops.inventory.emptyDescription')"
            />
            <div v-else class="ops-node-grid" :aria-busy="loading ? 'true' : undefined">
                <article
                    v-for="node in inventory"
                    :key="node.nodeId"
                    class="ops-node-card"
                    :data-node-status="node.status"
                    data-cy="ops-inventory-node"
                >
                    <header class="ops-node-head">
                        <div class="ops-node-title">
                            <Icon name="server" :size="15" class="ops-node-icon" />
                            <h3 class="ops-node-name">{{ node.name }}</h3>
                            <BaseBadge :tone="statusTone(node.status)" dot>{{ statusLabel(node.status) }}</BaseBadge>
                        </div>
                        <span class="ops-node-id mono" :title="node.nodeId">{{ node.nodeId }}</span>
                    </header>
                    <dl class="ops-facts">
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.hostname") }}</dt>
                            <dd>{{ node.hostname || "—" }}</dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.platform") }}</dt>
                            <dd>{{ node.platform || "—" }}</dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.cpu") }}</dt>
                            <dd>
                                <span>{{ cpuLabel(node) }}</span>
                                <span v-if="hasMetrics(node) && node.cpuModel" class="ops-fact-sub">{{ node.cpuModel }}</span>
                            </dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.load") }}</dt>
                            <dd>{{ loadLabel(node) }}</dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.stacks") }}</dt>
                            <dd>{{ stacksLabel(node) }}</dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.uptime") }}</dt>
                            <dd>{{ uptimeLabel(node) }}</dd>
                        </div>
                        <div class="ops-fact">
                            <dt>{{ t("ops.inventory.version") }}</dt>
                            <dd class="mono">{{ node.version || t("ops.inventory.versionUnknown") }}</dd>
                        </div>
                    </dl>
                    <section class="ops-meters" :aria-label="t('ops.inventory.capacity')">
                        <div v-if="hasMetrics(node)" class="ops-meter-row">
                            <div class="ops-meter-head">
                                <span>{{ t("ops.inventory.memory") }}</span>
                                <span class="ops-meter-value">{{ memoryLabel(node) }}</span>
                            </div>
                            <div class="ops-meter" role="presentation">
                                <span
                                    class="ops-meter-fill"
                                    :class="meterTone(memoryPercent(node))"
                                    :style="{ width: percentWidth(memoryPercent(node)) }"
                                ></span>
                            </div>
                        </div>
                        <p v-else class="ops-disk-empty">{{ t("ops.inventory.memory") }}: {{ t("ops.inventory.noData") }}</p>
                        <template v-if="node.disk.length > 0">
                            <div v-for="disk in node.disk" :key="disk.path" class="ops-meter-row">
                                <div class="ops-meter-head">
                                    <span class="mono">{{ disk.path }}</span>
                                    <span class="ops-meter-value">{{ diskLabel(disk) }}</span>
                                </div>
                                <div class="ops-meter" role="presentation">
                                    <span
                                        class="ops-meter-fill"
                                        :class="meterTone(disk.usedPercent)"
                                        :style="{ width: percentWidth(disk.usedPercent) }"
                                    ></span>
                                </div>
                            </div>
                        </template>
                        <p v-else class="ops-disk-empty">{{ t("ops.inventory.diskEmpty") }}</p>
                    </section>
                </article>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatBytes, formatDuration } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { OpsInventoryDisk, OpsInventoryNode, OpsInventoryNodeStatus } from "../../lib/ops";

defineProps<{
    inventory: OpsInventoryNode[];
    loading: boolean;
    error: string;
    disabled: boolean;
}>();

const emit = defineEmits<{ (e: "refresh"): void }>();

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

function cpuLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node) || node.cpus <= 0) {
        return node.cpuModel || t("ops.inventory.noData");
    }
    return t("ops.inventory.cpuLabel", { cpus: node.cpus });
}

function loadLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node)) {
        return t("ops.inventory.noData");
    }
    return node.load1.toFixed(2);
}

function stacksLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node)) {
        return t("ops.inventory.noData");
    }
    return t("ops.inventory.stacksLabel", { running: node.runningStacks, total: node.stacks });
}

function uptimeLabel(node: OpsInventoryNode): string {
    if (!hasMetrics(node)) {
        return t("ops.inventory.noData");
    }
    return formatDuration(node.uptimeSeconds * 1000);
}

function memoryPercent(node: OpsInventoryNode): number {
    if (node.totalMemBytes <= 0) {
        return 0;
    }
    const used = Math.min(node.totalMemBytes, Math.max(0, node.totalMemBytes - node.freeMemBytes));
    return Math.round((used / node.totalMemBytes) * 100);
}

function memoryLabel(node: OpsInventoryNode): string {
    if (node.totalMemBytes <= 0) {
        return t("ops.inventory.noData");
    }
    const used = Math.min(node.totalMemBytes, Math.max(0, node.totalMemBytes - node.freeMemBytes));
    return t("ops.inventory.memoryLabel", {
        used: formatBytes(used),
        total: formatBytes(node.totalMemBytes),
        percent: memoryPercent(node),
    });
}

function diskLabel(disk: OpsInventoryDisk): string {
    if (disk.totalBytes <= 0) {
        return t("ops.inventory.noData");
    }
    return t("ops.inventory.diskFree", {
        free: formatBytes(disk.freeBytes),
        total: formatBytes(disk.totalBytes),
        percent: Math.round(disk.usedPercent),
    });
}

function percentWidth(percent: number): string {
    const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
    return clamped + "%";
}

function meterTone(percent: number): string {
    if (percent >= 90) {
        return "is-err";
    }
    if (percent >= 75) {
        return "is-warn";
    }
    return "";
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

.ops-node-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 12px;
    margin-top: 12px;
}

.ops-node-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.ops-node-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-node-title {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
}

.ops-node-icon {
    color: var(--muted);
}

.ops-node-name {
    margin: 0;
    font-size: 13.5px;
    font-weight: 650;
    overflow-wrap: anywhere;
}

.ops-node-id {
    color: var(--muted);
    font-size: 10.5px;
    overflow-wrap: anywhere;
}

.ops-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 8px 14px;
    margin: 0;
}

.ops-fact {
    min-width: 0;
}

.ops-fact dt {
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.ops-fact dd {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 2px 0 0;
    font-size: 12.5px;
    overflow-wrap: anywhere;
}

.ops-fact-sub {
    color: var(--muted);
    font-size: 11px;
}

.ops-meters {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--line-soft);
}

.ops-meter-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.ops-meter-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
}

.ops-meter-head .mono {
    overflow-wrap: anywhere;
}

.ops-meter-value {
    color: var(--muted);
    font-size: 11px;
    text-align: right;
}

.ops-meter {
    height: 6px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--raised);
}

.ops-meter-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
}

.ops-meter-fill.is-warn {
    background: var(--warn);
}

.ops-meter-fill.is-err {
    background: var(--err);
}

.ops-disk-empty {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
}

@media (max-width: 767px) {
    .ops-node-grid {
        grid-template-columns: 1fr;
    }
}
</style>
