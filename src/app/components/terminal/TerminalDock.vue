<template>
    <section class="term-dock" :class="{ 'is-collapsed': collapsed }" :aria-label="t('terminalView.dock.title')">
        <div class="term-bar">
            <div class="term-bar-fields">
                <span class="label">{{ t("terminalView.dock.title") }}</span>
                <BaseSelect
                    v-if="services.length > 0"
                    :model-value="selectedService"
                    :options="serviceOptions"
                    class="term-select-sm"
                    :aria-label="t('terminalView.tab.service')"
                    :title="t('terminalView.tab.service')"
                    @update:model-value="onServiceChange"
                />
                <span v-else class="term-status-text">{{
                    loading ? t("terminalView.tab.loadingServices") : t("terminalView.tab.noServices")
                }}</span>
                <span class="term-meta mono">{{ shellLabel }}</span>
            </div>
            <div class="term-bar-actions">
                <BaseIconButton
                    v-if="!collapsed"
                    icon="trash"
                    :label="t('terminalView.dock.clear')"
                    :disabled="!canUse"
                    @click="clearTerminal"
                />
                <BaseIconButton
                    icon="chevron-down"
                    :label="collapsed ? t('terminalView.dock.expand') : t('terminalView.dock.collapse')"
                    :aria-expanded="collapsed ? 'false' : 'true'"
                    :class="{ 'term-chevron-up': collapsed }"
                    @click="toggleCollapsed"
                />
            </div>
        </div>
        <div v-if="!collapsed" class="term-dock-body">
            <TerminalConsole
                v-if="terminalName"
                ref="consoleRef"
                :key="terminalName"
                :name="terminalName"
                :endpoint="endpoint"
                mode="interactive"
                :stack-name="stack.name"
                :service-name="selectedService"
                :font-size="12"
                :output-label="t('terminalView.tab.outputLabel')"
                @state="onState"
            />
            <div v-else class="term-body-empty">
                <BaseSpinner v-if="loading" size="sm" />
                <span>{{ loading ? t("terminalView.tab.loadingServices") : t("terminalView.tab.noServices") }}</span>
            </div>
        </div>
    </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import TerminalConsole from "./TerminalConsole.vue";
import { useStackServices } from "./useStackServices";
import { useI18n } from "../../lib/i18n";
import { getContainerExecTerminalName } from "../../../../common/util-common";
import type { StackInfo } from "../../lib/types";
import type { TerminalState } from "./terminal-types";
import "./terminal.css";

const COLLAPSED_KEY = "terminalView.dockCollapsed";

const props = defineProps<{ stack: StackInfo }>();
const { t } = useI18n();
const { services, loading } = useStackServices(() => props.stack);

const endpoint = computed(() => props.stack.endpoint || "");
const selectedService = ref("");
const collapsed = ref(readCollapsed());
const state = ref<TerminalState>("joining");
const consoleRef = ref<InstanceType<typeof TerminalConsole> | null>(null);

const terminalName = computed(() => {
    if (!selectedService.value) {
        return "";
    }
    return getContainerExecTerminalName(endpoint.value, props.stack.name, selectedService.value, 0);
});

const serviceOptions = computed(() =>
    services.value.map((service) => ({
        value: service,
        label: service,
    })),
);

const canUse = computed(() => state.value === "ready" || state.value === "ended");
const shellLabel = computed(() => t("terminalView.shells.bash"));

function readCollapsed(): boolean {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
}

function toggleCollapsed(): void {
    collapsed.value = !collapsed.value;
    localStorage.setItem(COLLAPSED_KEY, collapsed.value ? "1" : "0");
}

function onServiceChange(value: string): void {
    selectedService.value = value;
    state.value = "joining";
}

function onState(next: TerminalState): void {
    state.value = next;
}

function clearTerminal(): void {
    consoleRef.value?.clear();
}

watch(
    services,
    (list) => {
        if (list.length === 0) {
            selectedService.value = "";
            return;
        }
        if (!list.includes(selectedService.value)) {
            selectedService.value = list[0] ?? "";
        }
    },
    { immediate: true },
);

watch(terminalName, () => {
    state.value = "joining";
});
</script>

<style scoped>
.term-chevron-up :deep(.icon) {
    transform: rotate(180deg);
}
</style>
