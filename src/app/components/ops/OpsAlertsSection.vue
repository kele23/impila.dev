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
                    <div class="ops-actions">
                        <BaseButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            icon="link"
                            :loading="testingChannel === 'webhook'"
                            :disabled="busy"
                            data-cy="ops-webhook-test"
                            @click="testSingleChannel('webhook')"
                        >
                            {{ t("ops.alerts.testWebhook") }}
                        </BaseButton>
                        <p
                            v-if="channelTestResults.webhook"
                            class="ops-test-result"
                            :class="channelTestResults.webhook.ok ? 'is-ok' : 'is-err'"
                            role="status"
                            data-cy="ops-webhook-test-result"
                        >
                            <Icon :name="channelTestResults.webhook.ok ? 'check' : 'alert'" :size="14" />
                            <span>{{ channelTestResults.webhook.message }}</span>
                        </p>
                    </div>
                </fieldset>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.alerts.telegramTitle") }}</legend>
                    <label class="ops-check">
                        <input v-model="telegramEnabled" type="checkbox" :disabled="busy" data-cy="ops-telegram-enabled" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.alerts.telegramEnabled") }}</span>
                            <span class="ops-check-hint">{{ t("ops.alerts.telegramEnabledHint") }}</span>
                        </span>
                    </label>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-telegram-token"
                            :label="t('ops.alerts.telegramToken')"
                            :hint="telegramTokenHint"
                            :error="telegramTokenError"
                        >
                            <BaseInput
                                id="ops-telegram-token"
                                v-model="telegramTokenInput"
                                type="password"
                                autocomplete="new-password"
                                :placeholder="telegramTokenPlaceholder"
                                :disabled="busy || telegramClearToken"
                                :invalid="Boolean(telegramTokenError)"
                                spellcheck="false"
                                data-cy="ops-telegram-token"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-telegram-chat"
                            :label="t('ops.alerts.telegramChatId')"
                            :hint="t('ops.alerts.telegramChatIdHint')"
                            :error="telegramChatError"
                        >
                            <BaseInput
                                id="ops-telegram-chat"
                                v-model="telegramChatId"
                                mono
                                :placeholder="t('ops.alerts.telegramChatIdPlaceholder')"
                                :disabled="busy"
                                :invalid="Boolean(telegramChatError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-telegram-chat-id"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-telegram-thread"
                            :label="t('ops.alerts.telegramThreadId')"
                            :hint="t('ops.alerts.telegramThreadIdHint')"
                            :error="telegramThreadError"
                        >
                            <BaseInput
                                id="ops-telegram-thread"
                                v-model="telegramThreadId"
                                type="number"
                                min="1"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(telegramThreadError)"
                                data-cy="ops-telegram-thread-id"
                            />
                        </BaseField>
                    </div>
                    <label v-if="config.alerts.telegram.botTokenSet" class="ops-check ops-check-sm">
                        <input v-model="telegramClearToken" type="checkbox" :disabled="busy" data-cy="ops-telegram-token-clear" />
                        <span>{{ t("ops.alerts.secretClear") }}</span>
                    </label>
                    <div class="ops-actions">
                        <BaseButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            icon="link"
                            :loading="testingChannel === 'telegram'"
                            :disabled="busy"
                            data-cy="ops-telegram-test"
                            @click="testSingleChannel('telegram')"
                        >
                            {{ t("ops.alerts.testTelegram") }}
                        </BaseButton>
                        <p
                            v-if="channelTestResults.telegram"
                            class="ops-test-result"
                            :class="channelTestResults.telegram.ok ? 'is-ok' : 'is-err'"
                            role="status"
                            data-cy="ops-telegram-test-result"
                        >
                            <Icon :name="channelTestResults.telegram.ok ? 'check' : 'alert'" :size="14" />
                            <span>{{ channelTestResults.telegram.message }}</span>
                        </p>
                    </div>
                </fieldset>

                <fieldset class="ops-fieldset" :disabled="busy">
                    <legend class="ops-legend">{{ t("ops.alerts.emailTitle") }}</legend>
                    <label class="ops-check">
                        <input v-model="emailEnabled" type="checkbox" :disabled="busy" data-cy="ops-email-enabled" />
                        <span class="ops-check-text">
                            <span class="ops-check-label">{{ t("ops.alerts.emailEnabled") }}</span>
                            <span class="ops-check-hint">{{ t("ops.alerts.emailEnabledHint") }}</span>
                        </span>
                    </label>
                    <div class="ops-grid">
                        <BaseField
                            id="ops-email-host"
                            :label="t('ops.alerts.emailHost')"
                            :hint="t('ops.alerts.emailHostHint')"
                            :error="emailHostError"
                        >
                            <BaseInput
                                id="ops-email-host"
                                v-model="emailHost"
                                mono
                                placeholder="smtp.example.com"
                                :disabled="busy"
                                :invalid="Boolean(emailHostError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-email-host"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-port"
                            :label="t('ops.alerts.emailPort')"
                            :hint="t('ops.alerts.emailPortHint')"
                            :error="emailPortError"
                        >
                            <BaseInput
                                id="ops-email-port"
                                v-model="emailPort"
                                type="number"
                                min="1"
                                max="65535"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(emailPortError)"
                                data-cy="ops-email-port"
                            />
                        </BaseField>
                        <BaseField id="ops-email-security" :label="t('ops.alerts.emailSecurity')" :hint="t('ops.alerts.emailSecurityHint')">
                            <BaseSelect
                                :model-value="emailSecurity"
                                :options="emailSecurityOptions"
                                :disabled="busy"
                                :aria-label="t('ops.alerts.emailSecurity')"
                                data-cy="ops-email-security"
                                @update:model-value="onEmailSecurityChange"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-username"
                            :label="t('ops.alerts.emailUsername')"
                            :hint="t('ops.alerts.emailUsernameHint')"
                            :error="emailUsernameError"
                        >
                            <BaseInput
                                id="ops-email-username"
                                v-model="emailUsername"
                                :placeholder="t('ops.alerts.emailUsernamePlaceholder')"
                                :disabled="busy"
                                :invalid="Boolean(emailUsernameError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-email-username"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-password"
                            :label="t('ops.alerts.emailPassword')"
                            :hint="emailPasswordHint"
                            :error="emailPasswordError"
                        >
                            <BaseInput
                                id="ops-email-password"
                                v-model="emailPasswordInput"
                                type="password"
                                autocomplete="new-password"
                                :placeholder="emailPasswordPlaceholder"
                                :disabled="busy || emailClearPassword"
                                :invalid="Boolean(emailPasswordError)"
                                data-cy="ops-email-password"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-from"
                            :label="t('ops.alerts.emailFrom')"
                            :hint="t('ops.alerts.emailFromHint')"
                            :error="emailFromError"
                        >
                            <BaseInput
                                id="ops-email-from"
                                v-model="emailFrom"
                                mono
                                placeholder="impila@example.com"
                                :disabled="busy"
                                :invalid="Boolean(emailFromError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-email-from"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-recipients"
                            :label="t('ops.alerts.emailRecipients')"
                            :hint="t('ops.alerts.emailRecipientsHint')"
                            :error="emailRecipientsError"
                        >
                            <BaseInput
                                id="ops-email-recipients"
                                v-model="emailRecipients"
                                mono
                                placeholder="ops@example.com, admin@example.com"
                                :disabled="busy"
                                :invalid="Boolean(emailRecipientsError)"
                                autocomplete="off"
                                spellcheck="false"
                                data-cy="ops-email-recipients"
                            />
                        </BaseField>
                        <BaseField
                            id="ops-email-timeout"
                            :label="t('ops.alerts.emailTimeoutSeconds')"
                            :hint="t('ops.alerts.emailTimeoutHint')"
                            :error="emailTimeoutError"
                        >
                            <BaseInput
                                id="ops-email-timeout"
                                v-model="emailTimeoutSeconds"
                                type="number"
                                min="1"
                                max="60"
                                step="1"
                                inputmode="numeric"
                                :disabled="busy"
                                :invalid="Boolean(emailTimeoutError)"
                                data-cy="ops-email-timeout"
                            />
                        </BaseField>
                    </div>
                    <div class="ops-checks-row">
                        <label class="ops-check ops-check-sm">
                            <input v-model="emailTlsVerify" type="checkbox" :disabled="busy" data-cy="ops-email-tls-verify" />
                            <span>{{ t("ops.alerts.emailTlsVerify") }}</span>
                        </label>
                        <label v-if="config.alerts.email.passwordSet" class="ops-check ops-check-sm">
                            <input v-model="emailClearPassword" type="checkbox" :disabled="busy" data-cy="ops-email-password-clear" />
                            <span>{{ t("ops.alerts.secretClear") }}</span>
                        </label>
                    </div>
                    <p class="ops-check-hint">{{ t("ops.alerts.emailTlsVerifyHint") }}</p>
                    <div class="ops-actions">
                        <BaseButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            icon="link"
                            :loading="testingChannel === 'email'"
                            :disabled="busy"
                            data-cy="ops-email-test"
                            @click="testSingleChannel('email')"
                        >
                            {{ t("ops.alerts.testEmail") }}
                        </BaseButton>
                        <p
                            v-if="channelTestResults.email"
                            class="ops-test-result"
                            :class="channelTestResults.email.ok ? 'is-ok' : 'is-err'"
                            role="status"
                            data-cy="ops-email-test-result"
                        >
                            <Icon :name="channelTestResults.email.ok ? 'check' : 'alert'" :size="14" />
                            <span>{{ channelTestResults.email.message }}</span>
                        </p>
                    </div>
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
                <div v-if="allTestResults.length > 0" class="ops-test-results" data-cy="ops-alerts-test-results">
                    <p
                        v-for="result in allTestResults"
                        :key="result.channel"
                        class="ops-test-result"
                        :class="result.ok ? 'is-ok' : 'is-err'"
                        role="status"
                        :data-cy="`ops-alerts-test-result-${result.channel}`"
                    >
                        <Icon :name="result.ok ? 'check' : 'alert'" :size="14" />
                        <span>{{ channelLabel(result.channel) }}: {{ channelResultText(result) }}</span>
                    </p>
                </div>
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
                                <div v-if="event.deliveries.length > 0" class="ops-deliveries">
                                    <span
                                        v-for="delivery in event.deliveries"
                                        :key="delivery.channel"
                                        class="ops-delivery"
                                        :title="delivery.error || ''"
                                    >
                                        {{ channelLabel(delivery.channel) }}: {{ statusLabel(delivery.status) }}
                                    </span>
                                </div>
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
import type { OpsAlertChannel, OpsAlertEvent, OpsAlertStatus, OpsAlertTestResult, OpsConfigPublic, OpsEmailSecurity } from "../../lib/ops";
import type { SelectOption } from "../../lib/types";
import { toastSuccess } from "../../stores/toasts";
import {
    isValidOpsEmailAddress,
    isValidOpsEmailHost,
    isValidOpsTelegramBotToken,
    isValidOpsTelegramChatId,
    isOpsEmailSecurity,
    OPS_EMAIL_MAX_RECIPIENTS,
    OPS_EMAIL_MAX_TIMEOUT_SECONDS,
    OPS_EMAIL_MIN_TIMEOUT_SECONDS,
    OPS_EMAIL_SECURITY_MODES,
    parseOpsEmailRecipients,
} from "../../../../common/ops-alerts";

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
    "log-rotation-failed",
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
const telegramEnabled = ref(false);
const telegramTokenInput = ref("");
const telegramClearToken = ref(false);
const telegramChatId = ref("");
const telegramThreadId = ref("");
const emailEnabled = ref(false);
const emailHost = ref("");
const emailPort = ref("587");
const emailSecurity = ref<OpsEmailSecurity>("starttls");
const emailUsername = ref("");
const emailPasswordInput = ref("");
const emailClearPassword = ref(false);
const emailFrom = ref("");
const emailRecipients = ref("");
const emailTimeoutSeconds = ref("15");
const emailTlsVerify = ref(true);
const staleBackupHours = ref("");
const storeMinFreeMb = ref("");
const diskUsedPercent = ref("");
const nodeOffline = ref(false);
const containers = ref(false);
const cooldownMinutes = ref("");
const showErrors = ref(false);
const saving = ref(false);
const testing = ref(false);
const testingChannel = ref<OpsAlertChannel | null>(null);
const actionError = ref("");
const testResult = ref<{ ok: boolean; message: string } | null>(null);
const allTestResults = ref<OpsAlertTestResult[]>([]);
const channelTestResults = ref<Partial<Record<OpsAlertChannel, { ok: boolean; message: string }>>>({});

