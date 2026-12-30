<!-- Active browser sessions: list own devices, sign out this device, or revoke others. -->
<template>
    <BaseModal :open="open" :title="t('sessions.title')" size="lg" :closable="!lockClose" @close="requestClose">
        <div class="sessions">
            <p class="sessions-intro">{{ t("sessions.description") }}</p>

            <div v-if="offline" class="sessions-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("sessions.errors.offline") }}</span>
            </div>

            <section class="sessions-section" :aria-busy="loading ? 'true' : undefined">
                <div class="sessions-head">
                    <h3 class="section-label">{{ t("sessions.title") }}</h3>
                    <label v-if="isAdmin" class="sessions-admin-toggle">
                        <input v-model="showAllUsers" type="checkbox" :disabled="loading || busy" @change="onToggleAll" />
                        <span>{{ t("sessions.admin.allUsers") }}</span>
                    </label>
                </div>

                <div v-if="loading" class="sessions-loading" role="status">
                    <BaseSpinner size="sm" />
                    <span>{{ t("sessions.loading") }}</span>
                </div>
                <div v-else-if="error" class="sessions-error" role="alert">
                    <Icon name="alert" :size="14" />
                    <span class="sessions-error-text">{{ error }}</span>
                    <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline" @click="retryLoad">
                        {{ t("sessions.retry") }}
                    </BaseButton>
                </div>
                <BaseEmptyState
                    v-else-if="loaded && rows.length === 0"
                    icon="monitor"
                    :title="t('sessions.empty.title')"
                    :description="t('sessions.empty.description')"
                />
                <template v-else>
                    <div v-if="!showAllUsers && otherRows.length > 0" class="sessions-bulk">
                        <BaseButton
                            variant="secondary"
                            size="sm"
                            icon="logout"
                            :loading="bulkRevoking"
                            :disabled="offline || busy"
                            @click="askRevokeOthers"
                        >
                            {{ t("sessions.actions.revokeAllOthers") }}
                        </BaseButton>
                    </div>
                    <ul class="session-list">
                        <li v-for="item in rows" :key="item.id" class="session-row">
                            <div class="session-main">
                                <div class="session-head">
                                    <span v-if="showAllUsers" class="session-user">{{ item.username }}</span>
                                    <BaseBadge v-if="item.current" tone="accent">{{ t("sessions.current") }}</BaseBadge>
                                    <BaseBadge v-if="item.revokedAt" tone="err">{{ t("sessions.revoked") }}</BaseBadge>
                                </div>
                                <div class="session-meta">
                                    <span>{{ t("sessions.meta.created", { date: dateLabel(item.createdAt) }) }}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{{ t("sessions.meta.lastSeen", { date: dateLabel(item.lastSeenAt) }) }}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{{ t("sessions.meta.expires", { date: dateLabel(item.expiresAt) }) }}</span>
                                    <template v-if="item.revokedAt">
                                        <span aria-hidden="true">·</span>
                                        <span>{{ t("sessions.meta.revoked", { date: dateLabel(item.revokedAt) }) }}</span>
                                    </template>
                                </div>
                            </div>
                            <BaseButton
                                v-if="item.current && !item.revokedAt"
                                class="session-action"
                                variant="secondary"
                                size="sm"
                                icon="logout"
                                :disabled="offline || busy"
                                @click="signOutCurrent"
                            >
                                {{ t("sessions.actions.signOut") }}
                            </BaseButton>
                            <BaseButton
                                v-else-if="!item.revokedAt"
                                class="session-action"
                                variant="danger"
                                size="sm"
                                icon="trash"
                                :loading="revokingId === item.id"
                                :disabled="offline || busy || (revokingId !== null && revokingId !== item.id)"
                                @click="askRevoke(item)"
                            >
                                {{ t("sessions.actions.revoke") }}
                            </BaseButton>
                        </li>
                    </ul>
                </template>
            </section>
        </div>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { formatDateTime } from "../../lib/format";
import { connection } from "../../lib/socket";
import { isSessionActive, listSessions, revocableOtherSessions, revokeSession, sortSessions } from "../../lib/sessions";
import { confirm } from "../../stores/confirm";
import { logout, session as authSession } from "../../stores/session";
import { toastError, toastSuccess } from "../../stores/toasts";
import type { AuthSessionInfo, BaseRes } from "../../lib/types";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();

const { t, locale } = useI18n();
const offline = computed(() => !connection.connected);
const isAdmin = computed(() => authSession.role === "admin");

