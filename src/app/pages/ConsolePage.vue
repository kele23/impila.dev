<template>
    <div class="page-shell console-page">
        <header class="page-head">
            <div>
                <h1>{{ t("consolePage.title") }}</h1>
                <p class="page-sub">{{ t("consolePage.subtitle") }}</p>
            </div>
            <div v-if="isAdmin && consoleEnabled" class="page-actions">
                <BaseButton variant="secondary" icon="rotate" :disabled="offline || checking" @click="checkConsole">
                    {{ t("consolePage.refresh") }}
                </BaseButton>
            </div>
        </header>

        <section v-if="session.role === null" class="console-card card">
            <div class="console-loading" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("consolePage.loading") }}</span>
            </div>
        </section>
        <section v-else-if="!isAdmin" class="console-card card" data-cy="console-admin-only">
            <BaseEmptyState icon="shield" :title="t('consolePage.adminOnly.title')" :description="t('consolePage.adminOnly.description')" />
        </section>
        <template v-else>
            <div v-if="offline" class="console-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("consolePage.offline") }}</span>
            </div>

            <section v-if="checking && !consoleEnabled" class="console-card card">
                <div class="console-loading" role="status">
                    <BaseSpinner size="sm" />
                    <span>{{ t("consolePage.loading") }}</span>
                </div>
            </section>
            <section v-else-if="checkError" class="console-card card">
                <div class="console-error" role="alert">
                    <Icon name="alert" :size="14" />
                    <span class="console-error-text">{{ checkError }}</span>
                    <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline" @click="checkConsole">
                        {{ t("consolePage.retry") }}
                    </BaseButton>
                </div>
            </section>
            <section v-else-if="!consoleEnabled" class="console-card card" data-cy="console-disabled">
                <BaseEmptyState icon="shield" :title="t('consolePage.disabledTitle')" :description="disabledDescription">
                    <template #action>
                        <BaseButton variant="secondary" icon="rotate" :disabled="offline || checking" @click="checkConsole">
                            {{ t("consolePage.retry") }}
                        </BaseButton>
                    </template>
                </BaseEmptyState>
            </section>
            <section v-else class="term-panel console-panel" :aria-label="t('consolePage.title')">
                <div class="term-bar">
                    <div class="term-bar-fields">
                        <span class="label">{{ t("consolePage.terminalLabel") }}</span>
                        <span class="term-status-text" role="status">{{ stateLabel }}</span>
                    </div>
                    <div class="term-bar-actions">
                        <BaseIconButton
                            icon="search"
                            :label="t('terminalView.tab.search')"
                            :disabled="!canUseConsole"
                            @click="openSearch"
                        />
                        <BaseButton :icon="copied ? 'check' : 'copy'" :disabled="!canUseConsole" @click="copyOutput">{{
                            copyLabel
                        }}</BaseButton>
                        <BaseButton icon="trash" :disabled="!canUseConsole" @click="clearTerminal">{{
                            t("terminalView.actions.clear")
                        }}</BaseButton>
                    </div>
                </div>
                <div class="console-body">
                    <TerminalConsole
                        ref="consoleRef"
                        name="console"
                        endpoint=""
                        mode="console"
                        :font-size="12"
                        :output-label="t('consolePage.outputLabel')"
                        @state="onState"
                    />
                </div>
            </section>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseIconButton from "../components/ui/BaseIconButton.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import TerminalConsole from "../components/terminal/TerminalConsole.vue";
import { translateMessage, useI18n } from "../lib/i18n";
import { agentAck, connection } from "../lib/socket";
import { toastError } from "../stores/toasts";
import { session } from "../stores/session";
import type { BaseRes } from "../lib/types";
import type { ConsoleCheckRes, TerminalState } from "../components/terminal/terminal-types";
import "../components/terminal/terminal.css";

const { t } = useI18n();

