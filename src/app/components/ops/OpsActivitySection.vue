<template>
    <div class="ops-activity" data-cy="ops-activity-section">
        <BaseCard padding="md">
            <div class="ops-card-head">
                <div class="ops-card-heading">
                    <h2 class="section-label ops-card-title">{{ t("ops.activity.title") }}</h2>
                    <p class="ops-desc">{{ t("ops.activity.description") }}</p>
                </div>
                <div class="ops-head-actions">
                    <BaseSelect
                        :model-value="String(limit)"
                        :options="limitOptions"
                        :disabled="disabled || loading"
                        :aria-label="t('ops.activity.limit')"
                        data-cy="ops-runs-limit"
                        @update:model-value="onLimitChange"
                    />
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="loading"
                        :disabled="disabled || loading"
                        data-cy="ops-runs-refresh"
                        @click="emit('refresh')"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>
            <p v-if="loading && runs.length === 0" class="ops-state" role="status" data-cy="ops-runs-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </p>
            <div v-else-if="error" class="ops-error" role="alert" data-cy="ops-runs-error">
                <Icon name="alert" :size="14" />
                <span class="ops-error-text">{{ error }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="disabled || loading" @click="emit('refresh')">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <BaseEmptyState
                v-else-if="runs.length === 0"
                icon="clock"
                :title="t('ops.activity.empty')"
                :description="t('ops.activity.emptyDescription')"
            />
            <div v-else class="ops-table-wrap">
                <table class="ops-table" :aria-label="t('ops.activity.title')" :aria-busy="loading ? 'true' : undefined">
                    <thead>
                        <tr>
                            <th scope="col">{{ t("ops.activity.columns.kind") }}</th>
                            <th scope="col">{{ t("ops.activity.columns.stack") }}</th>
                            <th scope="col">{{ t("ops.activity.columns.status") }}</th>
                            <th scope="col">{{ t("ops.activity.columns.time") }}</th>
                            <th scope="col">{{ t("ops.activity.columns.detail") }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="run in runs" :key="run.id" :data-run-status="run.status" data-cy="ops-run-row">
                            <td><BaseBadge tone="neutral" :title="run.kind">{{ kindLabel(run.kind) }}</BaseBadge></td>
                            <td class="ops-cell-stack mono">{{ run.stackName || "—" }}</td>
                            <td>
                                <BaseBadge :tone="statusTone(run.status)" dot>{{ statusLabel(run.status) }}</BaseBadge>
                            </td>
                            <td class="ops-cell-time">
                                <span>{{ timeLabel(run.startedAt) }}</span>
                                <span v-if="run.durationMs !== null" class="ops-cell-sub">
                                    {{ t("ops.activity.duration", { duration: formatDuration(run.durationMs) }) }}
                                </span>
                            </td>
                            <td class="ops-cell-detail">{{ run.detail || "—" }}</td>
                        </tr>
                    </tbody>
                </table>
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
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatDateTime, formatDuration } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { OPS_LIST_MAX_LIMIT } from "../../lib/ops";
import type { OpsRun } from "../../lib/ops";
import type { SelectOption } from "../../lib/types";

defineProps<{
    runs: OpsRun[];
    loading: boolean;
    error: string;
    limit: number;
    disabled: boolean;
}>();

const emit = defineEmits<{
    (e: "refresh"): void;
    (e: "update:limit", value: number): void;
}>();

const { t, locale } = useI18n();

const RUN_KINDS = new Set(["prune", "update-check", "update", "heal", "rollback", "placement", "self-update", "auto-sleep"]);
const KNOWN_RUN_STATUSES = new Set([
    "success",
    "failed",
    "running",
    "available",
    "updated",
    "rolled-back",
    "rollback-failed",
    "healed",
    "started",
    "refused",
]);
const LIMIT_CHOICES = [25, 50, 100, OPS_LIST_MAX_LIMIT];

const limitOptions = computed<SelectOption[]>(() =>
    LIMIT_CHOICES.map((count) => ({
        value: String(count),
        label: t("ops.activity.limitOption", { count }),
    })),
);

function onLimitChange(raw: string): void {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) {
        emit("update:limit", value);
    }
}

function kindLabel(kind: string): string {
    return RUN_KINDS.has(kind) ? t("ops.kinds." + kind) : kind;
}

function statusTone(status: string): "ok" | "err" | "warn" | "accent" | "neutral" {
    if (status === "success" || status === "updated" || status === "healed") {
        return "ok";
    }
    if (status === "failed" || status === "rollback-failed") {
        return "err";
    }
    if (status === "available" || status === "rolled-back" || status === "refused") {
        return "warn";
    }
    if (status === "running" || status === "started") {
        return "accent";
    }
    return "neutral";
}

function statusLabel(status: string): string {
    return KNOWN_RUN_STATUSES.has(status) ? t("ops.activity.status." + status) : status;
}

function timeLabel(value: string): string {
    return formatDateTime(value, locale.value) || value;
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

.ops-head-actions select {
    width: 150px;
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

.ops-table-wrap {
    margin-top: 12px;
    overflow-x: auto;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
}

.ops-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
}

.ops-table th,
.ops-table td {
    padding: 8px 12px;
    border-bottom: 1px solid var(--line-soft);
    text-align: left;
    vertical-align: top;
}

.ops-table th {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    white-space: nowrap;
}

.ops-table tbody tr:last-child td {
    border-bottom: 0;
}

.ops-cell-stack {
    overflow-wrap: anywhere;
}

.ops-cell-time {
    display: flex;
    flex-direction: column;
    gap: 2px;
    white-space: nowrap;
    color: var(--muted);
}

.ops-cell-sub {
    font-size: 11px;
}

.ops-cell-detail {
    min-width: 160px;
    max-width: 340px;
    overflow-wrap: anywhere;
    color: var(--muted);
}

@media (max-width: 767px) {
    .ops-head-actions {
        width: 100%;
    }

    .ops-head-actions select {
        flex: 1;
        width: auto;
    }
}
</style>
