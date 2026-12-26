<template>
    <section class="term-tab" :aria-label="t('terminalView.tab.title')">
        <div class="term-panel">
            <div class="term-bar">
                <div class="term-bar-fields">
                    <span class="label">{{ t("terminalView.tab.title") }}</span>
                    <BaseSelect
                        v-if="services.length > 0"
                        :model-value="selectedService"
                        :options="serviceOptions"
                        class="term-select term-select-service"
                        :aria-label="t('terminalView.tab.service')"
                        :title="t('terminalView.tab.service')"
                        @update:model-value="onServiceChange"
                    />
                    <span v-else class="term-status-text">{{
                        loading ? t("terminalView.tab.loadingServices") : t("terminalView.tab.noServices")
                    }}</span>
                    <BaseSelect
                        v-if="services.length > 0"
                        :model-value="selectedShell"
                        :options="shellOptions"
                        class="term-select term-select-shell"
                        :aria-label="t('terminalView.tab.shell')"
                        :title="t('terminalView.tab.shell')"
                        @update:model-value="onShellChange"
                    />
                </div>
                <div class="term-bar-actions">
                    <BaseIconButton icon="search" :label="t('terminalView.tab.search')" :disabled="!canUseConsole" @click="openSearch" />
                    <BaseButton :icon="copied ? 'check' : 'copy'" :disabled="!canUseConsole" @click="copyOutput">{{
                        copyLabel
                    }}</BaseButton>
                    <BaseButton icon="trash" :disabled="!canUseConsole" @click="clearTerminal">{{
                        t("terminalView.actions.clear")
                    }}</BaseButton>
                </div>
            </div>
            <TerminalConsole
                v-if="terminalName"
                :key="terminalName"
                ref="consoleRef"
                :name="terminalName"
                :endpoint="endpoint"
                mode="interactive"
                :stack-name="stack.name"
                :service-name="selectedService"
                :shell="selectedShell"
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
import { computed, onBeforeUnmount, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import TerminalConsole from "../terminal/TerminalConsole.vue";
import { SHELL_OPTIONS } from "../terminal/terminal-types";
import type { SelectOption, StackInfo } from "../../lib/types";
import type { TerminalState } from "../terminal/terminal-types";
import { useStackServices } from "../terminal/useStackServices";
import { useI18n } from "../../lib/i18n";
import { toastError } from "../../stores/toasts";
import { getContainerExecTerminalName } from "../../../../common/util-common";
import "../terminal/terminal.css";

const props = defineProps<{ stack: StackInfo }>();
const { t } = useI18n();
const { services, loading } = useStackServices(() => props.stack);

const consoleRef = ref<InstanceType<typeof TerminalConsole> | null>(null);
const selectedService = ref("");
const selectedShell = ref<string>(SHELL_OPTIONS[0].value);
const state = ref<TerminalState>("joining");
const copied = ref(false);
let copiedTimer: number | null = null;

const endpoint = computed(() => props.stack.endpoint || "");
const terminalName = computed(() => {
    if (!selectedService.value) {
        return "";
    }
    return getContainerExecTerminalName(endpoint.value, props.stack.name, selectedService.value, 0);
});
const serviceOptions = computed<SelectOption[]>(() =>
    services.value.map((service) => ({
        value: service,
        label: service,
    })),
);
const shellOptions = computed<SelectOption[]>(() =>
    SHELL_OPTIONS.map((shell) => ({
        value: shell.value,
        label: t(shell.labelKey),
    })),
);
const canUseConsole = computed(() => state.value === "ready" || state.value === "ended");
const copyLabel = computed(() => (copied.value ? t("terminalView.actions.copied") : t("terminalView.actions.copy")));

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
    copied.value = false;
});

function onServiceChange(value: string): void {
    selectedService.value = value;
}

function onShellChange(value: string): void {
    selectedShell.value = value;
}

function onState(next: TerminalState): void {
    state.value = next;
}

function clearTerminal(): void {
    consoleRef.value?.clear();
}

function openSearch(): void {
    consoleRef.value?.openSearch();
}

async function copyOutput(): Promise<void> {
    const ok = await consoleRef.value?.copyAll();
    if (!ok) {
        toastError(t("terminalView.actions.copyFailed"));
        return;
    }
    copied.value = true;
    if (copiedTimer !== null) {
        window.clearTimeout(copiedTimer);
    }
    copiedTimer = window.setTimeout(() => {
        copied.value = false;
        copiedTimer = null;
    }, 1600);
}

onBeforeUnmount(() => {
    if (copiedTimer !== null) {
        window.clearTimeout(copiedTimer);
        copiedTimer = null;
    }
});
</script>
