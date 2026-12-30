<template>
    <div class="ops-alerts" data-cy="ops-alerts-section">
        <BaseCard padding="md">
            <form class="ops-form" novalidate @submit.prevent="save">
                <div class="ops-card-head">
                    <div class="ops-card-heading">
                        <h2 class="section-label ops-card-title">{{ t("ops.alerts.title") }}</h2>
                        <p class="ops-desc">{{ t("ops.alerts.description") }}</p>
                    </div>
                </div>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.alerts.webhookTitle") }}</legend>
                    <label class="ops-check">
                        <input v-model="webhookEnabled" type="checkbox" :disabled="busy" data-cy="ops-webhook-enabled" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.alerts.webhookEnabled") }}</span>
                            <span class="ops-check-hint">{{ t("ops.alerts.webhookEnabledHint") }}</span>
                        </span>
                    </label>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-webhook-url"
                            :label="t('ops.alerts.webhookUrl')"
                            :hint="t('ops.alerts.webhookUrlHint')"
                            :error="urlError"
                        >
                            <BaseInput
                                id="ops-webhook-url"
                                v-model="webhookUrl"
                                type="url"
                                mono
                                :placeholder="t('ops.alerts.webhookUrlPlaceholder')"
                                :disabled="busy"
                                :invalid="Boolean(urlError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-webhook-url"
                            />
                        </BaseField>
                        <BaseField id="ops-webhook-secret" :label="t('ops.alerts.webhookSecret')" :hint="secretHint">
                            <BaseInput
                                id="ops-webhook-secret"
                                v-model="secretInput"
                                type="password"
                                autocomplete="new-password"
                                :placeholder="secretPlaceholder"
                                :disabled="busy || clearSecret"
                                data-cy="ops-webhook-secret"
                            />
                        </BaseField>
                    </div>
                    <label v-if="config.alerts.webhook.secretSet" class="ops-check ops-check-sm">
                        <input v-model="clearSecret" type="checkbox" :disabled="busy" data-cy="ops-webhook-secret-clear" />
                        <span>{{ t("ops.alerts.secretClear") }}</span>
                    </label>
                </fieldset>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.alerts.thresholdsTitle") }}</legend>
                    <div class="ops-grid ops-grid-3">
                        <BaseField
                            id="ops-stale-backup-hours"
                            :label="t('ops.alerts.staleBackupHours')"
                            :hint="t('ops.alerts.staleBackupHint')"
                            :error="staleError"
                        >
                            <BaseInput
                                id="ops-stale-backup-hours"
                                v-model="staleBackupHours"
                                type="number"
                                min="1"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(staleError)"
                                data-cy="ops-stale-backup-hours"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-store-min-free"
                            :label="t('ops.alerts.storeMinFreeMb')"
                            :hint="t('ops.alerts.storeMinFreeHint')"
                            :error="storeMinError"
                        >
                            <BaseInput
                                id="ops-store-min-free"
                                v-model="storeMinFreeMb"
                                type="number"
                                min="0"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(storeMinError)"
                                data-cy="ops-store-min-free"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-disk-used-percent"
                            :label="t('ops.alerts.diskUsedPercent')"
                            :hint="t('ops.alerts.diskUsedHint')"
                            :error="diskUsedError"
                        >
                            <BaseInput
                                id="ops-disk-used-percent"
                                v-model="diskUsedPercent"
                                type="number"
                                min="0"
                                max="100"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(diskUsedError)"
                                data-cy="ops-disk-used-percent"
                            />
                        </BaseField>
                    </div>
                    <div class="ops-checks-row">
                        <label class="ops-check ops-check-sm">
                            <input v-model="nodeOffline" type="checkbox" :disabled="busy" data-cy="ops-node-offline" />
                            <span>{{ t("ops.alerts.nodeOffline") }}</span>
                        </label>
                        <label class="ops-check ops-check-sm">
                            <input v-model="containers" type="checkbox" :disabled="busy" data-cy="ops-containers" />
                            <span>{{ t("ops.alerts.containers") }}</span>
                        </label>
                    </div>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-cooldown-minutes"
                            :label="t('ops.alerts.cooldownMinutes')"
                            :hint="t('ops.alerts.cooldownHint')"
                            :error="cooldownError"
                        >
                            <BaseInput
                                id="ops-cooldown-minutes"
                                v-model="cooldownMinutes"
                                type="number"
                                min="0"
                                step="any"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(cooldownError)"
                                data-cy="ops-cooldown-minutes"
                            />
                        </BaseField>
                    </div>
                </fieldset>

                <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-alerts-action-error">
                    <Icon name="alert" :size="14" />
                    <span>{{ actionError }}</span>
                </p>
                <p
                    v-if="testResult"
                    class="ops-test-result"
                    :class="testResult.ok ? 'is-ok' : 'is-err'"
                    role="status"
                    data-cy="ops-alerts-test-result"
                >
                    <Icon :name="testResult.ok ? 'check' : 'alert'" :size="14" />
                    <span>{{ testResult.message }}</span>
                </p>
                <div class="ops-actions">
                    <BaseButton type="submit" variant="primary" icon="save" :loading="saving" :disabled="busy" data-cy="ops-alerts-save">
                        {{ saving ? t("ops.actions.saving") : t("ops.alerts.save") }}
                    </BaseButton>
                    <BaseButton
                        type="button"
                        variant="secondary"
                        icon="link"
                        :loading="testing"
                        :disabled="busy"
                        data-cy="ops-alerts-test"
                        @click="testAlert"
                    >
                        {{ t("ops.alerts.test") }}
                    </BaseButton>
                    <span class="ops-actions-hint">{{ t("ops.alerts.testHint") }}</span>
                </div>
            </form>
        </BaseCard>

        <BaseCard padding="md">
            <div class="ops-card-head">
                <div class="ops-card-heading">
                    <h2 class="section-label ops-card-title">{{ t("ops.alerts.eventsTitle") }}</h2>
                    <p class="ops-desc">{{ t("ops.alerts.eventsDescription") }}</p>
                </div>
                <div class="ops-head-actions">
                    <BaseSelect
                        :model-value="String(limit)"
                        :options="limitOptions"
                        :disabled="disabled || loading"
                        :aria-label="t('ops.alerts.eventsLimit')"
                        data-cy="ops-events-limit"
                        @update:model-value="onLimitChange"
                    />
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="loading"
                        :disabled="disabled || loading"
                        data-cy="ops-events-refresh"
                        @click="emit('refresh-events')"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>
            <p v-if="loading && events.length === 0" class="ops-state" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.loading") }}</span>
            </p>
            <div v-else-if="error" class="ops-error" role="alert" data-cy="ops-events-error">
                <Icon name="alert" :size="14" />
                <span class="ops-error-text">{{ error }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="disabled || loading" @click="emit('refresh-events')">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <BaseEmptyState
                v-else-if="events.length === 0"
                icon="activity"
                :title="t('ops.alerts.eventsEmpty')"
                :description="t('ops.alerts.eventsEmptyDescription')"
            />
            <div v-else class="ops-table-wrap">
                <table class="ops-table" :aria-label="t('ops.alerts.eventsTitle')" :aria-busy="loading ? 'true' : undefined">
                    <thead>
                        <tr>
                            <th scope="col">{{ t("ops.alerts.columns.kind") }}</th>
                            <th scope="col">{{ t("ops.alerts.columns.subject") }}</th>
                            <th scope="col">{{ t("ops.alerts.columns.message") }}</th>
                            <th scope="col">{{ t("ops.alerts.columns.status") }}</th>
                            <th scope="col">{{ t("ops.alerts.columns.time") }}</th>
                            <th scope="col">{{ t("ops.alerts.columns.error") }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="event in events" :key="event.id" :data-event-status="event.status" data-cy="ops-event-row">
                            <td><BaseBadge tone="neutral" :title="event.kind">{{ kindLabel(event.kind) }}</BaseBadge></td>
                            <td class="ops-cell-subject">{{ event.subject }}</td>
                            <td class="ops-cell-message">{{ event.message }}</td>
                            <td>
                                <BaseBadge :tone="statusTone(event.status)" dot>{{ statusLabel(event.status) }}</BaseBadge>
                            </td>
                            <td class="ops-cell-time">{{ timeLabel(event.createdAt) }}</td>
                            <td class="ops-cell-error">{{ event.error || "—" }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatDateTime } from "../../lib/format";
import { translateMessage, useI18n } from "../../lib/i18n";
import { OPS_LIST_MAX_LIMIT, opsConfigToInput, setOpsConfig, testAlertChannel } from "../../lib/ops";
import type { OpsAlertEvent, OpsAlertStatus, OpsConfigPublic } from "../../lib/ops";
import type { SelectOption } from "../../lib/types";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    events: OpsAlertEvent[];
    loading: boolean;
    error: string;
    limit: number;
    disabled: boolean;
    endpoint: string;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
    (e: "refresh-events"): void;
    (e: "update:limit", value: number): void;
}>();

const { t, locale } = useI18n();

const ALERT_KINDS = new Set([
    "backup-failed",
    "backup-stale",
    "store-low-space",
    "host-disk",
    "container-down",
    "node-offline",
    "update-available",
    "update-failed",
    "update-check-failed",
    "update-rolled-back",
    "heal-failed",
    "prune-failed",
    "self-update-available",
    "self-update-pre-backup-failed",
    "self-update-failed",
    "placement-refused",
    "placement-failed",
    "gateway-move-refused",
    "gateway-move-failed",
    "test",
]);

const LIMIT_CHOICES = [25, 50, 100, OPS_LIST_MAX_LIMIT];

const webhookEnabled = ref(false);
const webhookUrl = ref("");
const secretInput = ref("");
const clearSecret = ref(false);
const staleBackupHours = ref("");
const storeMinFreeMb = ref("");
const diskUsedPercent = ref("");
const nodeOffline = ref(false);
const containers = ref(false);
const cooldownMinutes = ref("");
const showErrors = ref(false);
const saving = ref(false);
const testing = ref(false);
const actionError = ref("");
const testResult = ref<{ ok: boolean; message: string } | null>(null);

const busy = computed(() => props.disabled || saving.value || testing.value);

function syncFromConfig(): void {
    const alerts = props.config.alerts;
    webhookEnabled.value = alerts.webhook.enabled;
    webhookUrl.value = alerts.webhook.url;
    staleBackupHours.value = String(alerts.thresholds.staleBackupHours);
    storeMinFreeMb.value = String(alerts.thresholds.storeMinFreeMb);
    diskUsedPercent.value = String(alerts.thresholds.diskUsedPercent);
    nodeOffline.value = alerts.thresholds.nodeOffline;
    containers.value = alerts.thresholds.containers;
    cooldownMinutes.value = String(alerts.cooldownMinutes);
    secretInput.value = "";
    clearSecret.value = false;
    showErrors.value = false;
    actionError.value = "";
}

watch(() => props.config, syncFromConfig, { immediate: true });

function isHttpUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw.trim());
        return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
    } catch {
        return false;
    }
}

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

