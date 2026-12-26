<template>
    <div class="auth-page">
        <header class="auth-topbar">
            <ThemeSwitch />
        </header>
        <main class="auth-main">
            <div class="auth-card card">
                <div class="auth-brand">
                    <BrandMark :size="32" />
                    <span class="auth-brand-name">Dockge</span>
                </div>
                <div class="auth-heading">
                    <h1 class="auth-title">{{ $t("auth.setup.title") }}</h1>
                    <p class="auth-subtitle">{{ $t("auth.setup.subtitle") }}</p>
                </div>
                <div v-if="!connection.connected" class="conn-notice" role="status">
                    <Icon name="alert" :size="16" />
                    <span v-if="connection.error">{{ $t("Cannot connect to the socket server.") }} {{ $t("reconnecting...") }}</span>
                    <span v-else>{{ $t("connecting...") }}</span>
                </div>
                <form class="auth-form" data-cy="setup-form" @submit.prevent="submit">
                    <BaseField id="setup-language" :label="$t('Language')">
                        <BaseSelect id="setup-language" v-model="language" :options="languageOptions" />
                    </BaseField>
                    <BaseField id="setup-username" :label="$t('Username')">
                        <BaseInput
                            id="setup-username"
                            v-model="username"
                            autocomplete="username"
                            :placeholder="$t('Username')"
                            :invalid="hasError"
                            data-cy="username-input"
                            required
                        />
                    </BaseField>
                    <BaseField id="setup-password" :label="$t('Password')" :hint="$t('auth.setup.passwordHint')">
                        <BaseInput
                            id="setup-password"
                            v-model="password"
                            type="password"
                            autocomplete="new-password"
                            :placeholder="$t('Password')"
                            :invalid="hasError"
                            data-cy="password-input"
                            required
                        />
                    </BaseField>
                    <BaseField id="setup-repeat" :label="$t('Repeat Password')">
                        <BaseInput
                            id="setup-repeat"
                            v-model="repeatPassword"
                            type="password"
                            autocomplete="new-password"
                            :placeholder="$t('Repeat Password')"
                            :invalid="hasError"
                            data-cy="password-repeat-input"
                            required
                        />
                    </BaseField>
                    <p v-if="errorText" class="auth-error" role="alert">{{ errorText }}</p>
                    <BaseButton
                        class="auth-submit"
                        variant="primary"
                        type="submit"
                        block
                        :loading="session.processing"
                        data-cy="submit-setup-form"
                    >
                        {{ $t("Create") }}
                    </BaseButton>
                </form>
            </div>
        </main>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BaseSelect from "../components/ui/BaseSelect.vue";
import BrandMark from "../components/ui/BrandMark.vue";
import Icon from "../components/ui/Icon.vue";
import ThemeSwitch from "../components/ui/ThemeSwitch.vue";
import { currentLocale, languageOptions, setLocale, translate, translateMessage } from "../lib/i18n";
import { connection } from "../lib/socket";
import { clearError, session, setup } from "../stores/session";

const username = ref("");
const password = ref("");
const repeatPassword = ref("");
const language = ref(currentLocale());
const localError = ref("");

const hasError = computed(() => localError.value !== "" || session.error !== null);
const errorText = computed(() => {
    if (localError.value) {
        return localError.value;
    }
    if (!session.error) {
        return "";
    }
    return session.errorI18n ? translate(session.error) : session.error;
});

watch([ username, password, repeatPassword ], () => {
    if (localError.value) {
        localError.value = "";
    }
    if (session.error) {
        clearError();
    }
});

watch(language, async (lang) => {
    await setLocale(lang);
});

async function submit(): Promise<void> {
    if (session.processing) {
        return;
    }
    localError.value = "";
    const user = username.value.trim();
    if (!user || !password.value || !repeatPassword.value) {
        return;
    }
    if (password.value !== repeatPassword.value) {
        localError.value = translate("PasswordsDoNotMatch");
        return;
    }
    clearError();
    const res = await setup(user, password.value, session.remember);
    if (!res.ok && res.msg && !session.error) {
        localError.value = translateMessage(res.msg, res.msgi18n === true);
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
    max-width: 400px;
    padding: 24px;
}

.auth-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 18px;
}

.auth-brand-name {
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.012em;
    line-height: 1;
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

.remember-row {
    display: inline-flex;
    align-items: center;
    gap: 7px;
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
    padding: 7px 9px;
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
    gap: 7px;
    margin-bottom: 12px;
    padding: 7px 9px;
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
