<template>
    <section class="term-tab" :aria-label="t('terminalView.logs.title')">
        <div class="term-panel">
            <div class="term-bar">
                <div class="term-bar-title">
                    <span class="label">{{ t("terminalView.logs.title") }}</span>
                    <span class="term-target term-stack-chip mono" :title="stack.name">{{ stack.name }}</span>
                </div>
                <span class="term-spacer"></span>
                <div class="term-bar-actions">
                    <button
                        type="button"
                        class="term-follow"
                        :class="{ 'is-on': follow }"
                        :aria-pressed="follow ? 'true' : 'false'"
                        :title="follow ? t('terminalView.logs.stopFollowing') : t('terminalView.logs.follow')"
                        :disabled="!canUseConsole"
                        @click="toggleFollow"
                    >
                        <span class="term-dot" aria-hidden="true"></span>
                        <span>{{ t("terminalView.logs.follow") }}</span>
                    </button>
                    <BaseButton :icon="copied ? 'check' : 'copy'" :disabled="!canUseConsole" @click="copyLogs">{{ copyLabel }}</BaseButton>
                    <BaseButton icon="trash" :disabled="!canUseConsole" @click="clearLogs">{{
                        t("terminalView.actions.clear")
                    }}</BaseButton>
                    <BaseIconButton icon="search" :label="t('terminalView.logs.search')" :disabled="!canUseConsole" @click="openSearch" />
                </div>
            </div>
            <TerminalConsole
                ref="consoleRef"
                :name="terminalName"
                :endpoint="endpoint"
                mode="logs"
                :stack-name="stack.name"
                :follow="follow"
                :output-label="t('terminalView.logs.outputLabel')"
                @state="onState"
                @follow-off="onFollowOff"
            />
        </div>
    </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import TerminalConsole from "../terminal/TerminalConsole.vue";
import { useI18n } from "../../lib/i18n";
import { toastError } from "../../stores/toasts";
import { getCombinedTerminalName } from "../../../../common/util-common";
import type { StackInfo } from "../../lib/types";
import type { TerminalState } from "../terminal/terminal-types";
import "../terminal/terminal.css";

const props = defineProps<{ stack: StackInfo }>();
const { t } = useI18n();

const consoleRef = ref<InstanceType<typeof TerminalConsole> | null>(null);
const state = ref<TerminalState>("joining");
const follow = ref(true);
const copied = ref(false);
let copiedTimer: number | null = null;

const endpoint = computed(() => props.stack.endpoint || "");
const terminalName = computed(() => getCombinedTerminalName(endpoint.value, props.stack.name));
const canUseConsole = computed(() => state.value === "ready" || state.value === "ended");
const copyLabel = computed(() => (copied.value ? t("terminalView.actions.copied") : t("terminalView.actions.copy")));

watch(terminalName, () => {
    state.value = "joining";
    copied.value = false;
    follow.value = true;
});

function onState(next: TerminalState): void {
    state.value = next;
}

function onFollowOff(): void {
    follow.value = false;
}

function toggleFollow(): void {
    follow.value = !follow.value;
    if (follow.value) {
        consoleRef.value?.scrollToBottom();
    }
}

function clearLogs(): void {
    consoleRef.value?.clear();
}

function openSearch(): void {
    consoleRef.value?.openSearch();
}

async function copyLogs(): Promise<void> {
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
