<template>
    <div class="ops-self-update" data-cy="ops-self-update-section">
        <BaseCard padding="md">
            <form class="ops-form" novalidate @submit.prevent="save">
                <div class="ops-card-head">
                    <div class="ops-card-heading">
                        <h2 class="section-label ops-card-title">{{ t("ops.selfUpdate.title") }}</h2>
                        <p class="ops-desc">{{ t("ops.selfUpdate.description") }}</p>
                    </div>
                    <div v-if="actionsVisible" class="ops-head-actions">
                        <BaseButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            icon="rotate"
                            :loading="checking"
                            :disabled="actionsDisabled || checking || applying"
                            data-cy="ops-self-update-check"
                            @click="checkForUpdates"
                        >
                            {{ t("ops.selfUpdate.check") }}
                        </BaseButton>
                        <BaseButton
                            v-if="canApply"
                            type="button"
                            size="sm"
                            variant="primary"
                            icon="download"
                            :loading="applying"
                            :disabled="actionsDisabled || checking || applying"
                            data-cy="ops-self-update-apply"
                            @click="applyUpdate"
                        >
                            {{ t("ops.selfUpdate.updateNow") }}
                        </BaseButton>
                    </div>
                </div>

                <div v-if="!status && statusLoading" class="ops-loading" role="status" data-cy="ops-self-update-loading">
                    <BaseSpinner size="sm" />
                    <span>{{ t("ops.selfUpdate.loading") }}</span>
                </div>
                <div v-else-if="!status && statusError" class="ops-error" role="alert" data-cy="ops-self-update-load-error">
                    <Icon name="alert" :size="14" />
                    <span class="ops-error-text">{{ statusError }}</span>
                    <BaseButton
                        type="button"
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :disabled="busy"
                        data-cy="ops-self-update-retry"
                        @click="loadStatus"
                    >
                        {{ t("ops.actions.retry") }}
                    </BaseButton>
                </div>
                <section v-if="status" class="ops-status" data-cy="ops-self-update-status">
                    <div v-if="!supported" class="ops-unsupported" role="status" data-cy="ops-self-update-unsupported">
                        <Icon name="info" :size="15" />
                        <div class="ops-unsupported-body">
                            <p class="ops-unsupported-title">{{ t("ops.selfUpdate.unsupportedTitle") }}</p>
                            <p class="ops-unsupported-reason" data-cy="ops-self-update-unsupported-reason">{{ unsupportedReason }}</p>
                        </div>
                    </div>
                    <template v-else>
                        <div class="ops-status-head">
                            <span class="ops-legend">{{ t("ops.selfUpdate.statusTitle") }}</span>
                            <BaseBadge v-if="stateBadge" :tone="stateTone" dot data-cy="ops-self-update-state">
                                {{ stateBadge }}
                            </BaseBadge>
                        </div>
                        <dl class="ops-facts">
                            <div class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.currentVersion") }}</dt>
                                <dd data-cy="ops-self-update-current-version">{{ currentVersion }}</dd>
                            </div>
                            <div class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.image") }}</dt>
                                <dd class="ops-mono" data-cy="ops-self-update-image">{{ image }}</dd>
                            </div>
                            <div class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.containerName") }}</dt>
                                <dd class="ops-mono" data-cy="ops-self-update-container">{{ containerName }}</dd>
                            </div>
                            <div v-if="latestVersion" class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.latestVersion") }}</dt>
                                <dd data-cy="ops-self-update-latest-version">{{ latestVersion }}</dd>
                            </div>
                            <div v-if="currentDigest" class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.currentDigest") }}</dt>
                                <dd class="ops-mono" data-cy="ops-self-update-current-digest">{{ currentDigest }}</dd>
                            </div>
                            <div v-if="latestDigest" class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.latestDigest") }}</dt>
                                <dd class="ops-mono" data-cy="ops-self-update-latest-digest">{{ latestDigest }}</dd>
                            </div>
                            <div class="ops-fact">
                                <dt>{{ t("ops.selfUpdate.lastChecked") }}</dt>
                                <dd data-cy="ops-self-update-last-checked">{{ lastCheckedLabel }}</dd>
                            </div>
                        </dl>
                        <p v-if="statusErrorText" class="ops-error" role="alert" data-cy="ops-self-update-status-error">
                            <Icon name="alert" :size="14" />
                            <span>{{ statusErrorText }}</span>
                        </p>
                        <p v-if="applyInProgress" class="ops-apply-note" role="status" data-cy="ops-self-update-applying">
                            <Icon name="info" :size="14" />
                            <span>{{ t("ops.selfUpdate.applyingNote") }}</span>
                        </p>
                        <div
                            v-if="lastResult"
                            class="ops-result"
                            :class="lastResultSuccess ? 'ops-result-ok' : 'ops-result-err'"
                            role="status"
                            data-cy="ops-self-update-last-result"
                        >
                            <div class="ops-result-head">
                                <Icon :name="lastResultSuccess ? 'check' : 'alert'" :size="14" />
                                <span class="ops-result-title">
                                    {{ lastResultSuccess ? t("ops.selfUpdate.lastResult.success") : t("ops.selfUpdate.lastResult.failed") }}
                                </span>
                                <span class="ops-result-meta">{{ lastResultTime }}</span>
                            </div>
                            <p v-if="lastResultVersions" class="ops-result-message">{{ lastResultVersions }}</p>
                            <p v-if="lastResultMessage" class="ops-result-message">{{ lastResultMessage }}</p>
                        </div>
                        <div
                            v-if="preUpdateSnapshot"
                            class="ops-result"
                            :class="preUpdateFailed ? 'ops-result-err' : 'ops-result-ok'"
                            role="status"
                            data-cy="ops-self-update-pre-backup"
                        >
                            <div class="ops-result-head">
                                <Icon :name="preUpdateIcon" :size="14" />
                                <span class="ops-result-title">{{ preUpdateTitle }}</span>
                                <span class="ops-result-meta">{{ preUpdateTime }}</span>
                            </div>
                            <p v-if="preUpdateDetail" class="ops-result-message">{{ preUpdateDetail }}</p>
                        </div>
                    </template>
                </section>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.selfUpdate.settingsTitle") }}</legend>
                    <label class="ops-check">
                        <input v-model="enabled" type="checkbox" :disabled="busy" data-cy="ops-self-update-enabled" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.selfUpdate.enabled") }}</span>
                            <span class="ops-check-hint">{{ t("ops.selfUpdate.enabledHint") }}</span>
                        </span>
                    </label>
                    <label class="ops-check">
                        <input v-model="autoApply" type="checkbox" :disabled="busy || !enabled" data-cy="ops-self-update-auto-apply" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.selfUpdate.autoApply") }}</span>
                            <span class="ops-check-hint">{{ t("ops.selfUpdate.autoApplyHint") }}</span>
                        </span>
                    </label>
                    <label class="ops-check">
                        <input v-model="preBackup" type="checkbox" :disabled="busy" data-cy="ops-self-update-pre-backup-toggle" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.selfUpdate.preBackupEnabled") }}</span>
                            <span class="ops-check-hint">{{ t("ops.selfUpdate.preBackupHint") }}</span>
                        </span>
                    </label>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-self-update-interval"
                            :label="t('ops.selfUpdate.intervalMinutes')"
                            :hint="t('ops.selfUpdate.intervalHint')"
                            :error="intervalError"
                        >
                            <BaseInput
                                id="ops-self-update-interval"
                                v-model="intervalMinutes"
                                type="number"
                                min="5"
                                max="525600"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(intervalError)"
                                data-cy="ops-self-update-interval"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-self-update-action-error">
                    <Icon name="alert" :size="14" />
                    <span>{{ actionError }}</span>
                </p>
                <div class="ops-actions">
                    <BaseButton
                        type="submit"
                        variant="primary"
                        icon="save"
                        :loading="saving"
                        :disabled="busy"
                        data-cy="ops-self-update-save"
                    >
                        {{ saving ? t("ops.actions.saving") : t("ops.selfUpdate.save") }}
                    </BaseButton>
                </div>
            </form>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatDateTime } from "../../lib/format";
