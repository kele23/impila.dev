<template>
    <section class="schedule-section" :aria-label="t('stacks.backup.schedule.title')" data-cy="backup-schedule-section">
        <div class="schedule-head">
            <h3 class="backup-section-title">{{ t("stacks.backup.schedule.title") }}</h3>
            <BaseBadge v-if="schedule && !loading" :tone="enabled ? 'ok' : 'neutral'" dot data-cy="backup-schedule-badge">
                {{ enabled ? t("stacks.backup.schedule.enabledBadge") : t("stacks.backup.schedule.pausedBadge") }}
            </BaseBadge>
        </div>
        <p class="schedule-desc">{{ t("stacks.backup.schedule.description") }}</p>

        <p v-if="loading" class="backup-state" role="status" data-cy="backup-schedule-loading">
            <BaseSpinner size="sm" />
            <span>{{ t("stacks.backup.schedule.loading") }}</span>
        </p>
        <div v-else-if="loadError" class="backup-error schedule-load-error" role="alert" data-cy="backup-schedule-error">
            <span>{{ loadError }}</span>
            <BaseButton
                size="sm"
                variant="secondary"
                icon="rotate"
                :disabled="disabled"
                data-cy="backup-schedule-retry"
                @click="loadSchedule"
            >
                {{ t("stacks.backup.schedule.retry") }}
            </BaseButton>
        </div>
        <form v-else class="schedule-form" novalidate @submit.prevent="saveSchedule">
            <label class="backup-check">
                <input v-model="enabled" type="checkbox" :disabled="busy" data-cy="backup-schedule-enabled" />
                <span class="backup-check-text">
                    <span class="backup-check-label">{{ t("stacks.backup.schedule.enabledLabel") }}</span>
                    <span class="backup-check-hint">{{ t("stacks.backup.schedule.enabledHint") }}</span>
                </span>
            </label>

            <div class="schedule-grid">
                <BaseField id="backup-schedule-frequency" :label="t('stacks.backup.schedule.frequencyLabel')">
                    <BaseSelect
                        id="backup-schedule-frequency"
                        v-model="frequency"
                        :options="frequencyOptions"
                        :disabled="busy"
                        data-cy="backup-schedule-frequency"
                    />
                </BaseField>
                <BaseField v-if="frequency === 'weekly'" id="backup-schedule-weekday" :label="t('stacks.backup.schedule.weekdayLabel')">
                    <BaseSelect
                        id="backup-schedule-weekday"
                        v-model="weekday"
                        :options="weekdayOptions"
                        :disabled="busy"
                        data-cy="backup-schedule-weekday"
                    />
                </BaseField>
                <BaseField
                    id="backup-schedule-time"
                    :label="t('stacks.backup.schedule.timeLabel')"
                    :hint="t('stacks.backup.schedule.timeHint')"
                >
                    <BaseInput id="backup-schedule-time" v-model="atTime" type="time" :disabled="busy" data-cy="backup-schedule-time" />
                </BaseField>
                <BaseField
                    id="backup-schedule-target"
                    :label="t('stacks.backup.schedule.targetLabel')"
                    :hint="t('stacks.backup.schedule.targetHint')"
                >
                    <BaseSelect
                        id="backup-schedule-target"
                        v-model="target"
                        :options="targetOptions"
                        :disabled="busy || targetsLoading"
                        data-cy="backup-schedule-target"
                    />
                </BaseField>
                <BaseField
                    id="backup-schedule-timezone"
                    class="schedule-timezone"
                    :label="t('stacks.backup.schedule.timezoneLabel')"
                    :hint="t('stacks.backup.schedule.timezoneHint')"
                >
                    <BaseSelect
                        id="backup-schedule-timezone"
                        v-model="timezone"
                        :options="timezoneOptions"
                        :disabled="busy"
                        data-cy="backup-schedule-timezone"
                    />
                </BaseField>
            </div>

            <fieldset class="schedule-retention">
                <legend class="schedule-legend">{{ t("stacks.backup.schedule.retentionTitle") }}</legend>
                <div class="schedule-retention-grid">
                    <BaseField
                        id="backup-keep-last"
                        :label="t('stacks.backup.schedule.keepLastLabel')"
                        :hint="t('stacks.backup.schedule.keepLastHint')"
                    >
                        <BaseInput
                            id="backup-keep-last"
                            v-model="keepLast"
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            inputmode="numeric"
                            :disabled="busy"
                            data-cy="backup-keep-last"
                        />
                    </BaseField>
                    <BaseField
                        id="backup-keep-daily"
                        :label="t('stacks.backup.schedule.keepDailyLabel')"
                        :hint="t('stacks.backup.schedule.keepDailyHint')"
                    >
                        <BaseInput
                            id="backup-keep-daily"
                            v-model="keepDaily"
                            type="number"
                            min="0"
                            max="366"
                            step="1"
                            inputmode="numeric"
                            :disabled="busy"
                            data-cy="backup-keep-daily"
                        />
                    </BaseField>
                    <BaseField
                        id="backup-keep-weekly"
                        :label="t('stacks.backup.schedule.keepWeeklyLabel')"
                        :hint="t('stacks.backup.schedule.keepWeeklyHint')"
                    >
                        <BaseInput
                            id="backup-keep-weekly"
                            v-model="keepWeekly"
                            type="number"
                            min="0"
                            max="104"
                            step="1"
                            inputmode="numeric"
                            :disabled="busy"
                            data-cy="backup-keep-weekly"
                        />
                    </BaseField>
                    <BaseField
                        id="backup-keep-monthly"
                        :label="t('stacks.backup.schedule.keepMonthlyLabel')"
                        :hint="t('stacks.backup.schedule.keepMonthlyHint')"
                    >
                        <BaseInput
                            id="backup-keep-monthly"
                            v-model="keepMonthly"
                            type="number"
                            min="0"
                            max="120"
                            step="1"
                            inputmode="numeric"
                            :disabled="busy"
                            data-cy="backup-keep-monthly"
                        />
                    </BaseField>
                </div>
                <p class="schedule-hint">{{ t("stacks.backup.schedule.retentionHint") }}</p>
            </fieldset>

            <p v-if="schedule && enabled" class="schedule-next" data-cy="backup-schedule-next">
                {{
                    schedule.nextRunAt
                        ? t("stacks.backup.schedule.nextRun", { when: formatDateTime(schedule.nextRunAt, locale) })
                        : t("stacks.backup.schedule.nextRunUnset")
                }}
            </p>
            <p v-else-if="schedule" class="schedule-next" data-cy="backup-schedule-paused">
                {{ t("stacks.backup.schedule.pausedNextRun") }}
            </p>
            <p v-if="actionError" class="backup-error" role="alert" data-cy="backup-schedule-action-error">{{ actionError }}</p>
            <div class="schedule-actions">
                <BaseButton
                    v-if="schedule"
                    variant="ghost"
                    size="sm"
                    class="schedule-delete"
                    :loading="deleting"
                    :disabled="busy"
                    data-cy="backup-schedule-delete"
                    @click="removeSchedule"
                >
                    {{ t("stacks.backup.schedule.delete") }}
                </BaseButton>
                <span class="schedule-actions-spacer"></span>
                <BaseButton
                    type="submit"
                    variant="primary"
                    size="sm"
                    icon="save"
                    :loading="saving"
                    :disabled="busy || targetsLoading"
                    data-cy="backup-schedule-save"
                >
                    {{ saving ? t("stacks.backup.schedule.saving") : t("stacks.backup.schedule.save") }}
                </BaseButton>
            </div>
        </form>
    </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import timezonesList from "timezones-list";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import { confirm } from "../../stores/confirm";
