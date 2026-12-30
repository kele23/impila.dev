<template>
    <div class="ops-hygiene" data-cy="ops-hygiene-section">
        <BaseCard padding="md">
            <form class="ops-form" novalidate @submit.prevent="save">
                <div class="ops-card-head">
                    <div class="ops-card-heading">
                        <h2 class="section-label ops-card-title">{{ t("ops.hygiene.title") }}</h2>
                        <p class="ops-desc">{{ t("ops.hygiene.description") }}</p>
                    </div>
                    <div class="ops-head-actions">
                        <BaseButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            icon="trash"
                            :loading="running"
                            :disabled="busy || running"
                            data-cy="ops-prune-run"
                            @click="runPrune"
                        >
                            {{ t("ops.hygiene.runNow") }}
                        </BaseButton>
                    </div>
                </div>

                <label class="ops-check">
                    <input v-model="enabled" type="checkbox" :disabled="busy" data-cy="ops-hygiene-enabled" />
                    <span class="ops-check-text">
                        <span class="ops-check-label">{{ t("ops.hygiene.enabled") }}</span>
                        <span class="ops-check-hint">{{ t("ops.hygiene.enabledHint") }}</span>
                    </span>
                </label>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.hygiene.resourcesTitle") }}</legend>
                    <div class="ops-checks-col">
                        <label class="ops-check ops-check-sm">
                            <input v-model="pruneDanglingImages" type="checkbox" :disabled="busy" data-cy="ops-prune-dangling-images" />
                            <span>{{ t("ops.hygiene.pruneDanglingImages") }}</span>
                        </label>
                        <label class="ops-check ops-check-sm">
                            <input v-model="pruneBuildCache" type="checkbox" :disabled="busy" data-cy="ops-prune-build-cache" />
                            <span>{{ t("ops.hygiene.pruneBuildCache") }}</span>
                        </label>
                        <label class="ops-check ops-check-sm">
                            <input v-model="pruneOrphanVolumes" type="checkbox" :disabled="busy" data-cy="ops-prune-orphan-volumes" />
                            <span class="ops-check-text">
                                <span>{{ t("ops.hygiene.pruneOrphanVolumes") }}</span>
                                <span class="ops-check-hint">{{ t("ops.hygiene.pruneOrphanVolumesHint") }}</span>
                            </span>
                        </label>
                    </div>
                </fieldset>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.hygiene.thresholdsTitle") }}</legend>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-hygiene-min-free"
                            :label="t('ops.hygiene.minFreePercent')"
                            :hint="t('ops.hygiene.minFreePercentHint')"
                            :error="minFreeError"
                        >
                            <BaseInput
                                id="ops-hygiene-min-free"
                                v-model="minFreePercent"
                                type="number"
                                min="0"
                                max="100"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(minFreeError)"
                                data-cy="ops-hygiene-min-free"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-hygiene-interval"
                            :label="t('ops.hygiene.intervalHours')"
                            :hint="t('ops.hygiene.intervalHint')"
                            :error="intervalError"
                        >
                            <BaseInput
                                id="ops-hygiene-interval"
                                v-model="intervalHours"
                                type="number"
                                min="1"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(intervalError)"
                                data-cy="ops-hygiene-interval"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <p class="ops-note">{{ t("ops.hygiene.manualHint") }}</p>
                <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-hygiene-action-error">
                    <Icon name="alert" :size="14" />
                    <span>{{ actionError }}</span>
                </p>
                <p v-if="runMessage" class="ops-run-result" role="status" data-cy="ops-hygiene-run-result">
                    <Icon name="check" :size="14" />
                    <span>{{ runMessage }}</span>
                </p>
                <div class="ops-actions">
                    <BaseButton type="submit" variant="primary" icon="save" :loading="saving" :disabled="busy" data-cy="ops-hygiene-save">
                        {{ saving ? t("ops.actions.saving") : t("ops.hygiene.save") }}
                    </BaseButton>
                </div>
            </form>
        </BaseCard>
        <OpsLogRotationSection
            :config="config"
            :disabled="disabled"
            :endpoint="endpoint"
            @saved="(savedConfig) => emit('saved', savedConfig)"
            @ran="emit('ran')"
        />
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import Icon from "../ui/Icon.vue";
import OpsLogRotationSection from "./OpsLogRotationSection.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { opsConfigToInput, runOpsTask, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic } from "../../lib/ops";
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
const pruneDanglingImages = ref(false);
const pruneBuildCache = ref(false);
const pruneOrphanVolumes = ref(false);
const minFreePercent = ref("");
const intervalHours = ref("");
const showErrors = ref(false);
const saving = ref(false);
const running = ref(false);
const actionError = ref("");
const runMessage = ref("");