import { translateMessage, useI18n } from "../../lib/i18n";
import { getSelfUpdateStatus, opsConfigToInput, runSelfUpdate, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic, SelfUpdateStatus } from "../../lib/ops";
import { onAgentEvent, onEvent } from "../../lib/socket";
import { confirm } from "../../stores/confirm";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
    endpoint: string;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
}>();

const { t, locale } = useI18n();

const status = ref<SelfUpdateStatus | null>(null);
const statusLoading = ref(false);
const statusError = ref("");
const actionError = ref("");
const actionBusy = ref<"check" | "apply" | null>(null);
const applyRequested = ref(false);

const enabled = ref(false);
const autoApply = ref(false);
const preBackup = ref(true);
const intervalMinutes = ref("");
const showErrors = ref(false);
const saving = ref(false);

let statusRequest = 0;
let pollTimer: number | null = null;
let pollAttempts = 0;
let offSelfUpdate: (() => void) | null = null;
let offAgentSelfUpdate: (() => void) | null = null;
let offConnect: (() => void) | null = null;

const busy = computed(() => props.disabled || saving.value);
const actionsDisabled = computed(() => busy.value || actionBusy.value !== null);
const checking = computed(() => actionBusy.value === "check" || status.value?.checking === true);
const applying = computed(() => actionBusy.value === "apply" || status.value?.applying === true);
const applyInProgress = computed(() => applying.value || applyRequested.value);
const supported = computed(() => status.value?.supported === true);
const actionsVisible = computed(() => supported.value);
const canApply = computed(
    () => supported.value && status.value?.updateAvailable === true && status.value?.applying !== true && status.value?.checking !== true,
);

