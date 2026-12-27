<template>
    <section class="runs-section" :aria-label="t('stacks.backup.runs.title')" data-cy="backup-runs-section">
        <div class="runs-head">
            <h3 class="backup-section-title">{{ t("stacks.backup.runs.title") }}</h3>
            <span v-if="runs.length" class="runs-count">{{ t("stacks.backup.runs.count", runs.length) }}</span>
        </div>
        <p v-if="loading && !runs.length" class="backup-state" role="status" data-cy="backup-runs-loading">
            <BaseSpinner size="sm" />
            <span>{{ t("stacks.backup.runs.loading") }}</span>
        </p>
        <p v-else-if="error" class="backup-error" role="alert" data-cy="backup-runs-error">{{ error }}</p>
        <BaseEmptyState
            v-else-if="!orderedRuns.length"
            icon="clock"
            :title="t('stacks.backup.runs.empty')"
            :description="t('stacks.backup.runs.emptyDescription')"
        />
        <template v-else>
            <ul class="runs-list" :aria-busy="loading ? 'true' : undefined">
                <li
                    v-for="run in orderedRuns"
                    :key="run.id"
                    class="run-row"
                    data-cy="backup-run"
                    :data-run-status="run.status"
                    :data-run-trigger="run.trigger"
                >
                    <div class="run-top">
                        <div class="run-head">
                            <BaseBadge :tone="statusTone(run.status)" dot>{{ statusLabel(run.status) }}</BaseBadge>
                            <BaseBadge tone="neutral">{{ triggerLabel(run.trigger) }}</BaseBadge>
                            <BaseBadge v-if="run.warnings > 0" tone="warn">{{ warningCountLabel(run.warnings) }}</BaseBadge>
                        </div>
                        <span v-if="run.snapshotId" class="run-snapshot mono" :title="run.snapshotId">{{ run.snapshotId }}</span>
                    </div>
                    <div class="run-meta">
                        <span>{{ startedLabel(run) }}</span>
                        <span aria-hidden="true">·</span>
                        <span>{{ finishedLabel(run) }}</span>
                        <template v-if="run.durationMs !== null">
                            <span aria-hidden="true">·</span>
                            <span>{{ t("stacks.backup.runs.duration", { duration: formatDuration(run.durationMs) }) }}</span>
                        </template>
                        <template v-if="run.sizeBytes !== null">
                            <span aria-hidden="true">·</span>
                            <span>{{ t("stacks.backup.runs.size", { size: formatBytes(run.sizeBytes) }) }}</span>
                        </template>
                        <template v-if="run.target">
                            <span aria-hidden="true">·</span>
                            <span>{{ targetLabel(run.target) }}</span>
                        </template>
                    </div>
                    <p v-if="run.error" class="run-error" role="note">
                        <Icon name="alert" :size="14" />
                        <span>{{ run.error }}</span>
                    </p>
                    <div v-if="run.retentionDeleted > 0 || run.retentionError" class="run-retention">
                        <span v-if="run.retentionDeleted > 0">
                            {{ t("stacks.backup.runs.retentionDeleted", run.retentionDeleted) }}
                        </span>
                        <span v-if="run.retentionError" class="run-retention-error">
                            {{ t("stacks.backup.runs.retentionError", { error: run.retentionError }) }}
                        </span>
                    </div>
                </li>
            </ul>
            <div v-if="canLoadMore" class="runs-more">
                <BaseButton
                    size="sm"
                    variant="secondary"
                    :loading="loading"
                    :disabled="loading"
                    data-cy="backup-runs-load-more"
                    @click="loadMore"
                >
                    {{ t("stacks.backup.runs.loadMore") }}
                </BaseButton>
            </div>
        </template>
    </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatBytes, formatDateTime, formatDuration } from "../../lib/format";
import { translateMessage, useI18n } from "../../lib/i18n";
import { listSnapshotRuns } from "../../lib/stack-backup";
import type { SnapshotRun, SnapshotRunStatus, SnapshotRunTrigger, SnapshotTargetInfo } from "../../lib/stack-backup";

const RUNS_PAGE_SIZE = 20;
const RUNS_MAX_LIMIT = 100;