import { toastSuccess } from "../../stores/toasts";
import { formatDateTime } from "../../lib/format";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import {
    DEFAULT_SCHEDULE_RETENTION,
    backupScheduleTargetOptions,
    backupTimezoneOptions,
    defaultBackupTimezone,
    defaultSnapshotScheduleInput,
    deleteSnapshotSchedule,
    getSnapshotSchedule,
    isValidBackupTimezone,
    scheduleToInput,
    setSnapshotSchedule,
    validateScheduleDraft,
} from "../../lib/stack-backup";
import type {
    BackupTimezoneEntry,
    ScheduleDraft,
    SnapshotSchedule,
    SnapshotScheduleFrequency,
    SnapshotScheduleInput,
    SnapshotTargetInfo,
} from "../../lib/stack-backup";

const props = defineProps<{
    endpoint: string;
    stackName: string;
    targets: SnapshotTargetInfo[];
    targetsLoading?: boolean;
    disabled?: boolean;
}>();

const emit = defineEmits<{
    (e: "saved", schedule: SnapshotSchedule): void;
    (e: "deleted"): void;
}>();

const { t, locale } = useI18n();

const schedule = ref<SnapshotSchedule | null>(null);
const loading = ref(true);
const loadError = ref("");
const saving = ref(false);
const deleting = ref(false);
const actionError = ref("");