const isAdmin = computed(() => session.role === "admin");
const offline = computed(() => !connection.connected);
const consoleRef = ref<InstanceType<typeof TerminalConsole> | null>(null);
const state = ref<TerminalState>("idle");
const checking = ref(false);
const checkError = ref("");
const consoleEnabled = ref(false);
const disabledReason = ref("settings-disabled");
const copied = ref(false);
let copiedTimer: number | null = null;
let checkSeq = 0;

const disabledDescription = computed(() =>
    disabledReason.value === "env-disabled" ? t("consolePage.disabledEnv") : t("consolePage.disabledSettings"),
);
const canUseConsole = computed(() => state.value === "ready" || state.value === "ended");
const copyLabel = computed(() => (copied.value ? t("terminalView.actions.copied") : t("terminalView.actions.copy")));
const stateLabel = computed(() => {
    if (state.value === "ready") {
        return t("consolePage.stateReady");
    }
    if (state.value === "ended") {
        return t("consolePage.stateEnded");
    }
    if (state.value === "error" || state.value === "disabled") {
        return t("consolePage.stateError");
    }
    return t("consolePage.stateConnecting");
});

function ackWithTimeout<T extends BaseRes>(event: string, args: unknown[], timeoutMs: number): Promise<T | null> {
    return new Promise<T | null>((resolve) => {
        if (!connection.connected) {
            resolve(null);
            return;
        }
        let settled = false;
        const timer = window.setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(null);
        }, timeoutMs);
        void agentAck<T>("", event, ...args).then((res) => {
            if (settled) {
                return;
            }
            settled = true;
            window.clearTimeout(timer);
            resolve(res ?? null);
        });
    });
}

async function checkConsole(): Promise<void> {
    if (!isAdmin.value) {
        return;
    }
    const seq = ++checkSeq;
    checking.value = true;
    checkError.value = "";
    const res = await ackWithTimeout<ConsoleCheckRes>("checkMainTerminal", [], 2500);
    if (seq !== checkSeq) {
        return;
    }
    checking.value = false;
    if (!res) {
        consoleEnabled.value = false;
        state.value = "idle";
        checkError.value = t("consolePage.checkFailed");
        return;
    }
    if (!res.ok) {
        consoleEnabled.value = false;
        state.value = "idle";
        if (res.msg) {
            checkError.value = translateMessage(res.msg, res.msgi18n === true);
            return;
        }
        disabledReason.value = res.reason ?? "settings-disabled";
        return;
    }
    if (!consoleEnabled.value) {
        state.value = "idle";
    }
    disabledReason.value = "ok";
    consoleEnabled.value = true;
}

function onState(next: TerminalState): void {
    state.value = next;
    if (next === "disabled") {
        consoleEnabled.value = false;
        void checkConsole();
    }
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

watch(
    () => session.role,
    (role) => {
        if (role === "admin") {
            void checkConsole();
            return;
        }
        checkSeq += 1;
        checking.value = false;
        consoleEnabled.value = false;
        checkError.value = "";
        state.value = "idle";
    },
    { immediate: true },
);

watch(
    () => connection.connected,
    (connected) => {
        if (connected && isAdmin.value) {
            void checkConsole();
        }
    },
);

onBeforeUnmount(() => {
    checkSeq += 1;
    if (copiedTimer !== null) {
        window.clearTimeout(copiedTimer);
        copiedTimer = null;
    }
});
</script>

<style scoped>
.console-page {
    --page-max-width: 1200px;
}

.console-card {
    padding: 16px;
}

.console-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 24px 4px;
    color: var(--muted);
    font-size: 12px;
}

.console-offline {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
}

.console-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.console-error-text {
    flex: 1 1 180px;
    min-width: 0;
    overflow-wrap: anywhere;
}

.console-panel {
    flex: none;
    height: clamp(420px, calc(100vh - 210px), 900px);
    min-height: 360px;
}

.console-body {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
}

@media (max-width: 767px) {
    .console-panel {
        height: clamp(360px, 62vh, 620px);
        min-height: 320px;
    }
}
</style>