const props = defineProps<{
    endpoint: string;
    stackName: string;
    refreshToken?: number;
    targets?: SnapshotTargetInfo[];
}>();

const { t, locale } = useI18n();

const runs = ref<SnapshotRun[]>([]);
const loading = ref(true);
const error = ref("");
const limit = ref(RUNS_PAGE_SIZE);
const hasMore = ref(false);

let request = 0;

const orderedRuns = computed(() =>
    [...runs.value].sort((a, b) => {
        const left = Date.parse(a.startedAt);
        const right = Date.parse(b.startedAt);
        if (Number.isNaN(left) || Number.isNaN(right) || left === right) {
            return b.id - a.id;
        }
        return right - left;
    }),
);

const canLoadMore = computed(() => hasMore.value && limit.value < RUNS_MAX_LIMIT && !loading.value);

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function loadRuns(): Promise<void> {
    const current = ++request;
    loading.value = true;
    error.value = "";
    const res = await listSnapshotRuns(props.endpoint, props.stackName, limit.value);
    if (current !== request) {
        return;
    }
    loading.value = false;
    if (!res.ok) {
        runs.value = [];
        hasMore.value = false;
        error.value = errorText(res, "stacks.backup.errors.runs");
        return;
    }
    runs.value = res.runs ?? [];
    hasMore.value = runs.value.length >= limit.value && limit.value < RUNS_MAX_LIMIT;
}

function loadMore(): void {
    if (loading.value || limit.value >= RUNS_MAX_LIMIT) {
        return;
    }
    limit.value = Math.min(RUNS_MAX_LIMIT, limit.value + RUNS_PAGE_SIZE);
    void loadRuns();
}

function statusTone(status: SnapshotRunStatus): "ok" | "warn" | "err" | "neutral" | "accent" {
    if (status === "success") {
        return "ok";
    }
    if (status === "failed") {
        return "err";
    }
    if (status === "running") {
        return "accent";
    }
    return "neutral";
}

function statusLabel(status: SnapshotRunStatus): string {
    switch (status) {
        case "success":
            return t("stacks.backup.runs.statusSuccess");
        case "failed":
            return t("stacks.backup.runs.statusFailed");
        case "running":
            return t("stacks.backup.runs.statusRunning");
        default:
            return String(status);
    }
}

function triggerLabel(trigger: SnapshotRunTrigger): string {
    if (trigger === "schedule") {
        return t("stacks.backup.runs.triggerSchedule");
    }
    if (trigger === "manual") {
        return t("stacks.backup.runs.triggerManual");
    }
    return String(trigger);
}

function startedLabel(run: SnapshotRun): string {
    return t("stacks.backup.runs.started", { when: formatDateTime(run.startedAt, locale.value) });
}

function finishedLabel(run: SnapshotRun): string {
    if (run.status === "running" || !run.finishedAt) {
        return t("stacks.backup.runs.inProgress");
    }
    return t("stacks.backup.runs.finished", { when: formatDateTime(run.finishedAt, locale.value) });
}

function warningCountLabel(count: number): string {
    return t("stacks.backup.warningCount", count);
}

function targetLabel(target: string): string {
    if (!target || target === "local") {
        return t("stacks.backup.thisNode");
    }
    const match = (props.targets ?? []).find((item) => item.id === target);
    return match?.label || target;
}

onMounted(() => {
    void loadRuns();
});

watch(
    () => [props.endpoint, props.stackName] as const,
    () => {
        limit.value = RUNS_PAGE_SIZE;
        void loadRuns();
    },
);

watch(
    () => props.refreshToken,
    () => {
        limit.value = RUNS_PAGE_SIZE;
        void loadRuns();
    },
);
</script>

<style scoped>
.runs-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.runs-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.backup-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.runs-count {
    color: var(--muted);
    font-size: 11px;
}

.runs-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.run-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    min-width: 0;
}

.run-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
}

.run-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.run-snapshot {
    color: var(--muted);
    font-size: 11px;
    overflow-wrap: anywhere;
}

.run-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.run-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin: 0;
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.run-error :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.run-retention {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
}

.run-retention-error {
    color: var(--err);
}

.runs-more {
    display: flex;
    justify-content: center;
}

.backup-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.backup-error {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}
</style>
