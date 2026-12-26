<template>
    <div class="users-page">
        <header class="page-head">
            <div>
                <h1>{{ t("users.title") }}</h1>
                <p class="page-sub">{{ t("users.subtitle") }}</p>
            </div>
            <div v-if="isAdmin" class="page-actions">
                <BaseButton variant="primary" icon="plus" :disabled="offline" data-cy="create-user-button" @click="openCreate">
                    {{ t("users.add") }}
                </BaseButton>
            </div>
        </header>

        <section v-if="session.role === null" class="users-card card">
            <div class="users-loading" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("users.loading") }}</span>
            </div>
        </section>

        <section v-else-if="!isAdmin" class="users-card card">
            <BaseEmptyState icon="user" :title="t('users.adminOnly.title')" :description="t('users.adminOnly.description')" />
        </section>

        <template v-else>
            <div v-if="offline" class="users-offline" role="status">
                <Icon name="alert" :size="14" />
                <span>{{ t("users.errors.offline") }}</span>
            </div>

            <section class="users-card card">
                <div class="users-head">
                    <h2 class="section-label">{{ t("access.tags.title") }}</h2>
                </div>
                <p class="users-tag-desc">{{ t("access.tags.description") }}</p>
                <div v-if="tagsCatalog.length === 0" class="users-tag-empty">{{ t("access.tags.empty") }}</div>
                <ul v-else class="users-tag-list">
                    <li v-for="tag in tagsCatalog" :key="tag.id" class="users-tag-chip">
                        <BaseBadge tone="neutral">{{ tag.name }}</BaseBadge>
                        <button
                            type="button"
                            class="users-tag-delete"
                            :aria-label="t('access.tags.delete', { name: tag.name })"
                            :disabled="tagBusy || offline"
                            @click="removeTag(tag)"
                        >
                            <Icon name="x" :size="11" />
                        </button>
                    </li>
                </ul>
                <form class="users-tag-form" @submit.prevent="addTag">
                    <BaseInput
                        v-model="tagName"
                        :placeholder="t('access.tags.namePlaceholder')"
                        :disabled="tagBusy || offline"
                        data-cy="new-tag-name"
                    />
                    <BaseButton variant="secondary" icon="plus" type="submit" :loading="tagBusy" :disabled="offline" data-cy="new-tag-add">
                        {{ t("access.tags.add") }}
                    </BaseButton>
                </form>
                <p class="users-tag-hint">{{ t("access.tags.nameHint") }}</p>
                <p v-if="tagError" class="users-tag-error" role="alert">{{ tagError }}</p>
            </section>

            <section class="users-card card" :aria-busy="loading ? 'true' : undefined">
                <div class="users-head">
                    <h2 class="section-label">{{ t("users.list.title") }}</h2>
                </div>
                <div v-if="loading" class="users-loading" role="status">
                    <BaseSpinner size="sm" />
                    <span>{{ t("users.loading") }}</span>
                </div>
                <div v-else-if="loadError" class="users-error" role="alert">
                    <Icon name="alert" :size="14" />
                    <span class="users-error-text">{{ loadError }}</span>
                    <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline" @click="loadUsers">
                        {{ t("users.retry") }}
                    </BaseButton>
                </div>
                <BaseEmptyState
                    v-else-if="users.length === 0"
                    icon="user"
                    :title="t('users.empty.title')"
                    :description="t('users.empty.description')"
                />
                <ul v-else class="user-list">
                    <li v-for="user in users" :key="user.id" class="user-row" :data-username="user.username">
                        <div class="user-avatar" aria-hidden="true">{{ initialOf(user.username) }}</div>
                        <div class="user-main">
                            <div class="user-head">
                                <span class="user-name">{{ user.username }}</span>
                                <BaseBadge v-if="isSelf(user)" tone="accent">{{ t("users.self") }}</BaseBadge>
                                <BaseBadge :tone="user.active ? 'ok' : 'err'" dot>
                                    {{ t(user.active ? "users.status.active" : "users.status.disabled") }}
                                </BaseBadge>
                                <BaseBadge v-if="user.pendingInvite" tone="warn">{{ t("users.invitePending") }}</BaseBadge>
                            </div>
                            <p class="user-meta">
                                <span>{{ t("users.role.label") }}: {{ t("users.role." + user.role) }}</span>
                                <template v-if="user.pendingInvite && user.inviteExpiresAt">
                                    <span class="sep" aria-hidden="true">·</span>
                                    <span>{{ t("users.inviteExpires", { date: formatDateTime(user.inviteExpiresAt) }) }}</span>
                                </template>
                            </p>
                        </div>
                        <div class="user-actions">
                            <BaseButton
                                v-if="!isSelf(user)"
                                size="sm"
                                variant="secondary"
                                icon="shield"
                                :disabled="busyId === user.id || offline"
                                data-cy="user-access-open"
                                @click="openAccess(user)"
                            >
                                {{ t("users.access.action") }}
                            </BaseButton>
                            <BaseSelect
                                class="role-select"
                                :aria-label="t('users.role.label') + ' ' + user.username"
                                :model-value="user.role"
                                :options="roleOptions"
                                :disabled="busyId === user.id || isSelf(user) || offline"
                                @update:model-value="(value) => changeRole(user, value)"
                            />
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                :disabled="busyId === user.id || isSelf(user) || offline"
                                data-cy="user-toggle-active"
                                @click="toggleActive(user)"
                            >
                                {{ t(user.active ? "users.actions.disable" : "users.actions.enable") }}
                            </BaseButton>
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                icon="key"
                                :disabled="busyId === user.id || isSelf(user) || offline"
                                data-cy="user-reset-credentials"
                                @click="resetCredentials(user)"
                            >
                                {{ t(user.pendingInvite ? "users.actions.newInvite" : "users.actions.reset") }}
                            </BaseButton>
                        </div>
                    </li>
                </ul>
            </section>
        </template>

        <BaseModal :open="createOpen" :title="t('users.create.title')" size="sm" @close="createOpen = false">
            <form id="create-user-form" class="user-form" @submit.prevent="submitCreate">
                <BaseField
                    id="create-user-username"
                    :label="t('users.create.username')"
                    :hint="t('users.create.usernameHint')"
                    :error="createError"
                    required
                >
                    <BaseInput
                        id="create-user-username"
                        v-model="createUsername"
                        :placeholder="t('users.create.usernamePlaceholder')"
                        :disabled="creating"
                        :invalid="Boolean(createError)"
                        autocomplete="off"
                        data-cy="create-user-username"
                    />
                </BaseField>
                <BaseField id="create-user-role" :label="t('users.create.role')" :hint="t('users.create.roleHint')">
                    <BaseSelect
                        id="create-user-role"
                        :model-value="createRole"
                        :options="roleOptions"
                        :disabled="creating"
                        @update:model-value="setCreateRole"
                    />
                </BaseField>
                <BaseField id="create-user-expiry" :label="t('users.create.expiry')">
                    <BaseSelect id="create-user-expiry" v-model="createExpiry" :options="expiryOptions" :disabled="creating" />
                </BaseField>
            </form>
            <template #footer>
                <BaseButton variant="secondary" :disabled="creating" @click="createOpen = false">
                    {{ t("users.create.cancel") }}
                </BaseButton>
                <BaseButton variant="primary" type="submit" form="create-user-form" :loading="creating" data-cy="create-user-submit">
                    {{ t("users.create.submit") }}
                </BaseButton>
            </template>
        </BaseModal>

        <BaseModal :open="inviteOpen" :title="t('users.invite.title')" size="md" @close="closeInvite">
            <div class="invite-box" role="status" aria-live="polite">
                <p class="invite-warning">{{ t("users.invite.warning") }}</p>
                <BaseField id="users-invite-link" :label="t('users.invite.label')">
                    <div class="invite-link-row">
                        <input
                            id="users-invite-link"
                            class="field-input mono"
                            :value="inviteUrl"
                            type="text"
                            readonly
                            spellcheck="false"
                            autocomplete="off"
                            data-cy="invite-url"
                            @focus="selectInvite"
                            @click="selectInvite"
                        />
                        <BaseButton variant="secondary" icon="copy" @click="copyInvite">
                            {{ t(copied ? "users.actions.copiedShort" : "users.actions.copy") }}
                        </BaseButton>
                    </div>
                </BaseField>
                <p class="invite-meta">
                    <span>{{ t("users.invite.forUser", { username: inviteUsername }) }}</span>
                    <template v-if="inviteExpiryText">
                        <span class="sep" aria-hidden="true">·</span>
                        <span>{{ t("users.invite.expires", { date: inviteExpiryText }) }}</span>
                    </template>
                </p>
            </div>
            <template #footer>
                <BaseButton variant="primary" data-cy="invite-done" @click="closeInvite">
                    {{ t("users.invite.done") }}
                </BaseButton>
            </template>
        </BaseModal>

        <UserAccessModal :open="accessOpen" :user="accessUser" @close="accessOpen = false" />
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BaseModal from "../components/ui/BaseModal.vue";
import BaseSelect from "../components/ui/BaseSelect.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import UserAccessModal from "../components/account/UserAccessModal.vue";
import { copyText } from "../components/terminal/clipboard";
import { formatDateTime, initialOf } from "../lib/format";
import { translateMessage, useI18n } from "../lib/i18n";
import { connection } from "../lib/socket";
import type { AccessTag, BaseRes, InviteSecret, SelectOption, SessionUser, UserRole } from "../lib/types";
import { createTag, deleteTag, getMyAccess } from "../lib/access";
import { buildInviteUrl, createUser, listUsers, resetUserCredentials, setUserActive, setUserRole } from "../lib/users";
import { confirm } from "../stores/confirm";
import { session } from "../stores/session";
import { toastError, toastSuccess } from "../stores/toasts";

