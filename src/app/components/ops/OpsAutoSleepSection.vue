<template>
    <div class="ops-auto-sleep" data-cy="ops-auto-sleep-section">
        <BaseCard padding="md">
            <form class="ops-form" novalidate @submit.prevent="save">
                <div class="ops-card-head">
                    <div class="ops-card-heading">
                        <h2 class="section-label ops-card-title">{{ t("ops.autoSleep.title") }}</h2>
                        <p class="ops-desc">{{ t("ops.autoSleep.description") }}</p>
                    </div>
                </div>

                <label class="ops-check">
                    <input v-model="enabled" type="checkbox" :disabled="busy" data-cy="ops-auto-sleep-enabled" />
                    <span class="ops-check-text">
                        <span class="ops-check-label">{{ t("ops.autoSleep.enabled") }}</span>
                        <span class="ops-check-hint">{{ t("ops.autoSleep.enabledHint") }}</span>
                    </span>
                </label>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.autoSleep.idleTitle") }}</legend>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-auto-sleep-idle-minutes"
                            :label="t('ops.autoSleep.idleMinutes')"
                            :hint="t('ops.autoSleep.idleMinutesHint')"
                            :error="idleError"
                        >
                            <BaseInput
                                id="ops-auto-sleep-idle-minutes"
                                v-model="idleMinutes"
                                type="number"
                                min="5"
                                max="10080"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(idleError)"
                                data-cy="ops-auto-sleep-idle-minutes"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <p class="ops-note" data-cy="ops-auto-sleep-activity-note">{{ t("ops.autoSleep.activityNote") }}</p>
                <p class="ops-note">{{ t("ops.autoSleep.perStackNote") }}</p>
                <p class="ops-note">{{ t("ops.autoSleep.wakeNote") }}</p>
                <p class="ops-note">{{ t("ops.autoSleep.limitsNote") }}</p>

                <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-auto-sleep-action-error">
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
                        data-cy="ops-auto-sleep-save"
                    >
                        {{ saving ? t("ops.actions.saving") : t("ops.autoSleep.save") }}
                    </BaseButton>
                </div>
            </form>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
    OPS_AUTO_SLEEP_MIN_IDLE_MINUTES,
    OPS_AUTO_SLEEP_MAX_IDLE_MINUTES,
    isValidAutoSleepIdleMinutes,
} from "../../../../common/ops-auto-sleep";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import Icon from "../ui/Icon.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { opsConfigToInput, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic } from "../../lib/ops";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
    endpoint: string;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
}>();

const { t } = useI18n();

const enabled = ref(false);
const idleMinutes = ref("");
const showErrors = ref(false);
const saving = ref(false);
const actionError = ref("");

const busy = computed(() => props.disabled || saving.value);

function syncFromConfig(): void {
    const autoSleep = props.config.autoSleep;
    enabled.value = autoSleep.enabled;
    idleMinutes.value = String(autoSleep.idleMinutes);
    showErrors.value = false;
    actionError.value = "";
}

watch(() => props.config, syncFromConfig, { immediate: true });

const parsedIdleMinutes = computed(() => {
    const trimmed = idleMinutes.value.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    return isValidAutoSleepIdleMinutes(value) ? value : null;
});

const idleError = computed(() => (showErrors.value && parsedIdleMinutes.value === null ? t("ops.autoSleep.idleInvalid") : ""));

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const minutes = parsedIdleMinutes.value;
    if (minutes === null) {
        actionError.value = t("ops.autoSleep.fixErrors", {
            min: OPS_AUTO_SLEEP_MIN_IDLE_MINUTES,
            max: OPS_AUTO_SLEEP_MAX_IDLE_MINUTES,
        });
        return;
    }
    const input = opsConfigToInput(props.config);
    input.autoSleep = { enabled: enabled.value, idleMinutes: minutes };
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
    toastSuccess(t("ops.autoSleep.saved"));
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
.ops-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
}
</style>
