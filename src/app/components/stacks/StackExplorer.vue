<template>
    <aside class="explorer" :aria-label="$t('stacks.explorer.title')">
        <label class="exp-search">
            <Icon name="search" :size="14" class="exp-search-icon" />
            <input
                ref="searchInput"
                v-model="search"
                type="search"
                autocomplete="off"
                :placeholder="$t('stacks.explorer.search')"
                :aria-label="$t('stacks.explorer.search')"
            />
            <button v-if="search" type="button" class="exp-clear" :aria-label="$t('stacks.explorer.clear')" @click="search = ''">
                <Icon name="x" :size="13" />
            </button>
            <kbd v-else aria-hidden="true">/</kbd>
        </label>

        <div class="exp-head">
            <span class="section-label">{{ $t("stacks.explorer.title") }}</span>
            <span class="exp-count">{{ stackList.length }}</span>
            <span class="exp-head-spacer"></span>
            <button
                type="button"
                class="icon-btn exp-refresh"
                :aria-label="$t('stacks.explorer.refresh')"
                :title="$t('stacks.explorer.refresh')"
                :disabled="loading"
                @click="refresh"
            >
                <BaseSpinner v-if="loading" size="sm" />
                <Icon v-else name="rotate" :size="15" />
            </button>
        </div>

        <nav class="stack-list" :aria-label="$t('stacks.explorer.listLabel')">
            <div v-if="loading && stackList.length === 0" class="exp-state">
                <BaseSpinner size="sm" :label="$t('stacks.explorer.loading')" />
                <span>{{ $t("stacks.explorer.loading") }}</span>
            </div>
            <p v-else-if="filteredStacks.length === 0" class="exp-state">
                {{ search ? $t("stacks.explorer.noResults") : $t("stacks.explorer.empty") }}
            </p>
            <template v-else>
                <RouterLink
                    v-for="stack in filteredStacks"
                    :key="stack.name"
                    :to="stackPath(stack)"
                    class="stack-row"
                    :class="{ 'is-active': isSelected(stack) }"
                >
                    <span class="status-dot" :class="'tone-' + toneFor(stack.status)" aria-hidden="true"></span>
                    <span class="s-name">{{ stack.name }}</span>
                    <BaseBadge v-if="stack.managedKind != null" tone="accent">{{ $t("stacks.managedBadge") }}</BaseBadge>
                    <span v-if="stack.tags?.length" class="s-tags">
                        <span v-for="tag in stack.tags" :key="tag" class="s-tag">{{ tag }}</span>
                    </span>
                    <BaseSpinner v-if="stack.operation" size="sm" :label="$t('operationRunning')" />
                    <span class="s-count">{{ countLabel(stack) }}</span>
                </RouterLink>
            </template>
        </nav>

        <button type="button" class="ghost-add" :aria-label="$t('stacks.explorer.newStack')" @click="openNew">
            <Icon name="plus" :size="15" />
            <span>{{ $t("compose") }}</span>
        </button>

        <div class="exp-foot">
            <span class="mono exp-root" :title="$t('stacks.explorer.rootTitle')">{{ STACKS_ROOT }}</span>
            <span v-if="hasStats" class="exp-foot-r">
                <span class="foot-dot" aria-hidden="true"></span>
                <span>{{ $t("stacks.containerCount", hostStats.containerCount) }}</span>
            </span>
        </div>
    </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { nodes } from "../../stores/nodes";
import { requestStackList, stackListLoading, stackNamesByEndpoint, stacksForEndpoint } from "../../stores/stacks";
import type { StackInfo } from "../../lib/types";
import {
    STACKS_ROOT,
    ensureServiceCount,
    hasHostStats,
    hostStatsFor,
    invalidateServiceCount,
    orderedStacksForEndpoint,
    serviceCountFor,
    stackStatusDisplay,
} from "./stackWorkspace";

const route = useRoute();
const router = useRouter();

const search = ref("");
const searchInput = ref<HTMLInputElement | null>(null);

const endpoint = computed(() => nodes.currentEndpoint);
const loading = computed(() => !!stackListLoading[endpoint.value]);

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

const hasStats = computed(() => hasHostStats(endpoint.value));
const hostStats = computed(() => hostStatsFor(endpoint.value));

function toneFor(status: number): string {
    return stackStatusDisplay(status).tone;
}

function countLabel(stack: StackInfo): string {
    const count = serviceCountFor(stack);
    return count === undefined ? "" : String(count);
}

function stackPath(stack: StackInfo): string {
    return "/stacks/" + encodeURIComponent(stack.name);
}