const urlValid = computed(() => !webhookEnabled.value || isHttpUrl(webhookUrl.value));
const urlError = computed(() => (showErrors.value && !urlValid.value ? t("ops.alerts.urlInvalid") : ""));
const staleError = computed(() =>
    showErrors.value && parseNumber(staleBackupHours.value, 0, 8760, true) === null ? t("ops.alerts.staleBackupInvalid") : "",
);
const storeMinError = computed(() =>
    showErrors.value && parseNumber(storeMinFreeMb.value, 0, 10_000_000) === null ? t("ops.alerts.storeMinFreeInvalid") : "",
);
const diskUsedError = computed(() =>
    showErrors.value && parseNumber(diskUsedPercent.value, 0, 100) === null ? t("ops.alerts.diskUsedInvalid") : "",
);
const cooldownError = computed(() =>
    showErrors.value && parseNumber(cooldownMinutes.value, 0, 10_000_000) === null ? t("ops.alerts.cooldownInvalid") : "",
);

const secretHint = computed(() => {
    if (props.config.alerts.webhook.secretSet) {
        return t("ops.alerts.secretConfigured");
    }
    return t("ops.alerts.secretNotConfigured");
});

const secretPlaceholder = computed(() => {
    if (clearSecret.value) {
        return t("ops.alerts.secretClearing");
    }
    if (props.config.alerts.webhook.secretSet) {
        return t("ops.alerts.secretPlaceholder");
    }
    return t("ops.alerts.secretPlaceholderEmpty");
});

