<template>
    <div class="ops-placement" data-cy="ops-placement-section">
        <BaseCard padding="md">
            <form class="op-form" novalidate @submit.prevent="save">
                <div class="op-card-head">
                    <div class="op-card-heading">
                        <h2 class="section-label op-card-title">{{ t("ops.placement.title") }}</h2>
                        <p class="op-desc">{{ t("ops.placement.description") }}</p>
                    </div>
                </div>

                <label class="op-check">
                    <input v-model="form.enabled" type="checkbox" :disabled="busy" data-cy="ops-placement-enabled" />
                    <span class="op-check-text">
                        <span class="op-check-label">{{ t("ops.placement.enabled") }}</span>
                        <span class="op-check-hint">{{ t("ops.placement.enabledHint") }}</span>
                    </span>
                </label>

                <fieldset class="op-fieldset" :disabled="busy">
                    <legend class="op-legend">{{ t("ops.placement.thresholdsTitle") }}</legend>
                    <div class="op-grid">
                        <BaseField
                            id="ops-placement-cpu"
                            :label="t('ops.placement.maxCpuLoadPerCore')"
                            :hint="t('ops.placement.maxCpuLoadPerCoreHint')"
                            :error="fieldError('maxCpuLoadPerCore')"
                        >
                            <BaseInput
                                id="ops-placement-cpu"
                                v-model="form.maxCpuLoadPerCore"
                                inputmode="decimal"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('maxCpuLoadPerCore'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-cpu"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-memory"
                            :label="t('ops.placement.maxMemoryUsedPercent')"
                            :hint="t('ops.placement.maxMemoryUsedPercentHint')"
                            :error="fieldError('maxMemoryUsedPercent')"
                        >
                            <BaseInput
                                id="ops-placement-memory"
                                v-model="form.maxMemoryUsedPercent"
                                inputmode="decimal"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('maxMemoryUsedPercent'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-memory"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-disk"
                            :label="t('ops.placement.minDiskFreePercent')"
                            :hint="t('ops.placement.minDiskFreePercentHint')"
                            :error="fieldError('minDiskFreePercent')"
                        >
                            <BaseInput
                                id="ops-placement-disk"
                                v-model="form.minDiskFreePercent"
                                inputmode="decimal"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('minDiskFreePercent'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-disk"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-stacks"
                            :label="t('ops.placement.maxStacks')"
                            :hint="t('ops.placement.maxStacksHint')"
                            :error="fieldError('maxStacks')"
                        >
                            <BaseInput
                                id="ops-placement-stacks"
                                v-model="form.maxStacks"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('maxStacks'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-stacks"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-running-stacks"
                            :label="t('ops.placement.maxRunningStacks')"
                            :hint="t('ops.placement.maxRunningStacksHint')"
                            :error="fieldError('maxRunningStacks')"
                        >
                            <BaseInput
                                id="ops-placement-running-stacks"
                                v-model="form.maxRunningStacks"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('maxRunningStacks'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-running-stacks"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <fieldset class="op-fieldset" :disabled="busy">
                    <legend class="op-legend">{{ t("ops.placement.autoTitle") }}</legend>
                    <label class="op-check">
                        <input v-model="form.autoEnabled" type="checkbox" :disabled="busy" data-cy="ops-placement-auto-enabled" />
                        <span class="op-check-text">
                            <span class="op-check-label">{{ t("ops.placement.autoEnabled") }}</span>
                            <span class="op-check-hint">{{ t("ops.placement.autoEnabledHint") }}</span>
                        </span>
                    </label>
                    <div class="op-grid">
                        <BaseField
                            id="ops-placement-auto-interval"
                            :label="t('ops.placement.autoIntervalMinutes')"
                            :hint="t('ops.placement.autoIntervalMinutesHint')"
                            :error="fieldError('autoIntervalMinutes')"
                        >
                            <BaseInput
                                id="ops-placement-auto-interval"
                                v-model="form.autoIntervalMinutes"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('autoIntervalMinutes'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-auto-interval"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-auto-cooldown"
                            :label="t('ops.placement.autoCooldownMinutes')"
                            :hint="t('ops.placement.autoCooldownMinutesHint')"
                            :error="fieldError('autoCooldownMinutes')"
                        >
                            <BaseInput
                                id="ops-placement-auto-cooldown"
                                v-model="form.autoCooldownMinutes"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('autoCooldownMinutes'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-auto-cooldown"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-placement-auto-max-moves"
                            :label="t('ops.placement.autoMaxMovesPerRun')"
                            :hint="t('ops.placement.autoMaxMovesPerRunHint')"
                            :error="fieldError('autoMaxMovesPerRun')"
                        >
                            <BaseInput
                                id="ops-placement-auto-max-moves"
                                v-model="form.autoMaxMovesPerRun"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(fieldError('autoMaxMovesPerRun'))"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-placement-auto-max-moves"
                            />
                        </BaseField>
                    </div>
                    <p class="op-note" data-cy="ops-placement-auto-trigger-note">{{ t("ops.placement.autoTriggerNote") }}</p>
                    <p class="op-note">{{ t("ops.placement.autoOptInNote") }}</p>
                    <p class="op-note">{{ t("ops.placement.autoSafetyNote") }}</p>
                    <p class="op-note">{{ t("ops.placement.autoImpactNote") }}</p>
                    <p v-if="autoError" class="op-error" role="alert" data-cy="ops-placement-auto-error">
                        <Icon name="alert" :size="14" />
                        <span class="op-error-text">{{ autoError }}</span>
                    </p>
                    <div v-if="localSelected && lastAutoRun" class="op-state" data-cy="ops-placement-auto-last">
                        <BaseBadge :tone="runStatusTone(lastAutoRun.run.status)" dot>
                            {{ runStatusLabel(lastAutoRun.run.status) }}
                        </BaseBadge>
                        <span>
                            {{
                                t("ops.placement.autoLastRun", {
                                    status: runStatusLabel(lastAutoRun.run.status),
                                    time: timeLabel(lastAutoRun.run.startedAt),
                                })
                            }}
                        </span>
                    </div>
                    <div v-if="localSelected" class="op-execute-row">
                        <BaseButton
                            size="sm"
                            variant="secondary"
                            icon="rotate"
                            :loading="autoRunning"
                            :disabled="busy"
                            data-cy="ops-placement-auto-run"
                            @click="runAutoPass"
                        >
                            {{ autoRunning ? t("ops.placement.autoRunning") : t("ops.placement.autoRun") }}
                        </BaseButton>
                        <span class="op-actions-hint">{{ t("ops.placement.autoRunHint") }}</span>
                    </div>
                </fieldset>

                <div class="op-limits" role="note" data-cy="ops-placement-limits">
                    <Icon name="alert" :size="14" />
                    <div class="op-limits-text">
                        <p class="op-limits-title">{{ t("ops.placement.limitsTitle") }}</p>
                        <p>{{ t("ops.placement.limitsNote") }}</p>
                    </div>
                </div>

                <p v-if="saveError" class="op-error" role="alert" data-cy="ops-placement-error">
                    <Icon name="alert" :size="14" />
                    <span class="op-error-text">{{ saveError }}</span>
                </p>
                <div class="op-actions">
                    <BaseButton type="submit" variant="primary" icon="save" :loading="saving" :disabled="busy" data-cy="ops-placement-save">
                        {{ saving ? t("ops.actions.saving") : t("ops.placement.save") }}
                    </BaseButton>
                    <span class="op-actions-hint">{{ t("ops.placement.saveHint") }}</span>
                </div>
            </form>
        </BaseCard>

        <BaseCard v-if="localSelected" padding="md" data-cy="ops-placement-preview">
            <div class="op-card-head">
                <div class="op-card-heading">
                    <h2 class="section-label op-card-title">{{ t("ops.placement.previewTitle") }}</h2>
                    <p class="op-desc">{{ t("ops.placement.previewDescription") }}</p>
                </div>
                <div class="op-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="stacksLoading"
                        :disabled="busy || stacksLoading"
                        data-cy="ops-placement-stacks-refresh"
                        @click="loadStacks"
                    >
                        {{ t("ops.placement.refreshStacks") }}
                    </BaseButton>
                </div>
            </div>
            <div class="op-picker">
                <BaseField id="ops-placement-stack" :label="t('ops.placement.stackLabel')" :hint="t('ops.placement.stackHint')">
                    <BaseSelect
                        id="ops-placement-stack"
                        v-model="selectedStack"
                        :options="stackOptions"
                        :disabled="busy || stacksLoading || previewLoading || executing"
                        data-cy="ops-placement-stack"
                    />
                </BaseField>
                <BaseButton
                    variant="primary"
                    icon="search"
                    :loading="previewLoading"
                    :disabled="busy || previewLoading || executing || selectedStack === ''"
                    data-cy="ops-placement-preview-action"
                    @click="runPreview"
                >
                    {{ previewLoading ? t("ops.placement.previewing") : t("ops.placement.previewAction") }}
                </BaseButton>
            </div>
            <p v-if="stacksError" class="op-error" role="alert" data-cy="ops-placement-stacks-error">
                <Icon name="alert" :size="14" />
                <span class="op-error-text">{{ stacksError }}</span>
            </p>
            <p v-if="previewError" class="op-error" role="alert" data-cy="ops-placement-preview-error">
                <Icon name="alert" :size="14" />
                <span class="op-error-text">{{ previewError }}</span>
            </p>
            <p v-if="previewLoading && !plan" class="op-state" role="status" data-cy="ops-placement-preview-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.placement.previewing") }}</span>
            </p>
            <template v-if="plan">
                <PlacementPlanDetails :plan="plan" />
                <div class="op-execute-row">
                    <BaseButton
                        variant="primary"
                        icon="arrow-right"
                        :loading="executing"
                        :disabled="busy || executing || previewLoading || !plan.executable"
                        data-cy="ops-placement-execute"
                        @click="confirmExecute"
                    >
                        {{ executing ? t("ops.placement.executing") : t("ops.placement.executeAction") }}
                    </BaseButton>
                    <span class="op-actions-hint">
                        {{ plan.executable ? t("ops.placement.executeHint") : t("ops.placement.executeBlockedHint") }}
                    </span>
                </div>
            </template>
            <PlacementExecutionNotice
                :result="executeResult"
                :error="executeError"
                :error-title-key="executeErrorTitleKey"
                :reasons="executeReasons"
                :rollback="executeRollback"
                :audit-run-id="executeAuditRunId"
            />
        </BaseCard>

        <BaseCard v-else padding="md" data-cy="ops-placement-remote-note">
            <p class="op-note" role="note">
                <Icon name="info" :size="14" />
                <span>{{ t("ops.placement.remoteNote") }}</span>
            </p>
        </BaseCard>

        <BaseCard v-if="localSelected" padding="md" data-cy="ops-placement-history">
            <div class="op-card-head">
                <div class="op-card-heading">
                    <h2 class="section-label op-card-title">{{ t("ops.placement.historyTitle") }}</h2>
                    <p class="op-desc">{{ t("ops.placement.historyDescription") }}</p>
                </div>
                <div class="op-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="runsLoading"
                        :disabled="busy || runsLoading"
                        data-cy="ops-placement-history-refresh"
                        @click="loadHistory"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>
            <p v-if="runsLoading && runs.length === 0" class="op-state" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </p>
            <div v-else-if="runsError" class="op-error" role="alert" data-cy="ops-placement-history-error">
                <Icon name="alert" :size="14" />
                <span class="op-error-text">{{ runsError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="busy || runsLoading" @click="loadHistory">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <BaseEmptyState
                v-else-if="historyRows.length === 0"
                icon="activity"
                :title="t('ops.placement.historyEmpty')"
                :description="t('ops.placement.historyEmptyDescription')"
            />
            <ul v-else class="op-history-list">
                <li
                    v-for="row in historyRows"
                    :key="row.run.id"
                    class="op-history-row"
                    :data-run-status="row.run.status"
                    data-cy="placement-history-row"
                >
                    <div class="op-history-head">
                        <BaseBadge :tone="runStatusTone(row.run.status)" dot>{{ runStatusLabel(row.run.status) }}</BaseBadge>
                        <BaseBadge v-if="row.summary.automatic" tone="accent">{{ t("ops.placement.historyAutomatic") }}</BaseBadge>
                        <span class="op-history-stack mono">{{ row.run.stackName || "—" }}</span>
                        <span class="op-history-time">{{ timeLabel(row.run.startedAt) }}</span>
                        <span v-if="row.run.durationMs !== null" class="op-history-meta">
                            {{ t("ops.activity.duration", { duration: formatDuration(row.run.durationMs) }) }}
                        </span>
                    </div>
                    <ul class="op-history-summary">
                        <li v-if="row.summary.targetNodeId">
                            {{
                                t("ops.placement.historyTarget", {
                                    target: row.summary.targetName || row.summary.targetNodeId,
                                    node: row.summary.targetNodeId,
                                })
                            }}
                        </li>
                        <li v-if="row.summary.outcome">
                            {{ t("ops.placement.historyOutcome", { outcome: runStatusLabel(row.summary.outcome) }) }}
                        </li>
                        <li v-if="row.summary.error">{{ t("ops.placement.historyError", { error: row.summary.error }) }}</li>
                        <li v-if="row.summary.rollback">
                            {{ t("ops.placement.rollbackLabel", { rollback: rollbackLabel(row.summary.rollback) }) }}
                        </li>
                        <li v-if="row.summary.refusalCodes.length > 0">
                            {{ t("ops.placement.historyRefusals", { codes: row.summary.refusalCodes.join(", ") }) }}
                        </li>
                        <li v-if="row.summary.truncated">{{ t("ops.placement.historyTruncated") }}</li>
                    </ul>
                    <details v-if="row.summary.raw" class="op-history-raw">
                        <summary>{{ t("ops.placement.historyDetail") }}</summary>
                        <pre class="op-history-raw-text">{{ row.summary.raw }}</pre>
                    </details>
                </li>
            </ul>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import PlacementExecutionNotice from "./PlacementExecutionNotice.vue";
import PlacementPlanDetails from "./PlacementPlanDetails.vue";
import { formatDateTime, formatDuration } from "../../lib/format";
import { translateMessage, useI18n } from "../../lib/i18n";
import {
    PLACEMENT_RUN_KIND,
    executeGatewayPlacement,
    placementConfigToForm,
    placementErrorView,
    placementFormBusy,
    placementRollbackKey,
    placementRunDetailSummary,
    previewGatewayPlacement,
    validatePlacementForm,
} from "../../lib/gateway-placement";
import type {
    GatewayPlacementExecuteRes,
    GatewayPlacementPlan,
    PlacementField,
    PlacementFormValues,
    PlacementRefusalReason,
} from "../../lib/gateway-placement";
import { OPS_LIST_DEFAULT_LIMIT, listOpsRuns, opsConfigToInput, runOpsTask, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic, OpsRun } from "../../lib/ops";
import { connection } from "../../lib/socket";
import type { SelectOption } from "../../lib/types";
import { confirm } from "../../stores/confirm";
import { stacksForEndpoint, requestStackList } from "../../stores/stacks";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
    endpoint: string;
    preselectedStack?: string;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
}>();

const { t, locale } = useI18n();

const localSelected = computed(() => props.endpoint === "");

const form = ref<PlacementFormValues>(placementConfigToForm(props.config.placement));
const showErrors = ref(false);
const saving = ref(false);
const executing = ref(false);
const autoRunning = ref(false);
const saveError = ref("");
const autoError = ref("");

const validation = computed(() => validatePlacementForm(form.value));
const busy = computed(
    () => placementFormBusy({ disabled: props.disabled, saving: saving.value, executing: executing.value }) || autoRunning.value,
);

watch(
    () => props.config,
    (config) => {
        form.value = placementConfigToForm(config.placement);
        showErrors.value = false;
        saveError.value = "";
        autoError.value = "";
    },
    { immediate: true },
);

function fieldError(field: PlacementField): string {
    if (!showErrors.value || !validation.value.errors[field]) {
        return "";
    }
    return t("ops.placement.errors." + field);
}

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function clearPlan(): void {
    previewRequest += 1;
    previewLoading.value = false;
    previewError.value = "";
    plan.value = null;
    executeResult.value = null;
    executeError.value = "";
    executeErrorTitleKey.value = "ops.placement.executeFailedTitle";
    executeReasons.value = [];
    executeRollback.value = null;
    executeAuditRunId.value = null;
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const result = validatePlacementForm(form.value);
    if (!result.values) {
        saveError.value = t("ops.placement.errors.fixErrors");
        return;
    }
    saving.value = true;
    saveError.value = "";
    const input = opsConfigToInput(props.config);
    input.placement = result.values;
    const res = await setOpsConfig(input, props.endpoint);
    saving.value = false;
    if (!res.ok || !res.config) {
        saveError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    showErrors.value = false;
    autoError.value = "";
    clearPlan();
    emit("saved", res.config);
    toastSuccess(t("ops.placement.saved"));
}

const localStacks = computed(() => stacksForEndpoint(""));
const stacksLoading = ref(false);
const stacksError = ref("");
const selectedStack = ref(props.preselectedStack ?? "");

watch(
    () => props.preselectedStack,
    (name) => {
        if (name && name !== selectedStack.value) {
            selectedStack.value = name;
        }
    },
);

const stackOptions = computed<SelectOption[]>(() => {
    const options: SelectOption[] = localStacks.value.map((stack) => ({ value: stack.name, label: stack.name }));
    if (selectedStack.value && !options.some((option) => option.value === selectedStack.value)) {
        options.unshift({ value: selectedStack.value, label: selectedStack.value });
    }
    return [{ value: "", label: t("ops.placement.stackPlaceholder"), disabled: true }, ...options];
});

async function loadStacks(): Promise<void> {
    if (props.disabled || !localSelected.value) {
        return;
    }
    stacksLoading.value = true;
    stacksError.value = "";
    const res = await requestStackList("", { silent: true });
    stacksLoading.value = false;
    if (!res.ok) {
        stacksError.value = errorText(res, "ops.placement.errors.loadStacks");
    }
}

const plan = ref<GatewayPlacementPlan | null>(null);
const previewLoading = ref(false);
const previewError = ref("");
let previewRequest = 0;

async function runPreview(): Promise<void> {
    if (props.disabled || !localSelected.value) {
        return;
    }
    const stackName = selectedStack.value.trim();
    if (!stackName) {
        previewError.value = t("ops.placement.errors.stackRequired");
        return;
    }
    const request = ++previewRequest;
    previewLoading.value = true;
    previewError.value = "";
    executeResult.value = null;
    executeError.value = "";
    executeErrorTitleKey.value = "ops.placement.executeFailedTitle";
    executeReasons.value = [];
    executeRollback.value = null;
    executeAuditRunId.value = null;
    const res = await previewGatewayPlacement(stackName);
    if (request !== previewRequest) {
        return;
    }
    previewLoading.value = false;
    if (!res.ok || !res.placement) {
        plan.value = null;
        previewError.value = errorText(res, "ops.placement.errors.previewFailed");
        return;
    }
    plan.value = res.placement;
}

const executeResult = ref<GatewayPlacementExecuteRes | null>(null);
const executeError = ref("");
const executeErrorTitleKey = ref("ops.placement.executeFailedTitle");
const executeReasons = ref<PlacementRefusalReason[]>([]);
const executeRollback = ref<string | null>(null);
const executeAuditRunId = ref<number | null>(null);

async function confirmExecute(): Promise<void> {
    if (executing.value || previewLoading.value || !plan.value || !plan.value.executable || !plan.value.selected) {
        return;
    }
    const stackName = selectedStack.value.trim();
    const target = plan.value.selected;
    const confirmed = await confirm({
        title: t("ops.placement.confirmTitle"),
        message: t("ops.placement.confirmMessage", {
            stack: stackName,
            target: target.name || target.nodeId,
            node: target.nodeId,
        }),
        confirmLabel: t("ops.placement.confirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    executing.value = true;
    executeResult.value = null;
    executeError.value = "";
    executeErrorTitleKey.value = "ops.placement.executeFailedTitle";
    executeReasons.value = [];
    executeRollback.value = null;
    executeAuditRunId.value = null;
    const res = await executeGatewayPlacement(stackName);
    executing.value = false;
    void loadHistory();
    if (res.ok && res.stackName) {
        executeResult.value = res;
        plan.value = null;
        toastSuccess(t("ops.placement.executeSucceeded", { stack: stackName }));
        void loadStacks();
        return;
    }
    const view = placementErrorView(res);
    executeError.value = res.code === "busy" ? t("ops.placement.errors.busy") : errorText(res, "ops.placement.errors.executeFailed");
    executeErrorTitleKey.value = view.titleKey;
    executeReasons.value = view.reasons;
    executeRollback.value = view.rollback;
    executeAuditRunId.value = view.auditRunId;
}

const runs = ref<OpsRun[]>([]);
const runsLoading = ref(false);
const runsError = ref("");

const historyRows = computed(() => runs.value.map((run) => ({ run, summary: placementRunDetailSummary(run.detail) })));
const lastAutoRun = computed(() => historyRows.value.find((row) => row.summary.automatic) ?? null);

async function runAutoPass(): Promise<void> {
    if (busy.value || autoRunning.value || props.disabled) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.placement.autoRunConfirmTitle"),
        message: t("ops.placement.autoRunConfirmMessage"),
        confirmLabel: t("ops.placement.autoRunConfirmButton"),
    });
    if (!confirmed) {
        return;
    }
    autoRunning.value = true;
    autoError.value = "";
    const res = await runOpsTask({ task: "placement-auto" }, props.endpoint);
    autoRunning.value = false;
    if (!res.ok) {
        autoError.value = errorText(res, "ops.placement.errors.autoRun");
        return;
    }
    toastSuccess(t("ops.placement.autoRunSucceeded"));
    void loadHistory();
    void loadStacks();
}

async function loadHistory(): Promise<void> {
    if (props.disabled || !localSelected.value) {
        return;
    }
    runsLoading.value = true;
    runsError.value = "";
    const res = await listOpsRuns({ limit: OPS_LIST_DEFAULT_LIMIT, kind: PLACEMENT_RUN_KIND }, "");
    runsLoading.value = false;
    if (!res.ok) {
        runsError.value = errorText(res, "ops.errors.loadRuns");
        return;
    }
    runs.value = res.runs ?? [];
}

function runStatusLabel(status: string): string {
    const key = "ops.activity.status." + status;
    const translated = t(key);
    return translated === key ? status : translated;
}

function runStatusTone(status: string): "ok" | "err" | "warn" | "accent" | "neutral" {
    if (status === "success") {
        return "ok";
    }
    if (status === "failed" || status === "rollback-failed") {
        return "err";
    }
    if (status === "refused" || status === "rolled-back") {
        return "warn";
    }
    if (status === "running") {
        return "accent";
    }
    return "neutral";
}

function rollbackLabel(value: string): string {
    const key = placementRollbackKey(value);
    return key ? t(key) : value;
}

function timeLabel(value: string): string {
    return formatDateTime(value, locale.value) || value;
}

watch(selectedStack, () => {
    clearPlan();
});

watch(
    () => props.endpoint,
    () => {
        if (localSelected.value) {
            void loadStacks();
            void loadHistory();
        } else {
            clearPlan();
            runs.value = [];
            runsError.value = "";
        }
    },
);

watch(
    () => connection.connected,
    (online) => {
        if (online && !props.disabled) {
            void loadHistory();
            if (localSelected.value) {
                void loadStacks();
            }
        }
    },
);

onMounted(() => {
    if (localSelected.value) {
        void loadStacks();
        void loadHistory();
    }
});
</script>

<style scoped>
.ops-placement {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
}

.op-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.op-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.op-card-heading {
    min-width: 0;
}

.op-card-title {
    margin: 0;
}

.op-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.op-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.op-fieldset {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
}

.op-legend {
    padding: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.op-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
}

.op-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
    color: var(--ink);
    font-size: 12.5px;
    line-height: 1.4;
    cursor: pointer;
}

.op-check input {
    flex: none;
    margin: 2px 0 0;
    accent-color: var(--accent);
}

.op-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.op-check-label {
    font-weight: 550;
}

.op-check-hint {
    color: var(--muted);
    font-size: 11px;
}

.op-limits {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.op-limits-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.op-limits-title {
    margin: 0;
    font-weight: 650;
}

.op-limits-text p {
    margin: 0;
}

.op-error {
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
}

.op-error-text {
    flex: 1;
    min-width: 140px;
}

.op-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
}

.op-actions-hint {
    color: var(--muted);
    font-size: 11px;
}

.op-picker {
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 12px;
}

.op-picker > :first-child {
    flex: 1 1 220px;
    min-width: 0;
}

.op-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.op-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.op-execute-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 14px;
}

.op-history-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 12px 0 0;
    padding: 0;
    list-style: none;
}

.op-history-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    font-size: 11.5px;
}

.op-history-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.op-history-stack {
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
}

.op-history-time,
.op-history-meta {
    color: var(--muted);
}

.op-history-summary {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--muted);
    line-height: 1.45;
}

.op-history-raw summary {
    cursor: pointer;
    color: var(--muted);
    font-size: 11px;
}

.op-history-raw-text {
    margin: 6px 0 0;
    padding: 8px;
    max-height: 180px;
    overflow: auto;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--surface-2, var(--surface));
    font-family: var(--font-mono);
    font-size: 10.5px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

@media (max-width: 767px) {
    .op-picker {
        align-items: stretch;
    }

    .op-picker > :first-child {
        flex-basis: 100%;
    }
}
</style>
