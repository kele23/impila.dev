<template>
    <div class="oauth-page">
        <header class="oauth-head">
            <h1>{{ t("oauth.title") }}</h1>
            <p class="oauth-sub">{{ t("oauth.subtitle") }}</p>
        </header>

        <BaseCard padding="lg" class="oauth-card" data-cy="oauth-card">
            <div v-if="phase === 'loading'" class="oauth-state" role="status" data-cy="oauth-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("oauth.loading") }}</span>
            </div>

            <div v-else-if="phase === 'invalid'" class="oauth-invalid" data-cy="oauth-invalid">
                <div class="oauth-invalid-head">
                    <Icon name="alert" :size="18" />
                    <h2>{{ t("oauth.invalidTitle") }}</h2>
                </div>
                <p class="oauth-error" role="alert">{{ invalidText }}</p>
                <p class="oauth-hint">{{ t("oauth.invalidHint") }}</p>
            </div>

            <template v-else-if="info">
                <dl class="oauth-facts">
                    <div class="oauth-fact">
                        <dt>{{ t("oauth.client") }}</dt>
                        <dd>
                            <strong>{{ info.clientName }}</strong>
                            <span v-if="info.clientId !== info.clientName" class="oauth-mono oauth-wrap">{{ info.clientId }}</span>
                        </dd>
                    </div>
                    <div class="oauth-fact">
                        <dt>{{ t("oauth.resource") }}</dt>
                        <dd class="oauth-mono oauth-wrap">{{ info.resource }}</dd>
                    </div>
                    <div class="oauth-fact">
                        <dt>{{ t("oauth.redirectUri") }}</dt>
                        <dd class="oauth-mono oauth-wrap">{{ info.redirectUri }}</dd>
                    </div>
                </dl>

                <section class="oauth-scopes">
                    <h2 class="section-label">{{ t("oauth.scopesTitle") }}</h2>
                    <ul class="oauth-scope-list">
                        <li
                            v-for="scope in scopeRows"
                            :key="scope.name"
                            class="oauth-scope"
                            :class="{ 'oauth-scope-danger': scope.dangerous }"
                        >
                            <div class="oauth-scope-head">
                                <span class="oauth-scope-label">{{ scope.label }}</span>
                                <code class="oauth-scope-name">{{ scope.name }}</code>
                            </div>
                            <p class="oauth-scope-desc">{{ scope.description }}</p>
                        </li>
                    </ul>
                    <div v-if="warning" class="oauth-warning" role="alert" data-cy="oauth-warning">
                        <Icon name="alert" :size="16" />
                        <p>{{ warning }}</p>
                    </div>
                </section>

                <p v-if="actionError" class="oauth-error" role="alert" data-cy="oauth-action-error">{{ actionError }}</p>

                <div class="oauth-actions">
                    <BaseButton
                        variant="secondary"
                        :disabled="busy !== null"
                        :loading="busy === 'deny'"
                        data-cy="oauth-deny"
                        @click="decide(false)"
                    >
                        {{ t("oauth.deny") }}
                    </BaseButton>
                    <BaseButton
                        variant="primary"
                        :disabled="busy !== null"
                        :loading="busy === 'approve'"
                        data-cy="oauth-approve"
                        @click="decide(true)"
                    >
                        {{ t("oauth.approve") }}
                    </BaseButton>
                </div>
                <p v-if="busy" class="oauth-processing" role="status" data-cy="oauth-processing">
                    {{ t("oauth.processing") }}
                </p>
            </template>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseCard from "../components/ui/BaseCard.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import { translate, translateMessage, useI18n } from "../lib/i18n";
import { decideOAuthConsent, getOAuthConsentRequest, readOAuthConsentParams } from "../lib/oauth";
import type { OAuthConsentInfo, OAuthConsentRequest } from "../lib/oauth";
import { connection } from "../lib/socket";
import { session } from "../stores/session";

type Phase = "loading" | "ready" | "invalid";

const { t } = useI18n();

const phase = ref<Phase>("loading");
const params = ref<OAuthConsentRequest | null>(null);
const info = ref<OAuthConsentInfo | null>(null);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const busy = ref<"approve" | "deny" | null>(null);

let loading = false;

const invalidText = computed(() => loadError.value || t("oauth.errors.missingParams"));

interface ScopeRow {
    name: string;
    label: string;
    description: string;
    dangerous: boolean;
}