const limitOptions = computed<SelectOption[]>(() =>
    LIMIT_CHOICES.map((count) => ({
        value: String(count),
        label: t("ops.alerts.eventsLimitOption", { count }),
    })),
);

function onLimitChange(raw: string): void {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) {
        emit("update:limit", value);
    }
}

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    showErrors.value = true;
    const stale = parseNumber(staleBackupHours.value, 0, 8760, true);
    const storeMin = parseNumber(storeMinFreeMb.value, 0, 10_000_000);
    const diskUsed = parseNumber(diskUsedPercent.value, 0, 100);
    const cooldown = parseNumber(cooldownMinutes.value, 0, 10_000_000);
    if (!urlValid.value || stale === null || storeMin === null || diskUsed === null || cooldown === null) {
        actionError.value = t("ops.alerts.fixErrors");
        return;
    }
    const input = opsConfigToInput(props.config);
    input.alerts = {
        webhook: {
            enabled: webhookEnabled.value,
            url: webhookUrl.value.trim(),
        },
        thresholds: {
            staleBackupHours: stale,
            storeMinFreeMb: storeMin,
            diskUsedPercent: diskUsed,
            nodeOffline: nodeOffline.value,
            containers: containers.value,
        },
        cooldownMinutes: cooldown,
    };
    if (clearSecret.value) {
        input.alerts.webhook.secret = "";
    } else if (secretInput.value.trim().length > 0) {
        input.alerts.webhook.secret = secretInput.value;
    }
    saving.value = true;
    actionError.value = "";
    const res = await setOpsConfig(input, props.endpoint);
    saving.value = false;
    if (!res.ok || !res.config) {
        actionError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    secretInput.value = "";
    clearSecret.value = false;
    showErrors.value = false;
    testResult.value = null;
    emit("saved", res.config);
    toastSuccess(t("ops.alerts.saved"));
}