const enabled = ref(true);
const target = ref("local");
const frequency = ref<SnapshotScheduleFrequency>("daily");
const weekday = ref("1");
const atTime = ref("02:00");
const timezone = ref(defaultBackupTimezone());
const keepLast = ref(String(DEFAULT_SCHEDULE_RETENTION.keepLast));
const keepDaily = ref(String(DEFAULT_SCHEDULE_RETENTION.keepDaily));
const keepWeekly = ref(String(DEFAULT_SCHEDULE_RETENTION.keepWeekly));
const keepMonthly = ref(String(DEFAULT_SCHEDULE_RETENTION.keepMonthly));

let loadRequest = 0;

const busy = computed(() => saving.value || deleting.value || props.disabled === true);

const frequencyOptions = computed(() => [
    { value: "daily", label: t("stacks.backup.schedule.frequencyDaily") },
    { value: "weekly", label: t("stacks.backup.schedule.frequencyWeekly") },
]);

const weekdayOptions = computed(() =>
    [
        { value: "1", key: "mon" },
        { value: "2", key: "tue" },
        { value: "3", key: "wed" },
        { value: "4", key: "thu" },
        { value: "5", key: "fri" },
        { value: "6", key: "sat" },
        { value: "0", key: "sun" },
    ].map((entry) => ({
        value: entry.value,
        label: t(`stacks.backup.schedule.weekdays.${entry.key}`),
    })),
);

const targetOptions = computed(() =>
    backupScheduleTargetOptions(props.targets, t("stacks.backup.thisNode"), t("stacks.backup.offline"), target.value),
);

const timezoneOptions = computed(() => backupTimezoneOptions(timezonesList as BackupTimezoneEntry[], timezone.value));

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate(fallbackKey);
}

function syncTimezoneValue(): void {
    if (!isValidBackupTimezone(timezone.value)) {
        timezone.value = "UTC";
    }
}

function applyForm(value: SnapshotSchedule | null): void {
    const input = value ? scheduleToInput(value) : defaultSnapshotScheduleInput("local", defaultBackupTimezone());
    enabled.value = input.enabled !== false;
    target.value = input.target || "local";
    frequency.value = input.frequency === "weekly" ? "weekly" : "daily";
    weekday.value = String(input.weekday ?? 0);
    atTime.value = input.atTime;
    timezone.value = input.timezone || defaultBackupTimezone();
    keepLast.value = String(input.keepLast ?? DEFAULT_SCHEDULE_RETENTION.keepLast);
    keepDaily.value = String(input.keepDaily ?? DEFAULT_SCHEDULE_RETENTION.keepDaily);
    keepWeekly.value = String(input.keepWeekly ?? DEFAULT_SCHEDULE_RETENTION.keepWeekly);
    keepMonthly.value = String(input.keepMonthly ?? DEFAULT_SCHEDULE_RETENTION.keepMonthly);
    syncTimezoneValue();
}

async function loadSchedule(): Promise<void> {
    const request = ++loadRequest;
    loading.value = true;
    loadError.value = "";
    actionError.value = "";
    const res = await getSnapshotSchedule(props.endpoint, props.stackName);
    if (request !== loadRequest) {
        return;
    }
    loading.value = false;
    if (!res.ok) {
        loadError.value = errorText(res, "stacks.backup.errors.scheduleLoad");
        return;
    }
    schedule.value = res.schedule ?? null;
    applyForm(schedule.value);
}

