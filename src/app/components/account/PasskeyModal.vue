<template>
    <BaseModal :open="open" :title="t('passkeys.title')" size="lg" :closable="!busy" @close="requestClose">
        <div class="passkeys">
            <p class="passkeys-intro">{{ t("passkeys.description") }}</p>

            <div v-if="offline" class="passkeys-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("passkeys.errors.offline") }}</span>
            </div>

            <section v-if="revealedCodes.length > 0" class="secret-box" data-cy="recovery-codes" role="status" aria-live="polite">
                <div class="secret-head">
                    <Icon name="key" :size="16" />
                    <h3 class="section-label secret-title">{{ t("passkeys.recovery.title") }}</h3>
                </div>
                <p class="secret-warning">{{ t("passkeys.recovery.warning") }}</p>
                <ul class="recovery-codes">
                    <li v-for="code in revealedCodes" :key="code" class="recovery-code mono">{{ code }}</li>
                </ul>
                <div class="secret-actions">
                    <BaseButton variant="secondary" icon="copy" @click="copyRecoveryCodes">
                        {{ t("passkeys.recovery.copy") }}
                    </BaseButton>
                    <BaseButton variant="primary" data-cy="recovery-done" @click="dismissRecoveryCodes">
                        {{ t("passkeys.recovery.done") }}
                    </BaseButton>
                </div>
            </section>

            <template v-else>
                <section class="passkeys-section" :aria-busy="loading ? 'true' : undefined">
                    <div class="passkeys-head">
                        <h3 class="section-label">{{ t("passkeys.list.title") }}</h3>
                    </div>
                    <div v-if="loading" class="passkeys-loading" role="status">
                        <BaseSpinner size="sm" />
                        <span>{{ t("passkeys.loading") }}</span>
                    </div>
                    <div v-else-if="loadError" class="passkeys-error" role="alert">
                        <Icon name="alert" :size="14" />
                        <span class="passkeys-error-text">{{ loadError }}</span>
                        <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline" @click="load">
                            {{ t("passkeys.retry") }}
                        </BaseButton>
                    </div>
                    <BaseEmptyState
                        v-else-if="passkeys.length === 0"
                        icon="key"
                        :title="t('passkeys.empty.title')"
                        :description="t('passkeys.empty.description')"
                    />
                    <ul v-else class="passkey-list">
                        <li v-for="passkey in passkeys" :key="passkey.id" class="passkey-row" data-cy="passkey-row">
                            <div class="passkey-main">
                                <span class="passkey-label">{{ passkey.label }}</span>
                                <p class="passkey-meta">
                                    <span>{{ t("passkeys.meta.created", { date: formatDateTime(passkey.createdAt) }) }}</span>
                                    <span class="sep" aria-hidden="true">·</span>
                                    <span>
                                        {{
                                            passkey.lastUsedAt
                                                ? t("passkeys.meta.lastUsed", { date: formatDateTime(passkey.lastUsedAt) })
                                                : t("passkeys.meta.neverUsed")
                                        }}
                                    </span>
                                </p>
                            </div>
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                icon="trash"
                                :disabled="busy || offline || !supported"
                                data-cy="passkey-remove"
                                @click="removePasskey(passkey)"
                            >
                                {{ t("passkeys.remove.action") }}
                            </BaseButton>
                        </li>
                    </ul>
                </section>

                <section class="passkeys-section">
                    <h3 class="section-label">{{ t("passkeys.add.title") }}</h3>
                    <p class="passkeys-note" :class="{ 'passkeys-note-warn': !passwordLoginEnabled }">
                        {{ t(passwordLoginEnabled ? "passkeys.password.enabled" : "passkeys.password.disabled") }}
                    </p>
                    <form class="passkey-form" data-cy="passkey-form" @submit.prevent="addPasskey">
                        <BaseField id="passkey-label" :label="t('passkeys.add.label')" :hint="t('passkeys.add.labelHint')">
                            <BaseInput
                                id="passkey-label"
                                v-model="label"
                                :placeholder="t('passkeys.add.labelPlaceholder')"
                                :disabled="busy || offline"
                                autocomplete="off"
                                data-cy="passkey-label"
                            />
                        </BaseField>
                        <BaseField
                            v-if="passwordLoginEnabled"
                            id="passkey-current-password"
                            :label="t('passkeys.add.password')"
                            :hint="t('passkeys.add.passwordHint')"
                        >
                            <BaseInput
                                id="passkey-current-password"
                                v-model="currentPassword"
                                type="password"
                                autocomplete="current-password"
                                :disabled="busy || offline"
                                :invalid="Boolean(formError)"
                                data-cy="passkey-current-password"
                            />
                        </BaseField>
                        <p v-if="!supported" class="passkeys-note passkeys-note-warn">
                            {{ t("passkeys.errors.notSupported") }}
                        </p>
                        <p v-if="formError" class="passkeys-error-text" role="alert">{{ formError }}</p>
                        <div class="passkey-form-actions">
                            <BaseButton
                                variant="primary"
                                type="submit"
                                icon="plus"
                                :loading="busy"
                                :disabled="offline || !supported"
                                data-cy="passkey-add"
                            >
                                {{ t("passkeys.add.button") }}
                            </BaseButton>
                        </div>
                    </form>
                    <div class="passkeys-recovery-info">
                        <p class="passkeys-note">{{ t("passkeys.recovery.remaining", { count: recoveryRemaining }) }}</p>
                        <p class="passkeys-note">{{ t("passkeys.recovery.note") }}</p>
                    </div>
                </section>
            </template>
        </div>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { copyText } from "../terminal/clipboard";