const busy = computed(() => props.disabled || saving.value || testing.value || testingChannel.value !== null);

function syncFromConfig(): void {
    const alerts = props.config.alerts;
    webhookEnabled.value = alerts.webhook.enabled;
    webhookUrl.value = alerts.webhook.url;
    const telegram = alerts.telegram ?? { enabled: false, chatId: "", messageThreadId: null, botTokenSet: false };
    telegramEnabled.value = telegram.enabled;
    telegramChatId.value = telegram.chatId;
    telegramThreadId.value = telegram.messageThreadId === null ? "" : String(telegram.messageThreadId);
    telegramTokenInput.value = "";
    telegramClearToken.value = false;
    const email = alerts.email ?? {
        enabled: false,
        host: "",
        port: 587,
        security: "starttls" as const,
        username: "",
        from: "",
        recipients: [],
        timeoutSeconds: 15,
        tlsVerify: true,
        passwordSet: false,
    };
    emailEnabled.value = email.enabled;
    emailHost.value = email.host;
    emailPort.value = String(email.port);
    emailSecurity.value = email.security;
    emailUsername.value = email.username;
    emailFrom.value = email.from;
    emailRecipients.value = email.recipients.join(", ");
    emailTimeoutSeconds.value = String(email.timeoutSeconds);
    emailTlsVerify.value = email.tlsVerify;
    emailPasswordInput.value = "";
    emailClearPassword.value = false;
    staleBackupHours.value = String(alerts.thresholds.staleBackupHours);
    storeMinFreeMb.value = String(alerts.thresholds.storeMinFreeMb);
    diskUsedPercent.value = String(alerts.thresholds.diskUsedPercent);
    nodeOffline.value = alerts.thresholds.nodeOffline;
    containers.value = alerts.thresholds.containers;
    cooldownMinutes.value = String(alerts.cooldownMinutes);
    secretInput.value = "";
    clearSecret.value = false;
    channelTestResults.value = {};
    allTestResults.value = [];
    testResult.value = null;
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

function parseIntegerInput(raw: string, min: number, max: number): number | null {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    if (!Number.isInteger(value) || value < min || value > max) {
        return null;
    }
    return value;
}

const telegramTokenPresent = computed(() => props.config.alerts.telegram?.botTokenSet === true && !telegramClearToken.value);
const telegramTokenValid = computed(() => {
    const raw = telegramTokenInput.value.trim();
    if (raw.length > 0 && !isValidOpsTelegramBotToken(raw)) {
        return false;
    }
    return !telegramEnabled.value || telegramTokenPresent.value || raw.length > 0;
});
const telegramChatValid = computed(() => {
    const raw = telegramChatId.value.trim();
    if (raw.length > 0 && !isValidOpsTelegramChatId(raw)) {
        return false;
    }
    return !telegramEnabled.value || raw.length > 0;
});
const telegramThreadValid = computed(() => {
    const raw = telegramThreadId.value.trim();
    return raw.length === 0 || parseIntegerInput(raw, 1, 10_000_000_000) !== null;
});
const telegramValid = computed(() => telegramTokenValid.value && telegramChatValid.value && telegramThreadValid.value);

const telegramTokenError = computed(() => {
    if (!showErrors.value) {
        return "";
    }
    const raw = telegramTokenInput.value.trim();
    if (raw.length > 0 && !isValidOpsTelegramBotToken(raw)) {
        return t("ops.alerts.telegramTokenInvalid");
    }
    if (telegramEnabled.value && !telegramTokenPresent.value && raw.length === 0) {
        return t("ops.alerts.telegramTokenRequired");
    }
    return "";
});
const telegramChatError = computed(() => {
    if (!showErrors.value) {
        return "";
    }
    const raw = telegramChatId.value.trim();
    if (raw.length > 0 && !isValidOpsTelegramChatId(raw)) {
        return t("ops.alerts.telegramChatIdInvalid");
    }
    if (telegramEnabled.value && raw.length === 0) {
        return t("ops.alerts.telegramChatIdRequired");
    }
    return "";
});
const telegramThreadError = computed(() => (showErrors.value && !telegramThreadValid.value ? t("ops.alerts.telegramThreadIdInvalid") : ""));
const telegramTokenHint = computed(() =>
    props.config.alerts.telegram?.botTokenSet ? t("ops.alerts.secretConfigured") : t("ops.alerts.secretNotConfigured"),
);
const telegramTokenPlaceholder = computed(() => {
    if (telegramClearToken.value) {
        return t("ops.alerts.secretClearing");
    }
    if (props.config.alerts.telegram?.botTokenSet) {
        return t("ops.alerts.secretPlaceholder");
    }
    return t("ops.alerts.telegramTokenPlaceholderEmpty");
});

const parsedEmailRecipients = computed(() => parseOpsEmailRecipients(emailRecipients.value));
const emailHostValid = computed(() => {
    const raw = emailHost.value.trim();
    if (raw.length > 0 && !isValidOpsEmailHost(raw)) {
        return false;
    }
    return !emailEnabled.value || raw.length > 0;
});
const emailPortValid = computed(() => parseIntegerInput(emailPort.value, 1, 65535) !== null);
const emailUsernameValid = computed(() => {
    const raw = emailUsername.value.trim();
    return raw.length <= 255 && !/[\r\n\0]/.test(raw);
});
const emailPasswordPresent = computed(() => props.config.alerts.email?.passwordSet === true && !emailClearPassword.value);
const emailPasswordValid = computed(() => {
    const raw = emailPasswordInput.value;
    if (raw.length > 1024 || /[\r\n\0]/.test(raw)) {
        return false;
    }
    return !emailEnabled.value || emailUsername.value.trim().length === 0 || emailPasswordPresent.value || raw.length > 0;
});
const emailFromValid = computed(() => {
    const raw = emailFrom.value.trim();
    if (raw.length > 0 && !isValidOpsEmailAddress(raw)) {
        return false;
    }
    return !emailEnabled.value || raw.length > 0;
});
const emailRecipientsValid = computed(() => {
    const list = parsedEmailRecipients.value;
    if (list.length > OPS_EMAIL_MAX_RECIPIENTS) {
        return false;
    }
    if (list.some((entry) => !isValidOpsEmailAddress(entry))) {
        return false;
    }
    return !emailEnabled.value || list.length > 0;
});
const emailTimeoutValid = computed(
    () => parseIntegerInput(emailTimeoutSeconds.value, OPS_EMAIL_MIN_TIMEOUT_SECONDS, OPS_EMAIL_MAX_TIMEOUT_SECONDS) !== null,
);
const emailValid = computed(
    () =>
        emailHostValid.value &&
        emailPortValid.value &&
        emailUsernameValid.value &&
        emailPasswordValid.value &&
        emailFromValid.value &&
        emailRecipientsValid.value &&
        emailTimeoutValid.value,
);

const emailHostError = computed(() => {
    if (!showErrors.value) {
        return "";
    }
    if (!emailHostValid.value) {
        return emailHost.value.trim().length === 0 ? t("ops.alerts.emailHostRequired") : t("ops.alerts.emailHostInvalid");
    }
    return "";
});
const emailPortError = computed(() => (showErrors.value && !emailPortValid.value ? t("ops.alerts.emailPortInvalid") : ""));
const emailUsernameError = computed(() => (showErrors.value && !emailUsernameValid.value ? t("ops.alerts.emailUsernameInvalid") : ""));
const emailPasswordHint = computed(() =>
    props.config.alerts.email?.passwordSet ? t("ops.alerts.secretConfigured") : t("ops.alerts.secretNotConfigured"),
);
const emailPasswordPlaceholder = computed(() => {
    if (emailClearPassword.value) {
        return t("ops.alerts.secretClearing");
    }
    if (props.config.alerts.email?.passwordSet) {
        return t("ops.alerts.secretPlaceholder");
    }
    return t("ops.alerts.emailPasswordPlaceholderEmpty");
});
const emailPasswordError = computed(() => {
    if (!showErrors.value) {
        return "";
    }
    const raw = emailPasswordInput.value;
    if (raw.length > 1024 || /[\r\n\0]/.test(raw)) {
        return t("ops.alerts.emailPasswordInvalid");
    }
    if (emailEnabled.value && emailUsername.value.trim().length > 0 && !emailPasswordPresent.value && raw.length === 0) {
        return t("ops.alerts.emailPasswordRequired");
    }
    return "";
});
const emailFromError = computed(() => {
    if (!showErrors.value) {
        return "";
    }
    if (!emailFromValid.value) {
        return emailFrom.value.trim().length === 0 ? t("ops.alerts.emailFromRequired") : t("ops.alerts.emailFromInvalid");
    }
    return "";
});
const emailRecipientsError = computed(() => {
    if (!showErrors.value || emailRecipientsValid.value) {
        return "";
    }
    const list = parsedEmailRecipients.value;
    if (list.length === 0) {
        return t("ops.alerts.emailRecipientsRequired");
    }
    if (list.length > OPS_EMAIL_MAX_RECIPIENTS) {
        return t("ops.alerts.emailRecipientsLimit", { count: OPS_EMAIL_MAX_RECIPIENTS });
    }
    return t("ops.alerts.emailRecipientsInvalid");
});
const emailTimeoutError = computed(() => (showErrors.value && !emailTimeoutValid.value ? t("ops.alerts.emailTimeoutInvalid") : ""));

const emailSecurityOptions = computed<SelectOption[]>(() =>
    OPS_EMAIL_SECURITY_MODES.map((mode) => ({
        value: mode,
        label:
            mode === "starttls"
                ? t("ops.alerts.emailSecurityStarttls")
                : mode === "tls"
                  ? t("ops.alerts.emailSecurityTls")
                  : t("ops.alerts.emailSecurityNone"),
    })),
);

function onEmailSecurityChange(raw: string): void {
    if (isOpsEmailSecurity(raw)) {
        emailSecurity.value = raw;
    }
}

function channelLabel(channel: OpsAlertChannel): string {
    if (channel === "webhook") {
        return t("ops.alerts.channel.webhook");
    }
    if (channel === "telegram") {
        return t("ops.alerts.channel.telegram");
    }
    return t("ops.alerts.channel.email");
}

function channelResultText(result: OpsAlertTestResult): string {
    if (result.ok) {
        return t("ops.alerts.testDelivered");
    }
    const detail = typeof result.error === "string" ? result.error.trim() : "";
    return detail ? t("ops.alerts.testNotDeliveredDetail", { error: detail }) : t("ops.alerts.testNotDelivered");
}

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
    const port = parseIntegerInput(emailPort.value, 1, 65535);
    const timeoutSeconds = parseIntegerInput(emailTimeoutSeconds.value, OPS_EMAIL_MIN_TIMEOUT_SECONDS, OPS_EMAIL_MAX_TIMEOUT_SECONDS);
    const threadRaw = telegramThreadId.value.trim();
    const messageThreadId = threadRaw.length === 0 ? null : parseIntegerInput(threadRaw, 1, 10_000_000_000);
    if (
        !urlValid.value ||
        !telegramValid.value ||
        !emailValid.value ||
        stale === null ||
        storeMin === null ||
        diskUsed === null ||
        cooldown === null ||
        port === null ||
        timeoutSeconds === null ||
        (threadRaw.length > 0 && messageThreadId === null)
    ) {
        actionError.value = t("ops.alerts.fixErrors");
        return;
    }
    const input = opsConfigToInput(props.config);
    const recipients = parsedEmailRecipients.value;
    input.alerts = {
        webhook: {
            enabled: webhookEnabled.value,
            url: webhookUrl.value.trim(),
        },
        telegram: {
            enabled: telegramEnabled.value,
            chatId: telegramChatId.value.trim(),
            messageThreadId,
        },
        email: {
            enabled: emailEnabled.value,
            host: emailHost.value.trim(),
            port,
            security: emailSecurity.value,
            username: emailUsername.value.trim(),
            from: emailFrom.value.trim(),
            recipients,
            timeoutSeconds,
            tlsVerify: emailTlsVerify.value,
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
    if (telegramClearToken.value) {
        input.alerts.telegram.botToken = "";
    } else if (telegramTokenInput.value.trim().length > 0) {
        input.alerts.telegram.botToken = telegramTokenInput.value.trim();
    }
    if (emailClearPassword.value) {
        input.alerts.email.password = "";
    } else if (emailPasswordInput.value.length > 0) {
        input.alerts.email.password = emailPasswordInput.value;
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
    telegramTokenInput.value = "";
    telegramClearToken.value = false;
    emailPasswordInput.value = "";
    emailClearPassword.value = false;
    showErrors.value = false;
    testResult.value = null;
    allTestResults.value = [];
    channelTestResults.value = {};
    emit("saved", res.config);
    toastSuccess(t("ops.alerts.saved"));
}

async function testAlert(): Promise<void> {
    if (busy.value) {
        return;
    }
    testing.value = true;
    testResult.value = null;
    allTestResults.value = [];
    const res = await testAlertChannel(props.endpoint);
    testing.value = false;
    if (!res.ok) {
        testResult.value = { ok: false, message: errorText(res, "ops.errors.test") };
        return;
    }
    allTestResults.value = res.results ?? [];
    if (res.delivered) {
        testResult.value = { ok: true, message: t("ops.alerts.testDelivered") };
        return;
    }
    const failed = res.results?.find((entry) => !entry.ok);
    const detail = typeof res.error === "string" && res.error.trim().length > 0 ? res.error.trim() : (failed?.error?.trim() ?? "");
    testResult.value = {
        ok: false,
        message: detail ? t("ops.alerts.testNotDeliveredDetail", { error: detail }) : t("ops.alerts.testNotDelivered"),
    };
}

async function testSingleChannel(channel: OpsAlertChannel): Promise<void> {
    if (busy.value) {
        return;
    }
    testingChannel.value = channel;
    const cleared = { ...channelTestResults.value };
    delete cleared[channel];
    channelTestResults.value = cleared;
    const res = await testAlertChannel(props.endpoint, channel);
    testingChannel.value = null;
    if (!res.ok) {
        channelTestResults.value = {
            ...channelTestResults.value,
            [channel]: { ok: false, message: errorText(res, "ops.errors.test") },
        };
        return;
    }
    if (res.delivered) {
        channelTestResults.value = {
            ...channelTestResults.value,
            [channel]: { ok: true, message: t("ops.alerts.testDelivered") },
        };
        return;
    }
    const item = res.results?.find((entry) => entry.channel === channel);
    const detail = (item?.error ?? res.error ?? "").trim();
    channelTestResults.value = {
        ...channelTestResults.value,
        [channel]: {
            ok: false,
            message: detail ? t("ops.alerts.testNotDeliveredDetail", { error: detail }) : t("ops.alerts.testNotDelivered"),
        },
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

.ops-test-results {
    display: flex;
    flex-direction: column;
    gap: 8px;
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

.ops-deliveries {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
    margin-top: 6px;
}

.ops-delivery {
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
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