async function testAlert(): Promise<void> {
    if (busy.value) {
        return;
    }
    testing.value = true;
    testResult.value = null;
    const res = await testAlertChannel(props.endpoint);
    testing.value = false;
    if (!res.ok) {
        testResult.value = { ok: false, message: errorText(res, "ops.errors.test") };
        return;
    }
    if (res.delivered) {
        testResult.value = { ok: true, message: t("ops.alerts.testDelivered") };
        return;
    }
    const detail = typeof res.error === "string" ? res.error.trim() : "";
    testResult.value = {
        ok: false,
        message: detail ? t("ops.alerts.testNotDeliveredDetail", { error: detail }) : t("ops.alerts.testNotDelivered"),
    };
}

function kindLabel(kind: string): string {
    return ALERT_KINDS.has(kind) ? t("ops.kinds." + kind) : kind;
}

function statusTone(status: OpsAlertStatus): "ok" | "warn" | "err" | "neutral" {
    if (status === "sent") {
        return "ok";
    }
    if (status === "failed") {
        return "err";
    }
    if (status === "pending") {
        return "warn";
    }
    return "neutral";
}

function statusLabel(status: OpsAlertStatus): string {
    if (status === "pending" || status === "sent" || status === "failed" || status === "skipped") {
        return t("ops.alerts.status." + status);
    }
    return String(status);
}

function timeLabel(value: string): string {
    return formatDateTime(value, locale.value) || value;
}
</script>

<style scoped>
.ops-alerts {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.ops-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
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

.ops-head-actions select {
    width: 150px;
}

.ops-fieldset {
    display: flex;
    flex-direction: column;
    gap: 12px;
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

.ops-grid-3 {
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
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

.ops-checks-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 20px;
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
}

.ops-error-text {
    flex: 1;
    min-width: 140px;
}

.ops-test-result {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    font-size: 12px;
}

.ops-test-result.is-ok {
    border-color: var(--ok-line);
    background: var(--ok-soft);
    color: var(--ok);
}

.ops-test-result.is-err {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.ops-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.ops-actions-hint {
    color: var(--muted);
    font-size: 11px;
}

.ops-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 6px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.ops-table-wrap {
    margin-top: 12px;
    overflow-x: auto;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
}

.ops-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
}

.ops-table th,
.ops-table td {
    padding: 8px 12px;
    border-bottom: 1px solid var(--line-soft);
    text-align: left;
    vertical-align: top;
}

.ops-table th {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    white-space: nowrap;
}

.ops-table tbody tr:last-child td {
    border-bottom: 0;
}

.ops-cell-subject {
    font-weight: 550;
    overflow-wrap: anywhere;
}

.ops-cell-message,
.ops-cell-error {
    min-width: 160px;
    max-width: 320px;
    overflow-wrap: anywhere;
    color: var(--muted);
}

.ops-cell-error {
    color: var(--err);
}

.ops-cell-time {
    white-space: nowrap;
    color: var(--muted);
}

@media (max-width: 767px) {
    .ops-head-actions {
        width: 100%;
    }

    .ops-head-actions select {
        flex: 1;
        width: auto;
    }
}
</style>
