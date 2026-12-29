<template>
    <DashboardPanel>
        <template #title>{{ $t("appShell.nav.stacks") }}</template>
        <template v-if="state === 'ready'" #meta>
            <span class="count mono">{{ stacks.length }}</span>
        </template>
        <template #actions>
            <RouterLink to="/stacks" class="p-link">
                {{ $t("dashboard.openWorkspace") }}
                <Icon name="chevron-right" :size="12" />
            </RouterLink>
        </template>

        <div v-if="state === 'loading'" class="panel-state" role="status">
            <BaseSpinner size="sm" />
            <span>{{ $t("dashboard.loadingStacks") }}</span>
        </div>

        <div v-else-if="state === 'error'" class="panel-state is-error" role="alert">
            <Icon name="alert" :size="15" />
            <span class="panel-state-text">{{ $t("dashboard.stacksError") }}</span>
            <BaseButton variant="secondary" size="sm" icon="rotate" @click="emit('retry')">{{ $t("dashboard.retry") }}</BaseButton>
        </div>

        <BaseEmptyState
            v-else-if="stacks.length === 0"
            icon="layers"
            :title="$t('dashboard.emptyStacksTitle')"
            :description="$t('dashboard.emptyStacksDescription')"
        >
            <template #action>
                <RouterLink :to="newStackRoute" class="btn btn-primary btn-sm">
                    <Icon name="plus" :size="14" />
                    <span>{{ $t("dashboard.newStack") }}</span>
                </RouterLink>
            </template>
        </BaseEmptyState>

        <div v-else class="stack-list">
            <RouterLink
                v-for="stack in stacks"
                :key="stack.name + '_' + stack.endpoint"
                :to="{ name: 'stack-detail', params: { name: stack.name } }"
                class="ds-row"
            >
                <span class="ds-dot" :class="'tone-' + dotTone(stack.status)" aria-hidden="true"></span>
                <span class="ds-name">{{ stack.name }}</span>
                <span v-if="stack.composeFileName" class="ds-file mono">{{ stack.composeFileName }}</span>
                <BaseBadge v-if="stack.managedKind != null" tone="accent">{{ $t("stacks.managedBadge") }}</BaseBadge>
                <BaseBadge :tone="chipTone(stack.status)" dot>{{ statusLabel(stack.status) }}</BaseBadge>
                <Icon name="chevron-right" :size="14" class="ds-chev" />
            </RouterLink>
        </div>
    </DashboardPanel>
</template>

<script setup lang="ts">
import { RouterLink } from "vue-router";
import { CREATED_FILE, CREATED_STACK, EXITED, RUNNING } from "../../../../common/util-common";
import { useI18n } from "../../lib/i18n";
import type { StackInfo } from "../../lib/types";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import DashboardPanel from "./DashboardPanel.vue";

defineProps<{
    stacks: StackInfo[];
    state: "loading" | "ready" | "error";
}>();

const emit = defineEmits<{
    (e: "retry"): void;
}>();

const { t } = useI18n();
const newStackRoute = {
    path: "/stacks",
    query: { new: "1" },
};

function statusLabel(status: number): string {
    if (status === RUNNING) {
        return t("active");
    }
    if (status === CREATED_FILE || status === CREATED_STACK) {
        return t("inactive");
    }
    if (status === EXITED) {
        return t("exited");
    }
    return t("dashboard.status.unknown");
}

function chipTone(status: number): "ok" | "warn" | "neutral" {
    if (status === RUNNING) {
        return "ok";
    }
    if (status === EXITED) {
        return "warn";
    }
    return "neutral";
}

function dotTone(status: number): "ok" | "warn" | "mute" {
    if (status === RUNNING) {
        return "ok";
    }
    if (status === EXITED) {
        return "warn";
    }
    return "mute";
}
</script>

<style scoped>
.count {
    color: var(--subtle);
    font-size: 10.5px;
}

.p-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--accent);
    font-size: 11.5px;
    font-weight: 500;
    white-space: nowrap;
}

.p-link:hover {
    text-decoration: underline;
}

.stack-list {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.ds-row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    height: 40px;
    padding: 0 14px;
    border-top: 1px solid var(--line-soft);
    color: var(--ink);
    text-align: left;
}

.ds-row:first-child {
    border-top: 0;
}

.ds-row:hover {
    background: var(--raised);
}

.ds-dot {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 50%;
    background: var(--subtle);
}

.ds-dot.tone-ok {
    background: var(--ok);
}

.ds-dot.tone-warn {
    background: var(--warn);
}

.ds-dot.tone-mute {
    background: var(--subtle);
}

.ds-name {
    flex: none;
    width: 134px;
    font-size: 13px;
    font-weight: 550;
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ds-file {
    flex: 1;
    min-width: 0;
    font-size: 10.5px;
    color: var(--subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ds-chev {
    color: var(--subtle);
}

.panel-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 120px;
    padding: 18px 14px;
    color: var(--muted);
    font-size: 12px;
}

.panel-state.is-error {
    color: var(--err);
}

.panel-state-text {
    flex: 0 1 auto;
    text-align: center;
}

@media (max-width: 1180px) {
    .ds-file {
        display: none;
    }

    .ds-name {
        flex: 1;
        width: auto;
        min-width: 0;
    }
}

@media (max-width: 900px) {
    .ds-row {
        height: 46px;
        padding: 0 12px;
    }

    .p-link {
        min-height: 40px;
        margin: -8px -6px -8px 0;
        padding: 0 6px;
    }
}

@media (max-width: 420px) {
    .ds-row {
        gap: 8px;
    }
}
</style>
