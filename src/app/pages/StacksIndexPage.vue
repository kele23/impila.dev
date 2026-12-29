<template>
    <div v-if="isMobile" class="m-main stacks-mobile">
        <div class="m-pagehead">
            <div class="m-title">
                <h1>{{ $t("appShell.nav.stacks") }}</h1>
                <span class="m-count">{{ stackList.length }}</span>
            </div>
            <BaseButton variant="primary" icon="plus" @click="openNew">{{ $t("compose") }}</BaseButton>
        </div>
        <div class="m-search">
            <Icon name="search" :size="16" />
            <input
                v-model="search"
                type="search"
                autocomplete="off"
                :placeholder="$t('stacks.explorer.search')"
                :aria-label="$t('stacks.explorer.search')"
            />
            <button v-if="search" type="button" class="m-search-clear" :aria-label="$t('stacks.explorer.clear')" @click="search = ''">
                <Icon name="x" :size="15" />
            </button>
        </div>
        <div class="m-list">
            <div v-if="loading && stackList.length === 0" class="m-state">
                <BaseSpinner size="sm" :label="$t('stacks.explorer.loading')" />
                <span>{{ $t("stacks.explorer.loading") }}</span>
            </div>
            <p v-else-if="filteredStacks.length === 0" class="m-state">
                {{ search ? $t("stacks.explorer.noResults") : $t("stacks.explorer.empty") }}
            </p>
            <template v-else>
                <RouterLink
                    v-for="stack in filteredStacks"
                    :key="stack.name"
                    :to="'/stacks/' + encodeURIComponent(stack.name)"
                    class="m-stack-row"
                >
                    <span class="dot" :class="'tone-' + toneFor(stack.status)" aria-hidden="true"></span>
                    <span class="msr-body">
                        <span class="msr-name">{{ stack.name }}</span>
                        <span class="msr-path mono">{{ stackDir(stack.name) }}</span>
                        <span v-if="stack.managedKind != null" class="msr-managed">
                            <BaseBadge tone="accent">{{ $t("stacks.managedBadge") }}</BaseBadge>
                        </span>
                        <BackupStatusBadge
                            v-if="backupStatusLoaded"
                            class="msr-backup"
                            :status="backupStatuses[stack.name] ?? null"
                            data-cy="stack-backup-status"
                        />
                    </span>
                    <span class="msr-count">{{ countLabel(stack) }}</span>
                    <Icon name="chevron-right" :size="16" class="msr-chev" />
                </RouterLink>
            </template>
        </div>

        <div class="m-host panel">
            <div class="p-head">
                <span class="section-label">{{ $t("stacks.host.title") }}</span>
                <span class="p-head-spacer"></span>
                <BaseBadge :tone="hostStatusTone" dot>{{ hostStatusLabel }}</BaseBadge>
            </div>
            <div class="mh-body">
                <div class="mh-row">
                    <span class="mh-lab">{{ $t("CPU") }}</span>
                    <div class="bar"><i :style="{ width: cpuBarWidth }"></i></div>
                    <span class="mh-val">{{ hostCpuLabel }}</span>
                </div>
                <div class="mh-row">
                    <span class="mh-lab">{{ $t("memory") }}</span>
                    <div class="bar"><i :style="{ width: memoryBarWidth }"></i></div>
                    <span class="mh-val">{{ hostMemoryLabel }}</span>
                </div>
            </div>
            <div class="mh-foot">
                <span>{{ footerLeft }}</span>
                <a
                    v-if="hasNewVersion"
                    class="mh-upd"
                    :href="releasesUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    :title="$t('appShell.update.label', { version: appInfo.latestVersion || '' })"
                >
                    <span class="upd-dot" aria-hidden="true"></span>
                    <span>{{ $t("appShell.update.available", { version: appInfo.latestVersion || "" }) }}</span>
                </a>
            </div>
        </div>
    </div>

    <div v-else class="stacks-index">
        <div class="page-wrap">
            <BaseCard v-if="!loading && stackList.length === 0" padding="lg">
                <BaseEmptyState icon="layers" :title="$t('stacks.explorer.empty')" :description="$t('stacks.explorer.emptyBody')">
                    <template #action>
                        <BaseButton variant="primary" icon="plus" @click="openNew">{{ $t("compose") }}</BaseButton>
                    </template>
                </BaseEmptyState>
            </BaseCard>
            <div v-else-if="stackList.length === 0" class="index-state">
                <BaseSpinner size="md" :label="$t('stacks.explorer.loading')" />
                <p>{{ $t("stacks.explorer.loading") }}</p>
            </div>
            <div v-else class="index-state">
                <p>{{ $t("stacks.explorer.select") }}</p>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseCard from "../components/ui/BaseCard.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import BackupStatusBadge from "../components/stacks/BackupStatusBadge.vue";
