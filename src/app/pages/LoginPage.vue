<template>
    <div class="auth-page">
        <header class="auth-topbar">
            <ThemeSwitch />
        </header>
        <main class="auth-main">
            <div class="auth-card card">
                <div class="auth-brand">
                    <BrandLockup :size="32" />
                </div>
                <div class="auth-heading">
                    <h1 class="auth-title">{{ $t("auth.login.title") }}</h1>
                    <p class="auth-subtitle">{{ $t("auth.login.subtitle") }}</p>
                </div>
                <div v-if="!connection.connected" class="conn-notice" role="status">
                    <Icon name="alert" :size="16" />
                    <span v-if="connection.error">{{ $t("Cannot connect to the socket server.") }} {{ $t("reconnecting...") }}</span>
                    <span v-else>{{ $t("connecting...") }}</span>
                </div>
                <form v-if="!recoveryMode" class="auth-form" @submit.prevent="submit">
                    <BaseField id="login-username" :label="$t('Username')">
                        <BaseInput
                            id="login-username"
                            v-model="username"
                            autocomplete="username"
                            :placeholder="$t('Username')"
                            :invalid="hasError"
                            required
                        />
                    </BaseField>
                    <BaseField id="login-password" :label="$t('Password')">
                        <BaseInput
                            id="login-password"
                            v-model="password"
                            type="password"
                            autocomplete="current-password"
                            :placeholder="$t('Password')"
                            :invalid="hasError"
                            required
                        />
                    </BaseField>
                    <label class="remember-row" for="login-remember">
                        <input
                            id="login-remember"
                            class="checkbox"
                            type="checkbox"
                            :checked="session.remember"
                            @change="onRememberChange"
                        />
                        <span>{{ $t("Remember me") }}</span>
                    </label>
                    <p v-if="errorText" class="auth-error" role="alert">{{ errorText }}</p>
                    <BaseButton class="auth-submit" variant="primary" type="submit" block :loading="session.processing">
                        {{ $t("Login") }}
                    </BaseButton>
                </form>
                <div v-if="!recoveryMode" class="auth-alternatives">
                    <div class="auth-divider" aria-hidden="true">
                        <span>{{ $t("auth.passkey.divider") }}</span>
                    </div>
                    <BaseButton
                        variant="secondary"
                        block
                        icon="key"
                        :loading="passkeyBusy"
                        :disabled="!connection.connected || !passkeySupported || session.processing"
                        data-cy="passkey-login"
                        @click="submitPasskey"
                    >
                        {{ $t("auth.passkey.button") }}
                    </BaseButton>
                    <p class="passkey-hint" :class="{ 'passkey-hint-warn': !passkeySupported }">
                        {{ passkeySupported ? $t("auth.passkey.hint") : $t("auth.passkey.unsupported") }}
                    </p>
                    <button type="button" class="link-btn" data-cy="recovery-toggle" @click="toggleRecovery">
                        {{ $t("auth.recovery.link") }}
                    </button>
                </div>
                <form v-else class="auth-form" data-cy="recovery-form" @submit.prevent="submitRecovery">
                    <BaseField id="recovery-username" :label="$t('Username')">
                        <BaseInput
                            id="recovery-username"
                            v-model="username"
                            autocomplete="username"
                            :placeholder="$t('Username')"
                            :invalid="hasError"
                            required
                        />
                    </BaseField>
                    <BaseField id="recovery-code" :label="$t('auth.recovery.code')" :hint="$t('auth.recovery.hint')">
                        <BaseInput
                            id="recovery-code"
                            v-model="recoveryCode"
                            autocomplete="one-time-code"
                            :placeholder="$t('auth.recovery.placeholder')"
                            :invalid="hasError"
                            required
                        />
                    </BaseField>
                    <p v-if="errorText" class="auth-error" role="alert">{{ errorText }}</p>
                    <BaseButton class="auth-submit" variant="primary" type="submit" block :loading="recoveryBusy" data-cy="recovery-submit">
                        {{ $t("auth.recovery.button") }}
                    </BaseButton>
                    <button type="button" class="link-btn" data-cy="recovery-back" @click="toggleRecovery">
                        {{ $t("auth.recovery.back") }}
                    </button>
                </form>
            </div>
        </main>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BrandLockup from "../components/ui/BrandLockup.vue";