const busy = computed(() => props.disabled || saving.value);

function syncFromConfig(): void {
    const hygiene = props.config.hygiene;
    enabled.value = hygiene.enabled;
    pruneDanglingImages.value = hygiene.pruneDanglingImages;
    pruneBuildCache.value = hygiene.pruneBuildCache;
    pruneOrphanVolumes.value = hygiene.pruneOrphanVolumes;
    minFreePercent.value = String(hygiene.minFreePercent);
    intervalHours.value = String(hygiene.intervalHours);
    showErrors.value = false;
    actionError.value = "";
}

watch(() => props.config, syncFromConfig, { immediate: true });

function parseNumber(raw: string, min: number, max: number, exclusiveMin = false): number | null {
    const trimmed = raw.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value)) {
        return null;
    }
    if (exclusiveMin ? value <= min : value < min) {
        return null;
    }
    if (value > max) {
        return null;
    }
    return value;
}

const minFreeError = computed(() =>
    showErrors.value && parseNumber(minFreePercent.value, 0, 100) === null ? t("ops.hygiene.minFreeInvalid") : "",
);
const intervalError = computed(() =>
    showErrors.value && parseNumber(intervalHours.value, 0, 8760, true) === null ? t("ops.hygiene.intervalInvalid") : "",
);

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const minFree = parseNumber(minFreePercent.value, 0, 100);
    const interval = parseNumber(intervalHours.value, 0, 8760, true);
    if (minFree === null || interval === null) {
        actionError.value = t("ops.hygiene.fixErrors");
        return;
    }
    const input = opsConfigToInput(props.config);
    input.hygiene = {
        enabled: enabled.value,
        pruneDanglingImages: pruneDanglingImages.value,
        pruneBuildCache: pruneBuildCache.value,
        pruneOrphanVolumes: pruneOrphanVolumes.value,
        minFreePercent: minFree,
        intervalHours: interval,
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
    toastSuccess(t("ops.hygiene.saved"));
}

function runStatusLabel(status: string): string {
    if (status === "success" || status === "failed" || status === "running") {
        return t("ops.activity.status." + status);
    }
    return status;
}

async function runPrune(): Promise<void> {
    if (busy.value || running.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.hygiene.runConfirmTitle"),
        message: t("ops.hygiene.runConfirmMessage"),
        confirmLabel: t("ops.hygiene.runConfirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    running.value = true;
    actionError.value = "";
    runMessage.value = "";
    const res = await runOpsTask({ task: "prune" }, props.endpoint);
    running.value = false;
    if (!res.ok) {
        actionError.value = errorText(res, "ops.errors.task");
        return;
    }
    const status = res.run ? runStatusLabel(res.run.status) : "";
    runMessage.value = status ? t("ops.hygiene.runStatus", { status }) : t("ops.hygiene.runFinished");
    emit("ran");
}
</script>

<style scoped>
.ops-hygiene {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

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

.ops-check-sm {
    font-size: 12px;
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

.ops-checks-col {
    display: flex;
    flex-direction: column;
    gap: 8px;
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
</style>