function parseCount(value: string): number {
    const text = value.trim();
    if (!/^\d+$/.test(text)) {
        return Number.NaN;
    }
    return Number(text);
}

function buildDraft(): ScheduleDraft {
    return {
        target: target.value.trim(),
        frequency: frequency.value,
        atTime: atTime.value.trim(),
        weekday: frequency.value === "weekly" ? Number(weekday.value) : null,
        timezone: timezone.value,
        keepLast: parseCount(keepLast.value),
        keepDaily: parseCount(keepDaily.value),
        keepWeekly: parseCount(keepWeekly.value),
        keepMonthly: parseCount(keepMonthly.value),
    };
}

function buildInput(draft: ScheduleDraft): SnapshotScheduleInput {
    const input: SnapshotScheduleInput = {
        target: draft.target,
        frequency: draft.frequency,
        atTime: draft.atTime,
        timezone: draft.timezone,
        enabled: enabled.value,
        keepLast: draft.keepLast,
        keepDaily: draft.keepDaily,
        keepWeekly: draft.keepWeekly,
        keepMonthly: draft.keepMonthly,
    };
    if (draft.frequency === "weekly") {
        input.weekday = draft.weekday;
    }
    return input;
}

async function saveSchedule(): Promise<void> {
    if (busy.value) {
        return;
    }
    actionError.value = "";
    const draft = buildDraft();
    const validationKey = validateScheduleDraft(draft);
    if (validationKey) {
        actionError.value = t(validationKey);
        return;
    }
    saving.value = true;
    const res = await setSnapshotSchedule(props.endpoint, props.stackName, buildInput(draft));
    saving.value = false;
    if (!res.ok) {
        actionError.value = errorText(res, "stacks.backup.errors.scheduleSave");
        return;
    }
    if (res.schedule) {
        schedule.value = res.schedule;
    }
    toastSuccess(translate("stacks.backup.schedule.saved"));
    emit("saved", schedule.value as SnapshotSchedule);
}

async function removeSchedule(): Promise<void> {
    if (busy.value || !schedule.value) {
        return;
    }
    const ok = await confirm({
        title: t("stacks.backup.schedule.deleteConfirmTitle"),
        message: t("stacks.backup.schedule.deleteConfirmBody", { name: props.stackName }),
        confirmLabel: t("stacks.backup.schedule.delete"),
        cancelLabel: t("cancel"),
        danger: true,
    });
    if (!ok || busy.value) {
        return;
    }
    deleting.value = true;
    actionError.value = "";
    const res = await deleteSnapshotSchedule(props.endpoint, props.stackName);
    deleting.value = false;
    if (!res.ok) {
        actionError.value = errorText(res, "stacks.backup.errors.scheduleDelete");
        return;
    }
    schedule.value = null;
    applyForm(null);
    toastSuccess(translate("stacks.backup.schedule.deleted"));
    emit("deleted");
}

onMounted(() => {
    void loadSchedule();
});

watch(
    () => [props.endpoint, props.stackName] as const,
    () => {
        void loadSchedule();
    },
);
</script>

<style scoped>
.schedule-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.schedule-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.backup-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.schedule-desc {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.schedule-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.schedule-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 12px;
    min-width: 0;
}

.schedule-timezone {
    grid-column: 1 / -1;
}

.schedule-retention {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    margin: 0;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.schedule-legend {
    padding: 0 4px;
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
}

.schedule-retention-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 12px;
    min-width: 0;
}

.schedule-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
}

.schedule-next {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
}

.schedule-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.schedule-actions-spacer {
    flex: 1;
}

.schedule-delete {
    color: var(--err);
}

.schedule-delete:hover:not(:disabled) {
    background: var(--err-soft);
}

.schedule-load-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.backup-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.backup-error {
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.backup-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    user-select: none;
}

.backup-check input {
    flex: none;
    margin-top: 2px;
    cursor: pointer;
}

.backup-check input:disabled {
    cursor: default;
}

.backup-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.backup-check-label {
    color: var(--ink);
    font-size: 12.5px;
}

.backup-check-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

@media (max-width: 480px) {
    .schedule-actions {
        flex-wrap: wrap;
    }
}
</style>