import { formatDateTime } from "../../lib/format";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import {
    finishPasskeyRegistration,
    finishPasskeyStepUp,
    getPasskeyStatus,
    removePasskey as removePasskeyRequest,
    startPasskeyRegistration,
    startPasskeyStepUp,
} from "../../lib/passkeys";
import { connection } from "../../lib/socket";
import type { BaseRes, PasskeyInfo, PasskeyStatusRes } from "../../lib/types";
import { confirm } from "../../stores/confirm";
import { updateSessionToken } from "../../stores/session";
import { toastError, toastSuccess } from "../../stores/toasts";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18n();

const status = ref<PasskeyStatusRes | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
const busy = ref(false);
const label = ref("");
const currentPassword = ref("");
const formError = ref("");
const revealedCodes = ref<string[]>([]);
const offline = computed(() => !connection.connected);
const supported = browserSupportsWebAuthn();
const passkeys = computed<PasskeyInfo[]>(() => status.value?.passkeys ?? []);
const passwordLoginEnabled = computed(() => status.value?.passwordLoginEnabled === true);
const recoveryBypass = computed(() => status.value?.recoveryBypass === true);
const recoveryRemaining = computed(() => status.value?.recoveryCodesRemaining ?? 0);

function message(res: BaseRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || t("passkeys.errors.generic");
}

function resetForm(): void {
    label.value = "";
    currentPassword.value = "";
    formError.value = "";
    revealedCodes.value = [];
}

function requestClose(): void {
    if (busy.value) {
        return;
    }
    emit("close");
}

async function load(): Promise<void> {
    if (!connection.connected) {
        return;
    }
    loading.value = true;
    loadError.value = null;
    const res = await getPasskeyStatus();
    loading.value = false;
    if (res.ok) {
        status.value = res;
    } else {
        loadError.value = message(res) || t("passkeys.errors.loadFailed");
    }
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            resetForm();
            if (connection.connected) {
                void load();
            }
        } else {
            resetForm();
        }
    },
    { immediate: true },
);

watch(
    () => connection.connected,
    (connected) => {
        if (connected && props.open && !status.value && !loading.value) {
            void load();
        }
    },
);

async function performStepUp(): Promise<string | null> {
    const start = await startPasskeyStepUp();
    if (!start.ok || !start.flowId || !start.options) {
        formError.value = message(start);
        return null;
    }
    let assertion;
    try {
        assertion = await startAuthentication({ optionsJSON: start.options });
    } catch {
        formError.value = translate("passkeys.errors.stepUpCancelled");
        return null;
    }
    const finish = await finishPasskeyStepUp(start.flowId, assertion);
    if (!finish.ok || !finish.stepUpToken) {
        formError.value = message(finish) || translate("passkeys.errors.stepUpFailed");
        return null;
    }
    return finish.stepUpToken;
}