const { t } = useI18n();

const users = ref<SessionUser[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);
const busyId = ref<number | null>(null);
const offline = computed(() => !connection.connected);
const isAdmin = computed(() => session.role === "admin");

const createOpen = ref(false);
const createUsername = ref("");
const createRole = ref<UserRole>("user");
const createExpiry = ref("24");
const creating = ref(false);
const createError = ref("");

const inviteOpen = ref(false);
const inviteUrl = ref("");
const inviteExpiresAt = ref<string | null>(null);
const inviteUsername = ref("");
const copied = ref(false);
const tagsCatalog = ref<AccessTag[]>([]);
const tagName = ref("");
const tagBusy = ref(false);
const tagError = ref("");
const accessOpen = ref(false);
const accessUser = ref<SessionUser | null>(null);

const roleOptions = computed<SelectOption[]>(() => [
    { value: "user", label: t("users.role.user") },
    { value: "admin", label: t("users.role.admin") },
]);

const expiryOptions = computed<SelectOption[]>(() => [
    { value: "24", label: t("users.create.expiry24") },
    { value: "72", label: t("users.create.expiry72") },
    { value: "168", label: t("users.create.expiry168") },
]);

const inviteExpiryText = computed(() => (inviteExpiresAt.value ? formatDateTime(inviteExpiresAt.value) : ""));