function isSelected(stack: StackInfo): boolean {
    return route.name === "stack-detail" && route.params.name === stack.name;
}

function openNew(): void {
    void router.push({
        query: {
            ...route.query,
            new: "1",
        },
    });
}

async function refresh(): Promise<void> {
    for (const stack of stackList.value) {
        invalidateServiceCount(stack);
    }
    await requestStackList(endpoint.value);
    for (const stack of stackList.value) {
        void ensureServiceCount(stack);
    }
}

function onGlobalKeydown(event: KeyboardEvent): void {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) {
        return;
    }
    const target = event.target as HTMLElement | null;
    if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)
    ) {
        return;
    }
    event.preventDefault();
    searchInput.value?.focus();
}

onMounted(() => {
    document.addEventListener("keydown", onGlobalKeydown);
});

onBeforeUnmount(() => {
    document.removeEventListener("keydown", onGlobalKeydown);
});

// Fetch service counts for newly listed stacks.
watch(
    filteredStacks,
    (list) => {
        for (const stack of list) {
            void ensureServiceCount(stack);
        }
    },
    {
        immediate: true,
    },
);
</script>

<style scoped>
.explorer {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--surface);
    border-right: 1px solid var(--line);
}

.exp-search {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    margin: 10px 10px 6px;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--field);
    color: var(--muted);
    cursor: text;
}

.exp-search:focus-within {
    border-color: var(--accent-line);
    box-shadow: 0 0 0 2px var(--accent-soft);
}

.exp-search-icon {
    color: var(--muted);
}

.exp-search input {
    flex: 1;
    min-width: 0;
    height: 28px;
    padding: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
}

.exp-search input::placeholder {
    color: var(--subtle);
}

.exp-search input::-webkit-search-cancel-button {
    display: none;
}

.exp-search kbd {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 18px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 3px;
    background: var(--raised);
    color: var(--subtle);
    font-family: var(--font-mono);
    font-size: 10px;
    line-height: 1;
}

.exp-clear {
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 20px;
    flex: none;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--muted);
}

.exp-clear:hover {
    background: var(--raised);
    color: var(--ink);
}

.exp-head {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 8px 8px 4px 14px;
}

.exp-count {
    color: var(--subtle);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

.exp-head-spacer {
    flex: 1 1 auto;
}

.exp-refresh {
    width: 26px;
    height: 26px;
}

.exp-refresh:disabled {
    opacity: 0.6;
    cursor: default;
}

.stack-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 0 6px 6px;
}

.exp-state {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 10px 8px;
    color: var(--subtle);
    font-size: 11.5px;
    line-height: 1.4;
}

.stack-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 36px;
    flex: none;
    padding: 0 8px;
    border-radius: 5px;
    color: var(--ink);
    font-size: 13px;
    text-align: left;
    text-decoration: none;
    transition: background 0.14s ease;
}

.stack-row:hover {
    background: var(--raised);
}

.stack-row:focus-visible {
    outline-offset: -2px;
}

.stack-row .s-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.stack-row .s-count {
    flex: none;
    color: var(--subtle);
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
}

.stack-row.is-active {
    background: var(--sel);
    color: var(--ink);
    font-weight: 600;
    box-shadow: inset 2px 0 0 var(--accent);
}

.stack-row.is-active .s-count {
    color: var(--muted);
}

.status-dot {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 50%;
    background: var(--subtle);
}

.status-dot.tone-ok {
    background: var(--ok);
}

.status-dot.tone-warn {
    background: var(--warn);
}

.status-dot.tone-err {
    background: var(--err);
}

.status-dot.tone-accent {
    background: var(--accent);
}

.ghost-add {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    flex: none;
    margin: 6px 10px 8px;
    border: 1px dashed var(--line);
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
    transition:
        color 0.16s ease,
        border-color 0.16s ease,
        background 0.16s ease;
}

.ghost-add:hover {
    color: var(--accent);
    border-color: var(--accent-line);
    background: var(--accent-soft);
}

.exp-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex: none;
    margin-top: auto;
    padding: 9px 14px;
    border-top: 1px solid var(--line);
    color: var(--subtle);
    font-size: 10px;
    letter-spacing: 0.01em;
    white-space: nowrap;
}

.exp-root {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
}

.exp-foot-r {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
}

.foot-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--subtle);
}
.s-tags {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 3px;
    min-width: 0;
}

.s-tag {
    padding: 1px 4px;
    border: 1px solid var(--line);
    border-radius: 3px;
    color: var(--muted);
    font-size: 9.5px;
    line-height: 1.3;
}
</style>