const unsupportedReason = computed(() => status.value?.reason || t("ops.selfUpdate.unsupportedFallback"));
const currentVersion = computed(() => status.value?.currentVersion || t("ops.selfUpdate.unknown"));
const image = computed(() => status.value?.image || t("ops.selfUpdate.unknown"));
const containerName = computed(() => status.value?.containerName || t("ops.selfUpdate.unknown"));
const latestVersion = computed(() => status.value?.latestVersion || "");
const currentDigest = computed(() => shortId(status.value?.currentImageId));
const latestDigest = computed(() => shortId(status.value?.latestImageId));
const lastCheckedLabel = computed(() => {
    const value = status.value?.lastCheckedAt;
    if (!value) {
        return t("ops.selfUpdate.never");
    }
    return formatDateTime(value, locale.value) || value;
});
const statusErrorText = computed(() => status.value?.error ?? "");
const lastResult = computed(() => status.value?.lastResult ?? null);
const lastResultSuccess = computed(() => lastResult.value?.status === "success");
const lastResultTime = computed(() => timeLabel(lastResult.value?.at));
const lastResultMessage = computed(() => lastResult.value?.message ?? "");
const lastResultVersions = computed(() => {
    const result = lastResult.value;
    if (!result) {
        return "";
    }
    if (!result.fromVersion && !result.toVersion && !result.fromImageId && !result.toImageId) {
        return "";
    }
    const from = result.fromVersion || shortId(result.fromImageId) || t("ops.selfUpdate.unknown");
    const to = result.toVersion || shortId(result.toImageId) || t("ops.selfUpdate.unknown");
    return t("ops.selfUpdate.lastResult.versions", { from, to });
});

const preUpdateSnapshot = computed(() => status.value?.preUpdateSnapshot ?? null);
const preUpdateFailed = computed(() => preUpdateSnapshot.value?.status === "failed");
const preUpdateIcon = computed(() => {
    const current = preUpdateSnapshot.value;
    if (!current) {
        return "info";
    }
    if (current.status === "failed") {
        return "alert";
    }
    return current.status === "skipped" ? "info" : "check";
});
const preUpdateTitle = computed(() => {
    const current = preUpdateSnapshot.value;
    if (!current) {
        return "";
    }
    if (current.status === "success") {
        return t("ops.selfUpdate.preBackup.success");
    }
    if (current.status === "failed") {
        return t("ops.selfUpdate.preBackup.failed");
    }
    return t("ops.selfUpdate.preBackup.skipped");
});
const preUpdateDetail = computed(() => {
    const current = preUpdateSnapshot.value;
    if (!current) {
        return "";
    }
    if (current.status === "skipped") {
        return current.skippedReason ?? "";
    }
    if (current.status === "failed") {
        return [current.error, current.retentionError].filter((part): part is string => Boolean(part)).join(" ");
    }
    const parts: string[] = [];
    if (current.snapshots.length > 0) {
        const snapshots = current.snapshots.map((snapshot) => snapshot.stackName + " (" + shortId(snapshot.snapshotId) + ")").join(", ");
        parts.push(t("ops.selfUpdate.preBackup.snapshots", { snapshots }));
    }
    if (current.retentionDeleted > 0) {
        parts.push(t("ops.selfUpdate.preBackup.pruned", { count: current.retentionDeleted }));
    }
    if (current.retentionError) {
        parts.push(current.retentionError);
    }
    return parts.join(" ");
});
const preUpdateTime = computed(() => timeLabel(preUpdateSnapshot.value?.at));