function isSelf(user: SessionUser): boolean {
    return session.username !== null && user.username === session.username;
}

function replaceUser(updated: SessionUser): void {
    users.value = users.value.map((user) => (user.id === updated.id ? updated : user));
}

function accessMessage(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function loadTags(): Promise<void> {
    if (!isAdmin.value || !connection.connected) {
        return;
    }
    const res = await getMyAccess();
    if (res.ok) {
        tagsCatalog.value = res.tags ?? [];
    }
}

async function addTag(): Promise<void> {
    if (tagBusy.value) {
        return;
    }
    const name = tagName.value.trim();
    if (!name) {
        tagError.value = t("access.tags.nameRequired");
        return;
    }
    tagBusy.value = true;
    tagError.value = "";
    const res = await createTag(name);
    tagBusy.value = false;
    if (!res.ok) {
        tagError.value = accessMessage(res, "access.errors.saveFailed");
        return;
    }
    tagName.value = "";
    await loadTags();
    toastSuccess(t("access.tags.created"));
}

async function removeTag(tag: AccessTag): Promise<void> {
    if (tagBusy.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("access.tags.confirmDeleteTitle"),
        message: t("access.tags.confirmDeleteMessage", { name: tag.name }),
        confirmLabel: t("access.tags.confirmDeleteButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    tagBusy.value = true;
    tagError.value = "";
    const res = await deleteTag(tag.id);
    tagBusy.value = false;
    if (!res.ok) {
        tagError.value = accessMessage(res, "access.errors.saveFailed");
        return;
    }
    await loadTags();
    toastSuccess(t("access.tags.deleted"));
}

function openAccess(user: SessionUser): void {
    accessUser.value = user;
    accessOpen.value = true;
}

async function loadUsers(): Promise<void> {
    if (!isAdmin.value || !connection.connected) {
        return;
    }
    loading.value = true;
    loadError.value = null;
    const res = await listUsers();
    loading.value = false;
    if (res.ok && res.users) {
        users.value = res.users;
    } else {
        loadError.value = translateMessage(res.msg, res.msgi18n === true) || t("users.errors.loadFailed");
    }
}

watch(
    () => [session.role, connection.connected] as const,
    ([role, connected]) => {
        if (role === "admin" && connected) {
            void loadUsers();
            void loadTags();
        }
    },
    { immediate: true },
);

function openCreate(): void {
    createUsername.value = "";
    createRole.value = "user";
    createExpiry.value = "24";
    createError.value = "";
    createOpen.value = true;
}

function setCreateRole(value: string): void {
    createRole.value = value === "admin" ? "admin" : "user";
}

async function submitCreate(): Promise<void> {
    if (creating.value) {
        return;
    }
    const username = createUsername.value.trim();
    if (!username) {
        createError.value = t("users.create.usernameRequired");
        return;
    }
    creating.value = true;
    createError.value = "";
    const res = await createUser({
        username,
        role: createRole.value,
        expiresInHours: Number(createExpiry.value),
    });
    creating.value = false;
    if (res.ok && res.user && res.invite) {
        createOpen.value = false;
        await loadUsers();
        showInvite(res.user.username, res.invite);
        toastSuccess(t("users.created", { username: res.user.username }));
    } else {
        createError.value = translateMessage(res.msg, res.msgi18n === true) || t("users.errors.generic");
    }
}

function showInvite(username: string, invite: InviteSecret): void {
    inviteUsername.value = username;
    inviteUrl.value = buildInviteUrl(invite.token);
    inviteExpiresAt.value = invite.expiresAt;
    copied.value = false;
    inviteOpen.value = true;
}

function closeInvite(): void {
    inviteOpen.value = false;
    inviteUrl.value = "";
    inviteExpiresAt.value = null;
    inviteUsername.value = "";
    copied.value = false;
}

async function copyInvite(): Promise<void> {
    if (await copyText(inviteUrl.value)) {
        copied.value = true;
        toastSuccess(t("users.actions.copied"));
    } else {
        toastError(t("users.actions.copyFailed"));
    }
}

function selectInvite(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    target?.select();
}

async function changeRole(user: SessionUser, value: string): Promise<void> {
    if (value !== "admin" && value !== "user") {
        return;
    }
    if (value === user.role || busyId.value !== null) {
        return;
    }
    busyId.value = user.id;
    const res = await setUserRole(user.id, value);
    busyId.value = null;
    if (res.ok && res.user) {
        replaceUser(res.user);
        toastSuccess(t("users.roleChanged"));
    } else {
        toastError(translateMessage(res.msg, res.msgi18n === true) || t("users.errors.generic"));
    }
}

async function toggleActive(user: SessionUser): Promise<void> {
    if (isSelf(user) || busyId.value !== null) {
        return;
    }
    const next = !user.active;
    if (!next) {
        const confirmed = await confirm({
            title: t("users.confirm.disableTitle"),
            message: t("users.confirm.disableMessage", { username: user.username }),
            confirmLabel: t("users.confirm.disableConfirm"),
            danger: true,
        });
        if (!confirmed) {
            return;
        }
    }
    busyId.value = user.id;
    const res = await setUserActive(user.id, next);
    busyId.value = null;
    if (res.ok && res.user) {
        replaceUser(res.user);
        toastSuccess(t(next ? "users.userEnabled" : "users.userDisabled"));
    } else {
        toastError(translateMessage(res.msg, res.msgi18n === true) || t("users.errors.generic"));
    }
}

async function resetCredentials(user: SessionUser): Promise<void> {
    if (isSelf(user) || busyId.value !== null) {
        return;
    }
    const confirmed = await confirm({
        title: t("users.confirm.resetTitle"),
        message: t("users.confirm.resetMessage", { username: user.username }),
        confirmLabel: t("users.confirm.resetConfirm"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    busyId.value = user.id;
    const res = await resetUserCredentials(user.id);
    busyId.value = null;
    if (res.ok && res.user && res.invite) {
        replaceUser(res.user);
        showInvite(res.user.username, res.invite);
    } else {
        toastError(translateMessage(res.msg, res.msgi18n === true) || t("users.errors.generic"));
    }
}
</script>

<style scoped>
.users-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1200px;
    margin: 0 auto;
    padding: 20px 24px 26px;
}

.page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.page-head h1 {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
}

.page-sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.page-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.users-card {
    padding: 14px 16px;
}

.users-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
}

.users-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 13px 4px;
    color: var(--muted);
    font-size: 12px;
}

.users-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--err-line);
    border-radius: 4px;
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.users-error-text {
    flex: 1;
    min-width: 160px;
}

.users-offline {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 7px 9px;
    border: 1px solid var(--warn-line);
    border-radius: 4px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
}

.user-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
}

.user-row {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 4px;
    border-top: 1px solid var(--line-soft);
}

.user-row:first-child {
    border-top: 0;
}

.user-avatar {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--raised);
    font-size: 11px;
    font-weight: 700;
}

