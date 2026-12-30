<template>
    <BaseModal :open="stepUp.open" :title="t('stepUp.title')" size="sm" :closable="!busy" @close="cancel">
        <div class="step-up">
            <p class="step-up-intro">{{ t("stepUp.description") }}</p>

            <div v-if="offline" class="step-up-alert" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("stepUp.offline") }}</span>
            </div>

            <p v-if="noMethods" class="step-up-alert" role="alert">
                <Icon name="alert" :size="14" />
                <span>{{ t("stepUp.noMethods") }}</span>
            </p>

            <section v-if="showPasskey" class="step-up-section">
                <p class="step-up-hint">{{ t("stepUp.passkeyHint") }}</p>
                <p v-if="!supported" class="step-up-hint step-up-hint-warn">{{ t("stepUp.unsupported") }}</p>
                <BaseButton
                    variant="primary"
                    icon="key"
                    :loading="busy && busyMethod === 'passkey'"
                    :disabled="busy || offline || !supported"
                    data-cy="step-up-passkey"
                    @click="confirmPasskey"
                >
                    {{ t("stepUp.passkey") }}
                </BaseButton>
            </section>

            <section v-if="showPassword" class="step-up-section">
                <p class="step-up-hint">{{ t("stepUp.passwordHint") }}</p>
                <form class="step-up-form" data-cy="step-up-password-form" @submit.prevent="confirmPassword">
                    <BaseField id="step-up-password" :label="t('stepUp.passwordLabel')">
                        <BaseInput
                            id="step-up-password"
                            ref="passwordInput"
                            v-model="password"
                            type="password"
                            autocomplete="current-password"
                            :placeholder="t('stepUp.passwordPlaceholder')"
                            :disabled="busy || offline"
                            :invalid="Boolean(error)"
                            data-cy="step-up-password"
                        />
                    </BaseField>
                    <BaseButton
                        variant="primary"
                        type="submit"
                        :loading="busy && busyMethod === 'password'"
                        :disabled="busy || offline"
                        data-cy="step-up-password-submit"
                    >
                        {{ t("stepUp.submitPassword") }}
                    </BaseButton>
                </form>
            </section>

            <p v-if="error" class="step-up-error" role="alert">{{ error }}</p>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="busy" data-cy="step-up-cancel" @click="cancel">
                {{ t("stepUp.cancel") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import Icon from "../ui/Icon.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { connection } from "../../lib/socket";
import { performPasskeyStepUp, performPasswordStepUp } from "../../lib/step-up";
import type { BaseRes } from "../../lib/types";
import { completeStepUpPrompt, stepUp } from "../../stores/stepUp";

const { t } = useI18n();
const busy = ref(false);
const busyMethod = ref<"passkey" | "password" | null>(null);
const error = ref("");
const password = ref("");
const passwordInput = ref<InstanceType<typeof BaseInput> | null>(null);
const supported = browserSupportsWebAuthn();
const offline = computed(() => !connection.connected);
const showPasskey = computed(() => stepUp.methods.includes("passkey"));
const showPassword = computed(() => stepUp.methods.includes("password"));
const noMethods = computed(() => !showPasskey.value && !showPassword.value);

watch(
    () => stepUp.open,
    (open) => {
        if (!open) {
            return;
        }
        busy.value = false;
        busyMethod.value = null;
        error.value = "";
        password.value = "";
    },
);

function errorMessage(res: BaseRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || t("stepUp.failed");
}

async function confirmPasskey(): Promise<void> {
    if (busy.value || offline.value || !supported) {
        return;
    }
    busy.value = true;
    busyMethod.value = "passkey";
    error.value = "";
    try {
        const res = await performPasskeyStepUp();
        if (res.ok && res.stepUpToken) {
            completeStepUpPrompt({ stepUpToken: res.stepUpToken, expiresAt: res.expiresAt, method: "passkey" });
            return;
        }
        error.value = errorMessage(res);
    } finally {
        busy.value = false;
        busyMethod.value = null;
    }
}

async function confirmPassword(): Promise<void> {
    if (busy.value || offline.value) {
        return;
    }
    if (!password.value) {
        error.value = t("stepUp.passwordRequired");
        return;
    }
    busy.value = true;
    busyMethod.value = "password";
    error.value = "";
    try {
        const res = await performPasswordStepUp(password.value);
        if (res.ok && res.stepUpToken) {
            password.value = "";
            completeStepUpPrompt({ stepUpToken: res.stepUpToken, expiresAt: res.expiresAt, method: "password" });
            return;
        }
        error.value = errorMessage(res);
    } finally {
        busy.value = false;
        busyMethod.value = null;
    }
}

function cancel(): void {
    if (busy.value) {
        return;
    }
    completeStepUpPrompt(null);
}

function focusPassword(): void {
    passwordInput.value?.$el?.focus?.();
}

watch(
    () => stepUp.open,
    (open) => {
        if (open && showPassword.value) {
            void Promise.resolve().then(focusPassword);
        }
    },
);
</script>

<style scoped>
.step-up {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.step-up-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12.5px;
    line-height: 1.5;
}

.step-up-alert {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.step-up-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.step-up-section + .step-up-section {
    margin-top: 2px;
}

.step-up-hint {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.step-up-hint-warn {
    color: var(--warn);
}

.step-up-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.step-up-error {
    margin: 0;
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}
</style>
