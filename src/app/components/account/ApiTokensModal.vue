<template>
    <BaseModal :open="open" :title="t('apiTokens.title')" size="lg" :closable="!lockClose" @close="requestClose">
        <div class="tokens">
            <p class="tokens-intro">{{ t("apiTokens.description") }}</p>

            <div v-if="offline" class="tokens-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("apiTokens.errors.offline") }}</span>
            </div>

            <section v-if="revealedToken" class="secret-box" role="status" aria-live="polite">
                <div class="secret-head">
                    <Icon name="key" :size="16" />
                    <h3 class="section-label secret-title">{{ t("apiTokens.created.title") }}</h3>
                </div>
                <p class="secret-warning">{{ t("apiTokens.created.warning") }}</p>
                <BaseField id="api-token-secret" :label="t('apiTokens.created.secretLabel')">
                    <div class="secret-row">
                        <input
                            id="api-token-secret"
                            class="field-input mono secret-input"
                            :value="revealedToken"
                            type="text"
                            readonly
                            spellcheck="false"
                            autocomplete="off"
                            @focus="selectSecret"
                            @click="selectSecret"
                        />
                        <BaseButton class="secret-copy" variant="secondary" icon="copy" @click="copyToken">
                            {{ t("apiTokens.created.copy") }}
                        </BaseButton>
                    </div>
                </BaseField>
                <p v-if="revealedMeta" class="secret-meta">
                    <span>{{ revealedMeta.label }}</span>
                    <span class="mono">{{ revealedMeta.prefix }}</span>
                </p>
            </section>

            <section v-if="showList" class="tokens-section" :aria-busy="listLoading ? 'true' : undefined">
                <div class="tokens-head">
                    <h3 class="section-label">{{ t("apiTokens.list.title") }}</h3>
                </div>
                <div v-if="listLoading" class="tokens-loading" role="status">
                    <BaseSpinner size="sm" />
                    <span>{{ t("apiTokens.loading") }}</span>
                </div>
                <div v-else-if="listError" class="tokens-error" role="alert">
                    <Icon name="alert" :size="14" />
                    <span class="tokens-error-text">{{ listError }}</span>
                    <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline" @click="retryLoad">
                        {{ t("apiTokens.retry") }}
                    </BaseButton>
                </div>
                <BaseEmptyState
                    v-else-if="tokenRows.length === 0"
                    icon="key"
                    :title="t('apiTokens.empty.title')"
                    :description="t('apiTokens.empty.description')"
                />
                <ul v-else class="token-list">
                    <li v-for="token in tokenRows" :key="token.id" class="token-row">
                        <div class="token-main">
                            <div class="token-head">
                                <span class="token-label">{{ token.label }}</span>
                                <span class="mono token-prefix">{{ token.prefix }}</span>
                                <BaseBadge v-for="scope in token.scopes" :key="scope" :tone="scopeTone(scope)" mono>
                                    {{ scopeLabel(scope) }}
                                </BaseBadge>
                                <BaseBadge v-if="token.expired" tone="err">{{ t("apiTokens.expired") }}</BaseBadge>
                            </div>
                            <div class="token-meta">
                                <span>{{ token.createdLabel }}</span>
                                <span aria-hidden="true">·</span>
                                <span>{{ token.lastUsedLabel }}</span>
                                <span aria-hidden="true">·</span>
                                <span>{{ token.expiryLabel }}</span>
                            </div>
                        </div>
                        <BaseButton
                            class="token-revoke"
                            variant="danger"
                            size="sm"
                            icon="trash"
                            :loading="revokingId === token.id"
                            :disabled="offline || confirming || (revokingId !== null && revokingId !== token.id)"
                            @click="askRevoke(token)"
                        >
                            {{ t("apiTokens.revoke.action") }}
                        </BaseButton>
                    </li>
                </ul>
            </section>

            <form v-if="!revealedToken" class="token-form" @submit.prevent="onCreate">
                <div class="tokens-head">
                    <h3 class="section-label">{{ t("apiTokens.form.title") }}</h3>
                </div>
                <BaseField
                    id="api-token-label"
                    :label="t('apiTokens.form.label')"
                    :error="labelError"
                    :hint="t('apiTokens.form.labelHint')"
                    required
                >
                    <BaseInput
                        id="api-token-label"
                        v-model="label"
                        :placeholder="t('apiTokens.form.labelPlaceholder')"
                        :disabled="creating || offline"
                        :invalid="Boolean(labelError)"
                        autocomplete="off"
                    />
                </BaseField>
                <div class="form-grid">
                    <BaseField id="api-token-scope" :label="t('apiTokens.form.scope')" :hint="t('apiTokens.form.scopeHint')">
                        <BaseSelect id="api-token-scope" v-model="scopePreset" :options="scopeOptions" :disabled="creating || offline" />
                    </BaseField>
                    <BaseField id="api-token-expiry" :label="t('apiTokens.form.expiry')">
                        <BaseSelect id="api-token-expiry" v-model="expiry" :options="expiryOptions" :disabled="creating || offline" />
                    </BaseField>
                </div>
                <div class="form-actions">
                    <BaseButton type="submit" variant="primary" icon="plus" :loading="creating" :disabled="offline || creating">
                        {{ t("apiTokens.form.submit") }}
                    </BaseButton>
                </div>
            </form>
        </div>

        <template #footer>
            <BaseButton v-if="revealedToken" variant="primary" @click="finishReveal">
                {{ t("apiTokens.created.done") }}
            </BaseButton>
            <BaseButton v-else variant="secondary" :disabled="lockClose" @click="requestClose">
                {{ t("close") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { copyText } from "../terminal/clipboard";
import { useI18n, translateMessage } from "../../lib/i18n";
import { formatDateTime } from "../../lib/format";
import { connection } from "../../lib/socket";
import {
    createApiToken,
    expiryDaysForOption,
    isTokenExpired,
    listApiTokens,
    normalizeTokenLabel,
    revokeApiToken,
    scopesForPreset,
    validateTokenLabel,
} from "../../lib/api-tokens";
import { confirm } from "../../stores/confirm";
import { toastError, toastSuccess } from "../../stores/toasts";
import type { ApiTokenMeta, BaseRes, SelectOption } from "../../lib/types";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();

const { t, locale } = useI18n();
const offline = computed(() => !connection.connected);

const tokens = ref<ApiTokenMeta[]>([]);
const listLoading = ref(false);
const listError = ref<string | null>(null);
const listLoaded = ref(false);
let loadSeq = 0;

const label = ref("");
const scopePreset = ref("read");
const expiry = ref("90");
const labelError = ref("");
const creating = ref(false);
const confirming = ref(false);
const revokingId = ref<number | null>(null);
const revealedToken = ref<string | null>(null);
const revealedMeta = ref<ApiTokenMeta | null>(null);

const lockClose = computed(() => Boolean(revealedToken.value) || creating.value || confirming.value || revokingId.value !== null);
const showList = computed(
    () => listLoading.value || listError.value !== null || tokens.value.length > 0 || (listLoaded.value && !offline.value),
);

const scopeOptions = computed<SelectOption[]>(() => [
    { value: "read", label: t("apiTokens.form.scopeRead") },
    { value: "write", label: t("apiTokens.form.scopeReadWrite") },
    { value: "admin", label: t("apiTokens.form.scopeAdmin") },
]);
const expiryOptions = computed<SelectOption[]>(() => [
    { value: "30", label: t("apiTokens.form.expiry30") },
    { value: "90", label: t("apiTokens.form.expiry90") },
    { value: "365", label: t("apiTokens.form.expiry365") },
    { value: "never", label: t("apiTokens.form.expiryNever") },
]);

interface TokenRow extends ApiTokenMeta {
    createdLabel: string;
    lastUsedLabel: string;
    expiryLabel: string;
    expired: boolean;
}

function tokenTime(value: string): number {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : 0;
}

function formatTokenDate(value: string): string {
    return formatDateTime(value, locale.value) || value;
}

const tokenRows = computed<TokenRow[]>(() => {
    const sorted = [...tokens.value].sort((a, b) => tokenTime(b.createdAt) - tokenTime(a.createdAt) || b.id - a.id);
    return sorted.map((token) => ({
        ...token,
        createdLabel: t("apiTokens.meta.created", { date: formatTokenDate(token.createdAt) }),
        lastUsedLabel: token.lastUsedAt
            ? t("apiTokens.meta.lastUsed", { date: formatTokenDate(token.lastUsedAt) })
            : t("apiTokens.meta.neverUsed"),
        expiryLabel: token.expiresAt
            ? t("apiTokens.meta.expires", { date: formatTokenDate(token.expiresAt) })
            : t("apiTokens.meta.neverExpires"),
        expired: isTokenExpired(token.expiresAt),
    }));
});

function scopeLabel(scope: string): string {
    if (scope === "read" || scope === "write" || scope === "admin") {
        return t("apiTokens.scope." + scope);
    }
    return scope;
}

function scopeTone(scope: string): "neutral" | "accent" | "warn" {
    if (scope === "write") {
        return "accent";
    }
    if (scope === "admin") {
        return "warn";
    }
    return "neutral";
}

function responseError(res: BaseRes | undefined, fallbackKey: string): string {
    if (res && typeof res.msg === "string" && res.msg.length > 0) {
        return translateMessage(res.msg, res.msgi18n === true);
    }
    return t(fallbackKey);
}

function resetForm(): void {
    label.value = "";
    scopePreset.value = "read";
    expiry.value = "90";
    labelError.value = "";
}

function resetAll(): void {
    loadSeq += 1;
    tokens.value = [];
    listLoading.value = false;
    listError.value = null;
    listLoaded.value = false;
    creating.value = false;
    confirming.value = false;
    revokingId.value = null;
    revealedToken.value = null;
    revealedMeta.value = null;
    resetForm();
}

async function loadTokens(): Promise<void> {
    if (!connection.connected) {
        listLoading.value = false;
        return;
    }
    const seq = ++loadSeq;
    listLoading.value = true;
    listError.value = null;
    try {
        const res = await listApiTokens();
        if (seq !== loadSeq || !props.open) {
            return;
        }
        if (!res || !res.ok) {
            listError.value = responseError(res, "apiTokens.errors.loadFailed");
            return;
        }
        const list = Array.isArray(res.tokens) ? res.tokens : [];
        tokens.value = list.filter((token) => !token.revokedAt);
        listLoaded.value = true;
    } finally {
        if (seq === loadSeq) {
            listLoading.value = false;
        }
    }
}

function retryLoad(): void {
    if (!offline.value) {
        void loadTokens();
    }
}

async function onCreate(): Promise<void> {
    if (creating.value) {
        return;
    }
    if (offline.value) {
        toastError(t("apiTokens.errors.notConnected"));
        return;
    }
    const issue = validateTokenLabel(label.value);
    if (issue !== null) {
        labelError.value = t(issue === "required" ? "apiTokens.form.labelRequired" : "apiTokens.form.labelTooLong");
        return;
    }
    labelError.value = "";
    creating.value = true;
    try {
        const res = await createApiToken({
            label: normalizeTokenLabel(label.value),
            scopes: scopesForPreset(scopePreset.value),
            expiresInDays: expiryDaysForOption(expiry.value),
        });
        if (!props.open) {
            return;
        }
        if (!res || !res.ok) {
            toastError(responseError(res, "apiTokens.errors.createFailed"));
            return;
        }
        if (typeof res.token !== "string" || res.token.length === 0) {
            toastError(t("apiTokens.errors.createFailed"));
            return;
        }
        revealedToken.value = res.token;
        revealedMeta.value = res.meta ?? null;
        resetForm();
        toastSuccess(t("apiTokens.created.success"));
        void loadTokens();
    } finally {
        creating.value = false;
    }
}

function selectSecret(event: Event): void {
    if (event.target instanceof HTMLInputElement) {
        event.target.select();
    }
}

async function copyToken(): Promise<void> {
    const secret = revealedToken.value;
    if (!secret) {
        return;
    }
    const copied = await copyText(secret);
    if (copied) {
        toastSuccess(t("apiTokens.created.copied"));
    } else {
        toastError(t("apiTokens.created.copyFailed"));
    }
}

async function askRevoke(token: TokenRow): Promise<void> {
    if (revokingId.value !== null || confirming.value) {
        return;
    }
    confirming.value = true;
    let accepted = false;
    try {
        accepted = await confirm({
            title: t("apiTokens.revoke.title"),
            message: t("apiTokens.revoke.confirm", { label: token.label }),
            confirmLabel: t("apiTokens.revoke.confirmButton"),
            cancelLabel: t("cancel"),
            danger: true,
        });
    } finally {
        confirming.value = false;
    }
    if (!accepted) {
        return;
    }
    if (offline.value) {
        toastError(t("apiTokens.errors.notConnected"));
        return;
    }
    revokingId.value = token.id;
    try {
        const res = await revokeApiToken(token.id);
        if (!props.open) {
            return;
        }
        if (!res || !res.ok) {
            toastError(responseError(res, "apiTokens.errors.revokeFailed"));
            return;
        }
        tokens.value = tokens.value.filter((item) => item.id !== token.id);
        toastSuccess(t("apiTokens.revoke.success"));
        void loadTokens();
    } finally {
        revokingId.value = null;
    }
}

function finishReveal(): void {
    revealedToken.value = null;
    revealedMeta.value = null;
    emit("close");
}

function requestClose(): void {
    if (lockClose.value) {
        return;
    }
    emit("close");
}

watch(label, () => {
    if (labelError.value) {
        labelError.value = "";
    }
});

watch(
    () => props.open,
    (open) => {
        resetAll();
        if (open) {
            void loadTokens();
        }
    },
    { immediate: true },
);

watch(offline, (isOffline) => {
    if (!isOffline && props.open && !listLoading.value) {
        void loadTokens();
    }
});
</script>

<style scoped>
.tokens {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.tokens-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.tokens-offline {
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

.tokens-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.tokens-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.tokens-loading,
.tokens-error {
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

.tokens-error {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.tokens-error-text {
    flex: 1;
    min-width: 0;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.token-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.token-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.token-main {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
}

.token-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px 7px;
    min-width: 0;
}

.token-label {
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.token-prefix {
    color: var(--muted);
    font-size: 11px;
    overflow-wrap: anywhere;
}

.token-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.token-revoke {
    flex: none;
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

.secret-row {
    display: flex;
    align-items: center;
    gap: 6px;
}

.secret-input {
    flex: 1;
    min-width: 0;
}

.secret-copy {
    flex: none;
}

.secret-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
    margin: 0;
    color: var(--muted);
    font-size: 11px;
}

.token-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.form-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(150px, 0.65fr);
    gap: 10px;
    align-items: start;
}

.form-actions {
    display: flex;
    justify-content: flex-end;
}

@media (max-width: 600px) {
    .form-grid {
        grid-template-columns: minmax(0, 1fr);
    }

    .form-actions {
        justify-content: stretch;
    }

    .form-actions .btn,
    .secret-row .btn {
        width: 100%;
        height: 40px;
    }

    .secret-row {
        flex-wrap: wrap;
    }

    .token-row {
        flex-direction: column;
        align-items: stretch;
    }

    .token-revoke {
        width: 100%;
    }

    .tokens-error {
        flex-wrap: wrap;
    }
}
</style>