.user-main {
    flex: 1;
    min-width: 170px;
}

.user-head {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.user-name {
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.user-meta {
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

.user-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.role-select {
    width: 96px;
    flex: none;
}

.user-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.invite-warning {
    margin: 0 0 12px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.invite-link-row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.invite-link-row input {
    flex: 1;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 11px;
}

.invite-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 8px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

@media (max-width: 767px) {
    .users-page {
        padding: 14px 12px 20px;
    }

    .user-actions {
        width: 100%;
    }

    .role-select {
        width: 110px;
    }
}
.users-tag-desc {
    margin: 0 0 8px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.users-tag-empty {
    padding: 4px 0 8px;
    color: var(--muted);
    font-size: 12px;
}

.users-tag-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0 0 10px;
    padding: 0;
    list-style: none;
}

.users-tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 2px;
}

.users-tag-delete {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
}

.users-tag-delete:hover {
    background: var(--raised);
    color: var(--err);
}

.users-tag-form {
    display: flex;
    align-items: center;
    gap: 8px;
}

.users-tag-form .field-input {
    flex: 1;
}

.users-tag-hint {
    margin: 6px 0 0;
    color: var(--muted);
    font-size: 11px;
}

.users-tag-error {
    margin: 6px 0 0;
    color: var(--err);
    font-size: 12px;
}
</style>