import { useI18n } from "../lib/i18n";
import { appInfo, hasNewVersion } from "../stores/app-info";
import { currentNode, nodes } from "../stores/nodes";
import { backupStatusByEndpoint, refreshBackupStatuses, stackListLoading, stackNamesByEndpoint, stacksForEndpoint } from "../stores/stacks";
import type { StackInfo } from "../lib/types";
import { useMobile } from "../components/stacks/useMobile";
import {
    consumeIndexAutoSelectSuppression,
    ensureServiceCount,
    formatHostCpu,
    formatHostMemory,
    hasHostStats,
    hostStatsFor,
    isNewStackQuery,
    orderedStacksForEndpoint,
    serviceCountFor,
    stackDir,
    stackStatusDisplay,
} from "../components/stacks/stackWorkspace";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const isMobile = useMobile();

const releasesUrl = "https://github.com/kele23/impila.dev/releases";

const search = ref("");
const endpoint = computed(() => nodes.currentEndpoint);

const stackList = computed<StackInfo[]>(() =>
    orderedStacksForEndpoint(endpoint.value, stacksForEndpoint(endpoint.value), stackNamesByEndpoint[endpoint.value]),
);

const filteredStacks = computed<StackInfo[]>(() => {
    const query = search.value.trim().toLowerCase();
    if (!query) {
        return stackList.value;
    }
    return stackList.value.filter((stack) => stack.name.toLowerCase().includes(query));
});

const loading = computed(() => !!stackListLoading[endpoint.value]);
const hostLoaded = computed(() => hasHostStats(endpoint.value));
const host = computed(() => hostStatsFor(endpoint.value));

const backupStatuses = computed(() => backupStatusByEndpoint[endpoint.value] ?? {});
const backupStatusLoaded = computed(() => backupStatusByEndpoint[endpoint.value] !== undefined);

const hostStatusTone = computed<"ok" | "warn" | "neutral">(() => {
    const status = currentNode.value.status;
    if (status === "online") {
        return "ok";
    }
    if (status === "connecting") {
        return "warn";
    }
    return "neutral";
});

const hostStatusLabel = computed(() => {
    const status = currentNode.value.status;
    if (status === "online") {
        return t("stacks.host.online");
    }
    if (status === "connecting") {
        return t("stacks.host.connecting");
    }
    return t("stacks.host.offline");
});

const hostCpuLabel = computed(() => (hostLoaded.value ? formatHostCpu(host.value.cpuPercent) : "—"));
const hostMemoryLabel = computed(() => (hostLoaded.value ? formatHostMemory(host.value.memUsedBytes, host.value.memLimitBytes) : "—"));

function barWidth(percent: number): string {
    const clamped = Math.min(100, Math.max(0, percent));
    return clamped + "%";
}

const cpuBarWidth = computed(() => (hostLoaded.value ? barWidth(host.value.cpuPercent) : "0%"));
const memoryBarWidth = computed(() => {
    if (!hostLoaded.value || host.value.memLimitBytes <= 0) {
        return "0%";
    }
    return barWidth((host.value.memUsedBytes / host.value.memLimitBytes) * 100);
});

const footerLeft = computed(() => {
    if (hostLoaded.value) {
        return t("stacks.containerCount", host.value.containerCount) + " · " + t("stacks.stackCount", stackList.value.length);
    }
    return t("stacks.stackCount", stackList.value.length);
});

function toneFor(status: number): string {
    return stackStatusDisplay(status).tone;
}

function countLabel(stack: StackInfo): string {
    const count = serviceCountFor(stack);
    return count === undefined ? "" : t("stacks.serviceCount", count);
}

function openNew(): void {
    void router.push({
        query: {
            ...route.query,
            new: "1",
        },
    });
}

watch(
    endpoint,
    (value) => {
        void refreshBackupStatuses(value);
    },
    { immediate: true },
);

watch(
    [isMobile, filteredStacks],
    () => {
        if (!isMobile.value) {
            return;
        }
        for (const stack of filteredStacks.value) {
            void ensureServiceCount(stack);
        }
    },
    {
        immediate: true,
    },
);