const stateBadge = computed(() => {
    const current = status.value;
    if (!current || !current.supported) {
        return "";
    }
    if (applying.value) {
        return t("ops.selfUpdate.state.applying");
    }
    if (current.checking) {
        return t("ops.selfUpdate.state.checking");
    }
    if (current.updateAvailable) {
        return t("ops.selfUpdate.state.available");
    }
    if (current.lastCheckedAt) {
        return t("ops.selfUpdate.state.upToDate");
    }
    return "";
});

const stateTone = computed<"neutral" | "ok" | "warn" | "err" | "accent">(() => {
    const current = status.value;
    if (!current) {
        return "neutral";
    }
    if (applying.value || current.checking) {
        return "accent";
    }
    if (current.updateAvailable) {
        return "warn";
    }
    if (current.lastCheckedAt) {
        return "ok";
    }
    return "neutral";
});

const intervalError = computed(() =>
    showErrors.value && parseInterval(intervalMinutes.value) === null ? t("ops.selfUpdate.intervalInvalid") : "",
);

function shortId(value: string | null | undefined): string {
    return typeof value === "string" ? value.slice(0, 12) : "";
}

function timeLabel(value: string | null | undefined): string {
    if (!value) {
        return "";
    }
    return formatDateTime(value, locale.value) || value;
}

function parseInterval(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    if (!Number.isInteger(value) || value < 5 || value > 525600) {
        return null;
    }
    return value;
}

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function syncFromConfig(): void {
    const selfUpdate = props.config.selfUpdate;
    enabled.value = selfUpdate.enabled;
    autoApply.value = selfUpdate.autoApply;
    preBackup.value = selfUpdate.preBackup;
    intervalMinutes.value = String(selfUpdate.checkIntervalMinutes);
    showErrors.value = false;
    actionError.value = "";
}

watch(() => props.config, syncFromConfig, { immediate: true });

function applyStatus(next: SelfUpdateStatus): void {
    status.value = next;
    statusError.value = "";
    if (!next.applying && next.lastResult) {
        applyRequested.value = false;
    }
}

function onSelfUpdateEvent(raw: unknown): void {
    if (!raw || typeof raw !== "object") {
        return;
    }
    const payload = raw as { ok?: unknown; status?: unknown };
    if (payload.status && typeof payload.status === "object") {
        applyStatus(payload.status as SelfUpdateStatus);
        return;
    }
    if (payload.ok === false) {
        void loadStatus();
    }
}

async function loadStatus(): Promise<void> {
    const current = ++statusRequest;
    statusLoading.value = true;
    const res = await getSelfUpdateStatus(props.endpoint);
    if (current !== statusRequest) {
        return;
    }
    statusLoading.value = false;
    if (!res.ok || !res.status) {
        if (!status.value) {
            statusError.value = translateMessage(res.msg, res.msgi18n === true) || t("ops.selfUpdate.errors.load");
        }
        return;
    }
    applyStatus(res.status);
}

function clearPoll(): void {
    if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
    }
}

function schedulePoll(delayMs: number): void {
    clearPoll();
    if (pollAttempts >= 6) {
        return;
    }
    pollAttempts += 1;
    pollTimer = window.setTimeout(() => {
        pollTimer = null;
        void refreshAfterApply();
    }, delayMs);
}

async function refreshAfterApply(): Promise<void> {
    if (props.disabled) {
        return;
    }
    await loadStatus();
    if (!status.value || status.value.applying) {
        schedulePoll(5000);
        return;
    }
    applyRequested.value = false;
    clearPoll();
}

async function checkForUpdates(): Promise<void> {
    if (actionsDisabled.value) {
        return;
    }
    actionBusy.value = "check";
    actionError.value = "";
    const res = await runSelfUpdate("check", props.endpoint);
    actionBusy.value = null;
    if (!res.ok) {
        actionError.value = errorText(res, "ops.selfUpdate.errors.check");
        return;
    }
    if (res.status) {
        applyStatus(res.status);
    } else {
        await loadStatus();
    }
}