import Icon from "../components/ui/Icon.vue";
import ThemeSwitch from "../components/ui/ThemeSwitch.vue";
import { translate, translateMessage } from "../lib/i18n";
import { finishPasskeyAuthentication, loginWithRecoveryCode, startPasskeyAuthentication } from "../lib/passkeys";
import { connection } from "../lib/socket";
import type { BaseRes } from "../lib/types";
import { clearError, completeLogin, login, session, setRemember } from "../stores/session";

const username = ref("");
const password = ref("");
const recoveryCode = ref("");
const recoveryMode = ref(false);
const passkeyBusy = ref(false);
const recoveryBusy = ref(false);
const passkeySupported = browserSupportsWebAuthn();

const hasError = computed(() => session.error !== null);
const errorText = computed(() => {
    if (!session.error) {
        return "";
    }
    return session.errorI18n ? translate(session.error) : session.error;
});

watch([username, password, recoveryCode], () => {
    if (session.error) {
        clearError();
    }
});

function onRememberChange(event: Event): void {
    const target = event.target as HTMLInputElement;
    setRemember(target.checked);
}

async function submit(): Promise<void> {
    if (session.processing) {
        return;
    }
    const user = username.value.trim();
    if (!user || !password.value) {
        return;
    }
    await login(user, password.value, session.remember);
}

function setLoginError(message: string): void {
    session.error = message;
    session.errorI18n = false;
}

function errorFromResponse(res: BaseRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate("auth.login.failed");
}

function toggleRecovery(): void {
    recoveryMode.value = !recoveryMode.value;
    clearError();
}

async function submitPasskey(): Promise<void> {
    if (passkeyBusy.value || session.processing) {
        return;
    }
    clearError();
    passkeyBusy.value = true;
    try {
        const start = await startPasskeyAuthentication(username.value.trim() || undefined);
        if (!start.ok || !start.flowId || !start.options) {
            setLoginError(errorFromResponse(start));
            return;
        }
        let assertion;
        try {
            assertion = await startAuthentication({ optionsJSON: start.options });
        } catch {
            setLoginError(translate("auth.passkey.cancelled"));
            return;
        }
        const finish = await finishPasskeyAuthentication(start.flowId, assertion);
        if (finish.ok && finish.token) {
            completeLogin(finish.token, finish.user);
        } else {
            setLoginError(errorFromResponse(finish));
        }
    } finally {
        passkeyBusy.value = false;
    }
}

async function submitRecovery(): Promise<void> {
    if (recoveryBusy.value) {
        return;
    }
    const user = username.value.trim();
    const code = recoveryCode.value.trim();
    if (!user || !code) {
        return;
    }
    clearError();
    recoveryBusy.value = true;
    try {
        const res = await loginWithRecoveryCode(user, code);
        if (res.ok && res.token) {
            completeLogin(res.token, res.user);
        } else {
            setLoginError(errorFromResponse(res));
        }
    } finally {
        recoveryBusy.value = false;
    }
}
</script>

<style scoped>
.auth-page {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
    min-height: 100dvh;
    padding: 12px 16px 24px;
}

.auth-topbar {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    height: 40px;
    flex: none;
}

.auth-main {
    display: grid;
    place-items: center;
    flex: 1;
    padding: 8px 0 32px;
}

.auth-card {
    width: 100%;
    max-width: 380px;
    padding: 24px;
}

.auth-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 16px;
}

.auth-heading {
    margin-bottom: 16px;
}

.auth-title {
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.012em;
}

.auth-subtitle {
    margin-top: 4px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.auth-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.auth-submit {
    height: 32px;
    margin-top: 2px;
}

.auth-alternatives {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 16px;
}

.auth-divider {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--subtle);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
}

.auth-divider::before,
.auth-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--line);
}

.passkey-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.passkey-hint-warn {
    color: var(--warn);
}

.link-btn {
    align-self: center;
    padding: 2px 4px;
    border: 0;
    background: transparent;
    color: var(--accent);
    font-size: 12px;
    cursor: pointer;
}

.link-btn:hover {
    color: var(--accent-hover);
    text-decoration: underline;
}

.remember-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    align-self: flex-start;
    color: var(--muted);
    font-size: 12px;
    cursor: pointer;
    user-select: none;
}

.checkbox {
    width: 14px;
    height: 14px;
    accent-color: var(--accent);
}

.auth-error {
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: 4px;
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.conn-notice {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: 4px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.4;
}

@media (max-width: 767px) {
    .auth-main {
        align-items: start;
        padding-top: 8px;
        padding-bottom: 20px;
    }

    .auth-card {
        padding: 20px 16px;
    }

    .auth-submit {
        height: 40px;
    }
}
</style>