const sessions = ref<AuthSessionInfo[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref<string | null>(null);
const showAllUsers = ref(false);
const revokingId = ref<string | null>(null);
const bulkRevoking = ref(false);
const confirming = ref(false);
let loadSeq = 0;

const busy = computed(() => confirming.value || revokingId.value !== null || bulkRevoking.value);
const lockClose = computed(() => busy.value);
const rows = computed(() => sortSessions(sessions.value));
const otherRows = computed(() => revocableOtherSessions(sessions.value));

function dateLabel(value: string): string {
    return formatDateTime(value, locale.value) || value;
}

function responseError(res: BaseRes | undefined, fallbackKey: string): string {
    if (res && typeof res.msg === "string" && res.msg.length > 0) {
        return translateMessage(res.msg, res.msgi18n === true);
    }
    return t(fallbackKey);
}

function resetAll(): void {
    loadSeq += 1;
    sessions.value = [];
    loading.value = false;
    loaded.value = false;
    error.value = null;
    showAllUsers.value = false;
    revokingId.value = null;
    bulkRevoking.value = false;
    confirming.value = false;
}

async function loadSessions(): Promise<void> {
    if (!connection.connected) {
        loading.value = false;
        return;
    }
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    try {
        const res = await listSessions(showAllUsers.value ? { all: true } : {});
        if (seq !== loadSeq || !props.open) {
            return;
        }
        if (!res || !res.ok) {
            error.value = responseError(res, "sessions.errors.loadFailed");
            return;
        }
        sessions.value = Array.isArray(res.sessions) ? res.sessions : [];
        loaded.value = true;
    } finally {
        if (seq === loadSeq) {
            loading.value = false;
        }
    }
}

function retryLoad(): void {
    if (!offline.value) {
        void loadSessions();
    }
}

function onToggleAll(): void {
    if (!busy.value) {
        void loadSessions();
    }
}

function signOutCurrent(): void {
    if (busy.value) {
        return;
    }
    emit("close");
    void logout();
}

async function askRevoke(item: AuthSessionInfo): Promise<void> {
    if (busy.value || offline.value || !isSessionActive(item)) {
        return;
    }
    confirming.value = true;
    let accepted = false;
    try {
        accepted = await confirm({
            title: t("sessions.confirm.revokeTitle"),
            message: t("sessions.confirm.revokeMessage"),
            confirmLabel: t("sessions.confirm.revokeButton"),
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
        toastError(t("sessions.errors.notConnected"));
        return;
    }
    revokingId.value = item.id;
    try {
        const res = await revokeSession(item.id);
        if (!props.open) {
            return;
        }
        if (!res || !res.ok) {
            toastError(responseError(res, "sessions.errors.revokeFailed"));
            return;
        }
        toastSuccess(t("sessions.success.revoked"));
        void loadSessions();
    } finally {
        revokingId.value = null;
    }
}

async function askRevokeOthers(): Promise<void> {
    if (busy.value || offline.value) {
        return;
    }
    const targets = otherRows.value;
    if (targets.length === 0) {
        return;
    }
    confirming.value = true;
    let accepted = false;
    try {
        accepted = await confirm({
            title: t("sessions.confirm.revokeAllTitle"),
            message: t("sessions.confirm.revokeAllMessage"),
            confirmLabel: t("sessions.confirm.revokeAllButton"),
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
        toastError(t("sessions.errors.notConnected"));
        return;
    }
    bulkRevoking.value = true;
    try {
        let failed: BaseRes | undefined;
        for (const target of targets) {
            const res = await revokeSession(target.id);
            if (!res || !res.ok) {
                failed = res;
                break;
            }
        }
        if (!props.open) {
            return;
        }
        if (failed) {
            toastError(responseError(failed, "sessions.errors.revokeFailed"));
        } else {
            toastSuccess(t("sessions.success.revokedAll"));
        }
        void loadSessions();
    } finally {
        bulkRevoking.value = false;
    }
}

function requestClose(): void {
    if (lockClose.value) {
        return;
    }
    emit("close");
}

watch(
    () => props.open,
    (open) => {
        resetAll();
        if (open) {
            void loadSessions();
        }
    },
    { immediate: true },
);

watch(offline, (isOffline) => {
    if (!isOffline && props.open && !loading.value) {
        void loadSessions();
    }
});
</script>

<style scoped>
.sessions {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.sessions-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.sessions-offline {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12px;
    line-height: 1.4;
}

.sessions-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.sessions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.sessions-admin-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 12px;
    cursor: pointer;
}

.sessions-loading,
.sessions-error {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 48px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.sessions-error {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.sessions-error-text {
    flex: 1;
    min-width: 0;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.sessions-bulk {
    display: flex;
    justify-content: flex-end;
}

.session-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.session-main {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.session-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
    min-width: 0;
}

.session-user {
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.session-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.session-action {
    flex: none;
}

@media (max-width: 600px) {
    .session-row {
        flex-direction: column;
        align-items: stretch;
    }

    .session-action {
        width: 100%;
    }

    .sessions-error {
        flex-wrap: wrap;
    }
}
</style>