async function addPasskey(): Promise<void> {
    if (busy.value || offline.value || !supported) {
        return;
    }
    formError.value = "";
    if (passwordLoginEnabled.value && !currentPassword.value) {
        formError.value = translate("passkeys.add.passwordRequired");
        return;
    }
    busy.value = true;
    try {
        let stepUpToken: string | undefined;
        if (!passwordLoginEnabled.value && !recoveryBypass.value && passkeys.value.length > 0) {
            const token = await performStepUp();
            if (!token) {
                return;
            }
            stepUpToken = token;
        }
        const start = await startPasskeyRegistration({
            currentPassword: passwordLoginEnabled.value ? currentPassword.value : undefined,
            stepUpToken,
            label: label.value.trim() || undefined,
        });
        if (!start.ok || !start.flowId || !start.options) {
            formError.value = message(start);
            return;
        }
        let response;
        try {
            response = await startRegistration({ optionsJSON: start.options });
        } catch {
            formError.value = translate("passkeys.add.cancelled");
            return;
        }
        const finish = await finishPasskeyRegistration(start.flowId, response);
        if (!finish.ok) {
            formError.value = message(finish) || translate("passkeys.add.failed");
            return;
        }
        if (finish.token) {
            updateSessionToken(finish.token);
        }
        currentPassword.value = "";
        label.value = "";
        if (finish.recoveryCodes && finish.recoveryCodes.length > 0) {
            revealedCodes.value = finish.recoveryCodes;
        }
        await load();
        toastSuccess(translate("passkeys.add.success"));
    } finally {
        busy.value = false;
    }
}

async function removePasskey(passkey: PasskeyInfo): Promise<void> {
    if (busy.value || offline.value || !supported) {
        return;
    }
    const last = passkeys.value.length <= 1;
    const confirmed = await confirm({
        title: translate("passkeys.remove.confirmTitle"),
        message: translate(last ? "passkeys.remove.lastMessage" : "passkeys.remove.confirmMessage", { label: passkey.label }),
        confirmLabel: translate("passkeys.remove.confirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    formError.value = "";
    if (passwordLoginEnabled.value && !currentPassword.value) {
        formError.value = translate("passkeys.add.passwordRequired");
        return;
    }
    busy.value = true;
    try {
        let stepUpToken: string | undefined;
        if (!passwordLoginEnabled.value && !recoveryBypass.value && passkeys.value.length > 0) {
            const token = await performStepUp();
            if (!token) {
                return;
            }
            stepUpToken = token;
        }
        const res = await removePasskeyRequest({
            id: passkey.id,
            currentPassword: passwordLoginEnabled.value ? currentPassword.value : undefined,
            stepUpToken,
        });
        if (!res.ok) {
            formError.value = message(res);
            return;
        }
        if (res.token) {
            updateSessionToken(res.token);
        }
        currentPassword.value = "";
        await load();
        toastSuccess(translate("passkeys.remove.success"));
    } finally {
        busy.value = false;
    }
}

async function copyRecoveryCodes(): Promise<void> {
    if (await copyText(revealedCodes.value.join("\n"))) {
        toastSuccess(translate("passkeys.recovery.copied"));
    } else {
        toastError(translate("passkeys.recovery.copyFailed"));
    }
}

function dismissRecoveryCodes(): void {
    revealedCodes.value = [];
}
</script>

<style scoped>
.passkeys {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.passkeys-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.passkeys-offline {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12px;
    line-height: 1.4;
}

.passkeys-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.passkeys-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.passkeys-loading,
.passkeys-error {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 48px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.passkeys-error {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.passkeys-error-text {
    flex: 1;
    margin: 0;
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.passkeys-note {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.passkeys-note-warn {
    color: var(--warn);
}

.passkey-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
}

.passkey-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 2px;
    border-top: 1px solid var(--line-soft);
}

.passkey-row:first-child {
    border-top: 0;
}

.passkey-main {
    min-width: 0;
}

.passkey-label {
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.passkey-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 3px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.sep {
    opacity: 0.7;
}

.passkey-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 11px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.passkey-form-actions {
    display: flex;
    justify-content: flex-end;
}

.passkeys-recovery-info {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.secret-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 11px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
}

.secret-head {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--warn);
}

.secret-title {
    color: inherit;
}

.secret-warning {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    line-height: 1.5;
}

.recovery-codes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.recovery-code {
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--surface);
    font-size: 12px;
    letter-spacing: 0.04em;
    text-align: center;
}

.secret-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
}

@media (max-width: 600px) {
    .recovery-codes {
        grid-template-columns: 1fr;
    }
}
</style>