async function applyUpdate(): Promise<void> {
    if (actionsDisabled.value || !canApply.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.selfUpdate.applyConfirmTitle"),
        message: t("ops.selfUpdate.applyConfirmMessage"),
        confirmLabel: t("ops.selfUpdate.applyConfirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    actionBusy.value = "apply";
    actionError.value = "";
    applyRequested.value = true;
    const res = await runSelfUpdate("apply", props.endpoint);
    actionBusy.value = null;
    if (!res.ok) {
        applyRequested.value = false;
        actionError.value = errorText(res, "ops.selfUpdate.errors.apply");
        return;
    }
    if (res.status) {
        applyStatus(res.status);
    } else {
        await loadStatus();
    }
    if (status.value?.applying) {
        applyRequested.value = true;
        pollAttempts = 0;
        schedulePoll(5000);
        return;
    }
    applyRequested.value = false;
    if (status.value?.supported && status.value.updateAvailable) {
        actionError.value = status.value.error || t("ops.selfUpdate.errors.apply");
    }
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const interval = parseInterval(intervalMinutes.value);
    if (interval === null) {
        actionError.value = t("ops.selfUpdate.fixErrors");
        return;
    }
    const input = opsConfigToInput(props.config);
    input.selfUpdate = {
        enabled: enabled.value,
        autoApply: autoApply.value,
        preBackup: preBackup.value,
        checkIntervalMinutes: interval,
    };
    saving.value = true;
    actionError.value = "";
    const res = await setOpsConfig(input, props.endpoint);
    saving.value = false;
    if (!res.ok || !res.config) {
        actionError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    showErrors.value = false;
    emit("saved", res.config);
    toastSuccess(t("ops.selfUpdate.saved"));
}

watch(
    () => props.disabled,
    (disabled) => {
        if (!disabled) {
            void loadStatus();
        }
    },
);

watch(
    () => props.endpoint,
    () => {
        status.value = null;
        statusError.value = "";
        actionError.value = "";
        applyRequested.value = false;
        pollAttempts = 0;
        clearPoll();
        if (!props.disabled) {
            void loadStatus();
        }
    },
);

onMounted(() => {
    offSelfUpdate = onEvent("selfUpdate", onSelfUpdateEvent);
    offAgentSelfUpdate = onAgentEvent("selfUpdate", onSelfUpdateEvent);
    offConnect = onEvent("connect", () => {
        void loadStatus();
    });
    if (!props.disabled) {
        void loadStatus();
    }
});

onBeforeUnmount(() => {
    offSelfUpdate?.();
    offSelfUpdate = null;
    offAgentSelfUpdate?.();
    offAgentSelfUpdate = null;
    offConnect?.();
    offConnect = null;
    clearPoll();
});
</script>

<style scoped>
.ops-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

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

.ops-fieldset {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
}

.ops-legend {
    padding: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.ops-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
}

.ops-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
    color: var(--ink);
    font-size: 12.5px;
    line-height: 1.4;
    cursor: pointer;
}

.ops-check input {
    flex: none;
    margin: 2px 0 0;
    accent-color: var(--accent);
}

.ops-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.ops-check-label {
    font-weight: 550;
}

.ops-check-hint {
    color: var(--muted);
    font-size: 11px;
}

.ops-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 2px;
    color: var(--muted);
    font-size: 12px;
}

.ops-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.ops-error-text {
    flex: 1;
    min-width: 140px;
}

.ops-status {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
}

.ops-status-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 8px 16px;
    margin: 0;
}

.ops-fact {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.ops-fact dt {
    color: var(--muted);
    font-size: 10.5px;
    letter-spacing: 0.03em;
    text-transform: uppercase;
}

.ops-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.ops-mono {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
}

.ops-unsupported {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12px;
    line-height: 1.45;
}

.ops-unsupported-body {
    min-width: 0;
}

.ops-unsupported-title {
    margin: 0;
    font-weight: 600;
}

.ops-unsupported-reason {
    margin: 4px 0 0;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.ops-apply-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--accent-line);
    border-radius: var(--radius-panel);
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 12px;
    line-height: 1.45;
}

.ops-result {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--raised);
    color: var(--ink);
    font-size: 12px;
    line-height: 1.45;
}

.ops-result-ok {
    border-color: var(--ok-line);
    background: var(--ok-soft);
}

.ops-result-err {
    border-color: var(--err-line);
    background: var(--err-soft);
}

.ops-result-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-result-ok .ops-result-head {
    color: var(--ok);
}

.ops-result-err .ops-result-head {
    color: var(--err);
}

.ops-result-title {
    font-weight: 600;
}

.ops-result-meta {
    color: var(--muted);
    font-size: 11px;
}

.ops-result-message {
    margin: 0;
    overflow-wrap: anywhere;
}

.ops-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
</style>
