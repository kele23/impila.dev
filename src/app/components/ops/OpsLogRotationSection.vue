<template>
    <div class="ops-log-rotation" data-cy="ops-log-rotation-section">
        <BaseCard padding="md">
            <form class="ops-form" novalidate @submit.prevent="save">
                <div class="ops-card-head">
                    <div class="ops-card-heading">
                        <h2 class="section-label ops-card-title">{{ t("ops.logRotation.title") }}</h2>
                        <p class="ops-desc">{{ t("ops.logRotation.description") }}</p>
                    </div>
                </div>

                <label class="ops-check">
                    <input v-model="enabled" type="checkbox" :disabled="busy" data-cy="ops-log-rotation-enabled" />
                    <span class="ops-check-text">
                        <span class="ops-check-label">{{ t("ops.logRotation.enabled") }}</span>
                        <span class="ops-check-hint">{{ t("ops.logRotation.enabledHint") }}</span>
                    </span>
                </label>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.logRotation.limitsTitle") }}</legend>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-log-rotation-max-size"
                            :label="t('ops.logRotation.maxSize')"
                            :hint="t('ops.logRotation.maxSizeHint')"
                            :error="maxSizeError"
                        >
                            <BaseInput
                                id="ops-log-rotation-max-size"
                                v-model="maxSize"
                                type="text"
                                placeholder="10m"
                                :disabled="busy"
                                :invalid="Boolean(maxSizeError)"
                                data-cy="ops-log-rotation-max-size"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-log-rotation-max-files"
                            :label="t('ops.logRotation.maxFiles')"
                            :hint="t('ops.logRotation.maxFilesHint')"
                            :error="maxFilesError"
                        >
                            <BaseInput
                                id="ops-log-rotation-max-files"
                                v-model="maxFiles"
                                type="number"
                                min="1"
                                max="50"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(maxFilesError)"
                                data-cy="ops-log-rotation-max-files"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <p class="ops-note">{{ t("ops.logRotation.recreateNote") }}</p>
                <p class="ops-note">{{ t("ops.logRotation.applyNote") }}</p>
                <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-log-rotation-action-error">
                    <Icon name="alert" :size="14" />
                    <span>{{ actionError }}</span>
                </p>
                <p v-if="runMessage" class="ops-run-result" role="status" data-cy="ops-log-rotation-run-result">
                    <Icon name="check" :size="14" />
                    <span>{{ runMessage }}</span>
                </p>
                <div class="ops-actions">
                    <BaseButton
                        type="submit"
                        variant="primary"
                        icon="save"
                        :loading="saving"
                        :disabled="busy"
                        data-cy="ops-log-rotation-save"
                    >
                        {{ saving ? t("ops.actions.saving") : t("ops.logRotation.save") }}
                    </BaseButton>
                    <BaseButton
                        type="button"
                        size="sm"
                        variant="secondary"
                        icon="refresh"
                        :loading="checking"
                        :disabled="busy || checking || !config.logRotation.enabled"
                        data-cy="ops-log-rotation-check"
                        @click="checkStatus"
                    >
                        {{ t("ops.logRotation.checkStatus") }}
                    </BaseButton>
                    <BaseButton
                        type="button"
                        size="sm"
                        variant="secondary"
                        icon="refresh"
                        :loading="applying"
                        :disabled="busy || applying || !config.logRotation.enabled"
                        data-cy="ops-log-rotation-apply"
                        @click="applyNow"
                    >
                        {{ t("ops.logRotation.applyNow") }}
                    </BaseButton>
                </div>
            </form>

            <div class="ops-log-rotation-status">
                <h3 class="ops-legend">{{ t("ops.logRotation.statusTitle") }}</h3>
                <p v-if="statusError" class="ops-error" role="alert" data-cy="ops-log-rotation-status-error">
                    <Icon name="alert" :size="14" />
                    <span>{{ statusError }}</span>
                </p>
                <p v-else-if="checking" class="ops-note" role="status">{{ t("ops.logRotation.statusLoading") }}</p>
                <p v-else-if="!status" class="ops-note" data-cy="ops-log-rotation-status-empty">
                    {{ config.logRotation.enabled ? t("ops.logRotation.statusHint") : t("ops.logRotation.disabledHint") }}
                </p>
                <template v-else>
                    <p class="ops-note" data-cy="ops-log-rotation-status-summary">
                        {{
                            t("ops.logRotation.statusCounts", {
                                total: status.stacks.length,
                                compliant: compliantCount,
                                pending: pendingCount,
                            })
                        }}
                    </p>
                    <ul v-if="status.stacks.length > 0" class="ops-stack-list" data-cy="ops-log-rotation-stack-list">
                        <li
                            v-for="stack in status.stacks"
                            :key="stack.stackName"
                            class="ops-stack-row"
                            data-cy="ops-log-rotation-stack-row"
                        >
                            <span class="ops-stack-name">{{ stack.stackName }}</span>
                            <BaseBadge :tone="stateTone(stack.status)" dot>{{ stateLabel(stack.status) }}</BaseBadge>
                            <span v-if="stack.message" class="ops-stack-message">{{ stack.message }}</span>
                        </li>
                    </ul>
                    <p v-else class="ops-note">{{ t("ops.logRotation.noStacks") }}</p>
                </template>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import Icon from "../ui/Icon.vue";