// Desktop: /stacks opens the workspace on the first stack (mockup A), keeping
// /stacks after a delete via the one-shot suppression.
watch(
    [isMobile, stackList, () => route.query.new],
    () => {
        if (isMobile.value || route.name !== "stacks") {
            return;
        }
        if (isNewStackQuery(route.query.new)) {
            return;
        }
        if (consumeIndexAutoSelectSuppression()) {
            return;
        }
        const first = stackList.value[0];
        if (!first) {
            return;
        }
        void router.replace({
            name: "stack-detail",
            params: {
                name: first.name,
            },
            query: route.query,
        });
    },
    {
        immediate: true,
    },
);
</script>

<style scoped>
.stacks-mobile {
    padding: 14px 12px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.m-pagehead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
}

.m-title {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
}

.m-title h1 {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
}

.m-count {
    padding: 2px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--raised);
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.2;
}

.m-pagehead .btn {
    height: 40px;
    padding: 0 13px;
    font-size: 13px;
}

.m-search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 42px;
    padding: 0 4px 0 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    color: var(--muted);
}

.m-search:focus-within {
    border-color: var(--accent-line);
    box-shadow: 0 0 0 2px var(--accent-soft);
}

.m-search input {
    flex: 1;
    min-width: 0;
    height: 40px;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--ink);
    font-size: 13px;
}

.m-search input::placeholder {
    color: var(--subtle);
}

.m-search input::-webkit-search-cancel-button {
    display: none;
}

.m-search-clear {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    flex: none;
    padding: 0;
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--muted);
}

.m-list {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    overflow: hidden;
}

.m-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    margin: 0;
    padding: 18px 12px;
    color: var(--subtle);
    font-size: 12px;
    text-align: center;
}

.m-stack-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    min-height: 64px;
    padding: 11px 12px;
    border-top: 1px solid var(--line-soft);
    background: transparent;
    color: var(--ink);
    text-align: left;
    text-decoration: none;
}

.m-stack-row:first-child {
    border-top: 0;
}

.m-stack-row:active {
    background: var(--raised);
}

.m-stack-row .dot {
    width: 7px;
    height: 7px;
    flex: none;
    margin-top: 7px;
    border-radius: 50%;
    background: var(--subtle);
}

.m-stack-row .dot.tone-ok {
    background: var(--ok);
}

.m-stack-row .dot.tone-warn {
    background: var(--warn);
}

.m-stack-row .dot.tone-err {
    background: var(--err);
}

.m-stack-row .dot.tone-accent {
    background: var(--accent);
}

.msr-body {
    flex: 1;
    min-width: 0;
    display: block;
}

.msr-name {
    display: block;
    color: var(--ink);
    font-size: 14px;
    font-weight: 550;
    letter-spacing: -0.005em;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.msr-path {
    display: block;
    margin-top: 3px;
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.45;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.msr-managed {
    display: block;
    margin-top: 4px;
}

.msr-backup {
    margin-top: 4px;
    max-width: 100%;
}

.msr-count {
    flex: none;
    margin-top: 1px;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.msr-chev {
    flex: none;
    margin-top: 2px;
    color: var(--subtle);
}

.m-host .p-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 38px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
}

.p-head-spacer {
    flex: 1 1 auto;
}

.mh-body {
    padding: 8px 12px 6px;
}

.mh-row {
    display: grid;
    grid-template-columns: 56px minmax(0, 1fr) 92px;
    align-items: center;
    gap: 10px;
    height: 30px;
}

.mh-lab {
    color: var(--muted);
    font-size: 11.5px;
}

.bar {
    height: 5px;
    border-radius: 3px;
    background: var(--raised);
    overflow: hidden;
}

.bar > i {
    display: block;
    height: 100%;
    border-radius: 3px;
    background: var(--accent);
    transition: width 0.2s ease;
}

.mh-val {
    color: var(--ink);
    font-size: 10.5px;
    text-align: right;
    white-space: nowrap;
}

.mh-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 2px 8px 2px 12px;
    border-top: 1px solid var(--line-soft);
    color: var(--muted);
    font-size: 11px;
}

.mh-upd {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
    min-height: 40px;
    padding: 0 4px;
    color: var(--warn);
    font-size: 11px;
    font-weight: 500;
    white-space: nowrap;
}

.upd-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--warn);
}

.stacks-index {
    height: 100%;
    overflow-y: auto;
}

.index-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 48px 16px;
    color: var(--muted);
    font-size: 12.5px;
    text-align: center;
}

.index-state p {
    margin: 0;
}
</style>