const KNOWN_SCOPES = ["read", "write", "admin"];

const scopeRows = computed<ScopeRow[]>(() =>
    (info.value?.scopes ?? []).map((name) => {
        const known = KNOWN_SCOPES.includes(name);
        return {
            name,
            label: known ? t(`oauth.scopes.${name}.label`) : name,
            description: known ? t(`oauth.scopes.${name}.description`) : t("oauth.scopes.unknown.description"),
            dangerous: name === "write" || name === "admin",
        };
    }),
);

const warning = computed(() => {
    const scopes = info.value?.scopes ?? [];
    if (scopes.includes("admin")) {
        return t("oauth.warningAdmin");
    }
    if (scopes.includes("write")) {
        return t("oauth.warningWrite");
    }
    return "";
});

async function load(): Promise<void> {
    if (loading || !params.value || !connection.connected || !session.loggedIn) {
        return;
    }
    loading = true;
    phase.value = "loading";
    loadError.value = null;
    try {
        const res = await getOAuthConsentRequest(params.value);
        if (res.ok && res.consent) {
            info.value = res.consent;
            phase.value = "ready";
        } else {
            loadError.value = translateMessage(res.msg, res.msgi18n === true) || translate("oauth.invalidDescription");
            phase.value = "invalid";
        }
    } finally {
        loading = false;
    }
}

onMounted(() => {
    params.value = readOAuthConsentParams(window.location.search);
    if (!params.value) {
        loadError.value = t("oauth.errors.missingParams");
        phase.value = "invalid";
        return;
    }
    void load();
});

watch(
    () => connection.connected,
    (connected) => {
        if (connected && phase.value === "loading" && params.value) {
            void load();
        }
    },
);

async function decide(approve: boolean): Promise<void> {
    if (busy.value !== null || !params.value) {
        return;
    }
    busy.value = approve ? "approve" : "deny";
    actionError.value = null;
    const res = await decideOAuthConsent(params.value, approve);
    if (!res.ok || !res.redirectUrl) {
        actionError.value = translateMessage(res.msg, res.msgi18n === true) || t("oauth.errors.generic");
        busy.value = null;
        return;
    }
    window.location.href = res.redirectUrl;
}
</script>

<style scoped>
.oauth-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 720px;
    margin: 0 auto;
    padding: 20px 24px 26px;
}

.oauth-head h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.012em;
}

.oauth-sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.oauth-card {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.oauth-state {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 12px;
}

.oauth-invalid {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.oauth-invalid-head {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--err);
}

.oauth-invalid-head h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
}

.oauth-error {
    margin: 0;
    padding: 7px 9px;
    border: 1px solid var(--err-line);
    border-radius: 4px;
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.oauth-hint {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.oauth-facts {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 0;
}

.oauth-fact {
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.oauth-fact dt {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.085em;
    text-transform: uppercase;
}

.oauth-fact dd {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    font-size: 12.5px;
    line-height: 1.45;
}

.oauth-mono {
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-variant-ligatures: none;
}

.oauth-wrap {
    overflow-wrap: anywhere;
    word-break: break-word;
}

.oauth-scopes {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.oauth-scopes h2 {
    margin: 0;
}

.oauth-scope-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.oauth-scope {
    padding: 9px 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--raised);
}

.oauth-scope-danger {
    border-color: var(--warn-line);
    background: var(--warn-soft);
}

.oauth-scope-head {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
}

.oauth-scope-label {
    font-size: 12.5px;
    font-weight: 650;
}

.oauth-scope-name {
    padding: 1px 5px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--surface);
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 10.5px;
}

.oauth-scope-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.oauth-scope-danger .oauth-scope-desc {
    color: var(--ink);
}

.oauth-warning {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 8px 9px;
    border: 1px solid var(--warn-line);
    border-radius: 4px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12px;
    line-height: 1.45;
}

.oauth-warning p {
    margin: 0;
}

.oauth-warning :deep(.icon) {
    margin-top: 2px;
}

.oauth-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

.oauth-processing {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    text-align: right;
}

@media (max-width: 600px) {
    .oauth-page {
        padding: 14px 12px 22px;
    }

    .oauth-actions {
        flex-direction: column-reverse;
    }

    .oauth-actions :deep(.btn) {
        width: 100%;
    }

    .oauth-processing {
        text-align: left;
    }
}
</style>
