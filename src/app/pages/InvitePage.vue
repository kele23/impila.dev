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
                    <h1 class="auth-title">{{ $t("auth.invite.title") }}</h1>
                    <p class="auth-subtitle">{{ $t("auth.invite.subtitle") }}</p>
                </div>
                <div v-if="!connection.connected" class="conn-notice" role="status">
                    <Icon name="alert" :size="16" />
                    <span>{{ $t("Cannot connect to the socket server.") }} {{ $t("reconnecting...") }}</span>
                </div>
                <div v-if="phase === 'loading' && connection.connected" class="invite-loading" role="status">
                    <BaseSpinner size="sm" />
                    <span>{{ $t("auth.invite.loading") }}</span>
                </div>
                <div v-else-if="phase === 'invalid'" class="invite-invalid">
                    <p class="auth-error" role="alert">{{ errorText }}</p>
                    <BaseButton variant="secondary" block data-cy="invite-back" @click="goToLogin">
                        {{ $t("auth.invite.backToLogin") }}
                    </BaseButton>
                </div>
                <form v-else-if="phase === 'ready'" class="auth-form" data-cy="invite-form" @submit.prevent="submit">
                    <p class="invite-account">
                        <span class="invite-label">{{ $t("auth.invite.account") }}</span>
                        <strong class="invite-username">{{ info?.username }}</strong>
                    </p>
                    <BaseField id="invite-password" :label="$t('Password')" :hint="$t('auth.setup.passwordHint')">
                        <BaseInput
                            id="invite-password"
                            v-model="password"
                            type="password"
                            autocomplete="new-password"
                            :placeholder="$t('Password')"
                            :invalid="Boolean(formError)"
                            data-cy="invite-password"
                            required
                        />
                    </BaseField>
                    <BaseField id="invite-repeat" :label="$t('Repeat Password')">
                        <BaseInput
                            id="invite-repeat"
                            v-model="repeatPassword"
                            type="password"
                            autocomplete="new-password"
                            :placeholder="$t('Repeat Password')"
                            :invalid="Boolean(formError)"
                            data-cy="invite-repeat"
                            required
                        />
                    </BaseField>
                    <p v-if="formError" class="auth-error" role="alert">{{ formError }}</p>
                    <BaseButton class="auth-submit" variant="primary" type="submit" block :loading="submitting" data-cy="invite-submit">
                        {{ $t("auth.invite.submit") }}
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
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import BrandLockup from "../components/ui/BrandLockup.vue";
import Icon from "../components/ui/Icon.vue";
import ThemeSwitch from "../components/ui/ThemeSwitch.vue";
import { translate, translateMessage } from "../lib/i18n";
import { connection } from "../lib/socket";
import { getInviteInfo, redeemInvite } from "../lib/users";
import { clearInviteToken, login, session } from "../stores/session";

type Phase = "loading" | "ready" | "invalid";

const phase = ref<Phase>("loading");
const info = ref<{ username: string; expiresAt: string } | null>(null);
const loadError = ref<string | null>(null);
const password = ref("");
const repeatPassword = ref("");
const formError = ref("");
const submitting = ref(false);

const errorText = computed(() => loadError.value ?? translate("auth.invite.invalid"));

async function load(): Promise<void> {
    const token = session.inviteToken;
    if (!token || !connection.connected) {
        return;
    }
    phase.value = "loading";
    loadError.value = null;
    const res = await getInviteInfo(token);
    if (res.ok && res.username && res.expiresAt) {
        info.value = { username: res.username, expiresAt: res.expiresAt };
        phase.value = "ready";
    } else {
        loadError.value = translateMessage(res.msg, res.msgi18n === true) || translate("auth.invite.invalid");
        phase.value = "invalid";
    }
}

watch(
    () => connection.connected,
    (connected) => {
        if (connected && phase.value === "loading" && !loadError.value) {
            void load();
        }
    },
    { immediate: true },
);

watch([password, repeatPassword], () => {
    if (formError.value) {
        formError.value = "";
    }
});

function goToLogin(): void {
    clearInviteToken();
    session.allowLoginDialog = true;
}

async function submit(): Promise<void> {
    if (submitting.value || !info.value || !session.inviteToken) {
        return;
    }
    formError.value = "";
    if (!password.value) {
        return;
    }
    if (password.value !== repeatPassword.value) {
        formError.value = translate("PasswordsDoNotMatch");
        return;
    }
    submitting.value = true;
    try {
        const token = session.inviteToken;
        const res = await redeemInvite(token, password.value);
        if (!res.ok) {
            formError.value = translateMessage(res.msg, res.msgi18n === true) || translate("auth.invite.redeemFailed");
            return;
        }
        const username = res.username ?? info.value.username;
        clearInviteToken();
        session.allowLoginDialog = true;
        await login(username, password.value, session.remember);
    } finally {
        submitting.value = false;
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

.invite-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 12px;
}

.invite-invalid {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.invite-account {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--field);
}

.invite-label {
    color: var(--muted);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
}

.invite-username {
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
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