import { isValidLogRotationMaxFiles, normalizeLogRotationMaxSize } from "../../../../common/log-rotation";
import { translateMessage, useI18n } from "../../lib/i18n";
import { getOpsLogRotationStatus, opsConfigToInput, runOpsTask, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic, OpsLogRotationStackState, OpsLogRotationStatus } from "../../lib/ops";
import { confirm } from "../../stores/confirm";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
    endpoint: string;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
    (e: "ran"): void;
}>();

const { t } = useI18n();

const enabled = ref(false);
const maxSize = ref("");
const maxFiles = ref("");
const showErrors = ref(false);
const saving = ref(false);
const checking = ref(false);
const applying = ref(false);
const actionError = ref("");
const runMessage = ref("");
const statusError = ref("");
const status = ref<OpsLogRotationStatus | null>(null);

const busy = computed(() => props.disabled || saving.value);

function syncFromConfig(): void {
    const logRotation = props.config.logRotation;
    enabled.value = logRotation.enabled;
    maxSize.value = logRotation.maxSize;
    maxFiles.value = String(logRotation.maxFiles);
    showErrors.value = false;
    actionError.value = "";
}

watch(() => props.config, syncFromConfig, { immediate: true });

const parsedMaxSize = computed(() => normalizeLogRotationMaxSize(maxSize.value));
const parsedMaxFiles = computed(() => {
    const trimmed = maxFiles.value.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    return isValidLogRotationMaxFiles(value) ? value : null;
});

const maxSizeError = computed(() => (showErrors.value && parsedMaxSize.value === null ? t("ops.logRotation.maxSizeInvalid") : ""));
const maxFilesError = computed(() => (showErrors.value && parsedMaxFiles.value === null ? t("ops.logRotation.maxFilesInvalid") : ""));

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const size = parsedMaxSize.value;
    const files = parsedMaxFiles.value;
    if (size === null || files === null) {
        actionError.value = t("ops.logRotation.fixErrors");
        return;
    }
    const input = opsConfigToInput(props.config);
    input.logRotation = { enabled: enabled.value, maxSize: size, maxFiles: files };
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
    toastSuccess(t("ops.logRotation.saved"));
}

function stateTone(state: OpsLogRotationStackState): "ok" | "warn" | "err" | "neutral" {
    if (state === "compliant") {
        return "ok";
    }
    if (state === "pending" || state === "unsupported") {
        return "warn";
    }
    if (state === "error") {
        return "err";
    }
    return "neutral";
}

function stateLabel(state: OpsLogRotationStackState): string {
    return t("ops.logRotation.states." + state);
}

const compliantCount = computed(() => status.value?.stacks.filter((stack) => stack.status === "compliant").length ?? 0);
const pendingCount = computed(() => status.value?.stacks.filter((stack) => stack.status === "pending").length ?? 0);

async function checkStatus(): Promise<void> {
    if (busy.value || checking.value) {
        return;
    }
    checking.value = true;
    statusError.value = "";
    const res = await getOpsLogRotationStatus(props.endpoint);
    checking.value = false;
    if (!res.ok || !res.status) {
        statusError.value = errorText(res, "ops.errors.logRotationStatus");
        return;
    }
    status.value = res.status;
}

function runStatusLabel(runStatus: string): string {
    if (runStatus === "success" || runStatus === "failed" || runStatus === "running") {
        return t("ops.activity.status." + runStatus);
    }
    return runStatus;
}

async function applyNow(): Promise<void> {
    if (busy.value || applying.value || !props.config.logRotation.enabled) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.logRotation.applyConfirmTitle"),
        message: t("ops.logRotation.applyConfirmMessage"),
        confirmLabel: t("ops.logRotation.applyConfirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    applying.value = true;
    actionError.value = "";
    runMessage.value = "";
    const res = await runOpsTask({ task: "log-rotation" }, props.endpoint);
    applying.value = false;
    if (!res.ok) {
        actionError.value = errorText(res, "ops.errors.task");
        return;
    }
    const label = res.run ? runStatusLabel(res.run.status) : "";
    runMessage.value = label ? t("ops.logRotation.applyStatus", { status: label }) : t("ops.logRotation.applyFinished");
    emit("ran");
    await checkStatus();
}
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
.ops-note {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
}
.ops-error {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}
.ops-run-result {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--ok-line);
    border-radius: var(--radius-panel);
    background: var(--ok-soft);
    color: var(--ok);
    font-size: 12px;
}
.ops-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.ops-log-rotation-status {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 16px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}
.ops-stack-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}
.ops-stack-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
    font-size: 12px;
}
.ops-stack-name {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
}
.ops-stack-message {
    color: var(--muted);
    font-size: 11px;
    overflow-wrap: anywhere;
}
@media (max-width: 640px) {
    .ops-grid {
        grid-template-columns: 1fr;
    }
}
</style>
