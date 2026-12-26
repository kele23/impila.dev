<template>
    <BaseModal
        :open="open"
        :title="user ? t('users.access.title', { username: user.username }) : t('users.access.action')"
        size="lg"
        :closable="!saving"
        @close="requestClose"
    >
        <div class="user-access">
            <p class="user-access-intro">{{ t("users.access.description") }}</p>
            <div v-if="loading" class="user-access-state" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("users.access.loading") }}</span>
            </div>
            <div v-else-if="loadError" class="user-access-error" role="alert">
                <Icon name="alert" :size="14" />
                <span class="user-access-error-text">{{ loadError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" @click="load">
                    {{ t("users.access.retry") }}
                </BaseButton>
            </div>
            <form v-else id="user-access-form" class="user-access-form" @submit.prevent="save">
                <section class="user-access-section">
                    <h3 class="section-label">{{ t("users.access.instances") }}</h3>
                    <p class="user-access-hint">{{ t("users.access.instancesHint") }}</p>
                    <p v-if="instances.length === 0" class="user-access-hint">{{ t("users.access.noInstances") }}</p>
                    <div v-else class="user-access-instances">
                        <label v-for="instance in instances" :key="instance.endpoint" class="user-access-check">
                            <input
                                type="checkbox"
                                :checked="selectedInstances.includes(instance.endpoint)"
                                :disabled="saving"
                                :data-cy="'user-access-instance-' + (instance.endpoint || 'local')"
                                @change="toggleInstance(instance.endpoint)"
                            />
                            <span>{{ instance.isLocal ? t("appShell.nodes.local") : instance.name }}</span>
                            <span class="mono user-access-endpoint">{{ instance.isLocal ? "local" : instance.endpoint }}</span>
                        </label>
                    </div>
                </section>
                <section class="user-access-section">
                    <h3 class="section-label">{{ t("users.access.tags") }}</h3>
                    <p class="user-access-hint">{{ t("users.access.tagsHint") }}</p>
                    <p v-if="catalogTags.length === 0" class="user-access-hint">{{ t("users.access.noTags") }}</p>
                    <div v-else class="user-access-tags">
                        <div class="user-access-tag-head">
                            <span />
                            <span>{{ t("users.access.view") }}</span>
                            <span>{{ t("users.access.manage") }}</span>
                            <span>{{ t("users.access.create") }}</span>
                        </div>
                        <div v-for="tag in catalogTags" :key="tag.id" class="user-access-tag-row" :data-cy="'user-access-tag-' + tag.name">
                            <span class="user-access-tag-name">{{ tag.name }}</span>
                            <input
                                type="checkbox"
                                :checked="grantFor(tag.id).canView"
                                :disabled="saving"
                                :data-cy="'grant-' + tag.name + '-view'"
                                @change="onGrantChange(tag.id, 'canView', $event)"
                            />
                            <input
                                type="checkbox"
                                :checked="grantFor(tag.id).canManage"
                                :disabled="saving"
                                :data-cy="'grant-' + tag.name + '-manage'"
                                @change="onGrantChange(tag.id, 'canManage', $event)"
                            />
                            <input
                                type="checkbox"
                                :checked="grantFor(tag.id).canCreate"
                                :disabled="saving"
                                :data-cy="'grant-' + tag.name + '-create'"
                                @change="onGrantChange(tag.id, 'canCreate', $event)"
                            />
                        </div>
                    </div>
                </section>
                <p v-if="formError" class="user-access-error-text" role="alert">{{ formError }}</p>
            </form>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="saving" @click="requestClose">
                {{ t("cancel") }}
            </BaseButton>
            <BaseButton
                variant="primary"
                type="submit"
                form="user-access-form"
                :loading="saving"
                :disabled="loading || Boolean(loadError) || !user"
                data-cy="user-access-save"
            >
                {{ t("users.access.save") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { getUserAccess, getMyAccess, setUserAccess } from "../../lib/access";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import type { AccessGrant, AccessTag, BaseRes, InstanceOption, SessionUser } from "../../lib/types";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{ open: boolean; user: SessionUser | null }>();
const emit = defineEmits<{ (e: "close"): void; (e: "saved"): void }>();
const { t } = useI18n();

const loading = ref(false);
const saving = ref(false);
const loadError = ref<string | null>(null);
const formError = ref("");
const catalogTags = ref<AccessTag[]>([]);
const instances = ref<InstanceOption[]>([]);
const selectedInstances = ref<string[]>([]);
const grants = ref<Record<number, AccessGrant>>({});

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function grantFor(tagId: number): AccessGrant {
    return (
        grants.value[tagId] ?? {
            tagId,
            canView: false,
            canManage: false,
            canCreate: false,
        }
    );
}

function normalizeGrants(): AccessGrant[] {
    return catalogTags.value
        .map((tag) => ({ ...grantFor(tag.id), tagId: tag.id }))
        .filter((grant) => grant.canView || grant.canManage || grant.canCreate);
}

function setGrant(tagId: number, field: "canView" | "canManage" | "canCreate", checked: boolean): void {
    const current = { ...grantFor(tagId) };
    current[field] = checked;
    if (field === "canView" && !checked) {
        current.canManage = false;
        current.canCreate = false;
    }
    if ((field === "canManage" || field === "canCreate") && checked) {
        current.canView = true;
    }
    grants.value = { ...grants.value, [tagId]: current };
}

function onGrantChange(tagId: number, field: "canView" | "canManage" | "canCreate", event: Event): void {
    const target = event.target as HTMLInputElement | null;
    setGrant(tagId, field, target?.checked === true);
}

function toggleInstance(endpoint: string): void {
    selectedInstances.value = selectedInstances.value.includes(endpoint)
        ? selectedInstances.value.filter((item) => item !== endpoint)
        : [...selectedInstances.value, endpoint];
}

async function load(): Promise<void> {
    if (!props.user) {
        return;
    }
    loading.value = true;
    loadError.value = null;
    formError.value = "";
    const [catalog, access] = await Promise.all([getMyAccess(), getUserAccess(props.user.id)]);
    loading.value = false;
    if (!catalog.ok) {
        loadError.value = message(catalog, "access.errors.loadFailed");
        return;
    }
    if (!access.ok) {
        loadError.value = message(access, "access.errors.loadFailed");
        return;
    }
    catalogTags.value = catalog.tags ?? [];
    instances.value = catalog.instances ?? [];
    const knownInstances = new Set(instances.value.map((item) => item.endpoint));
    selectedInstances.value = (access.instances ?? []).filter((endpoint) => knownInstances.has(endpoint));
    const nextGrants: Record<number, AccessGrant> = {};
    for (const tag of catalogTags.value) {
        nextGrants[tag.id] = { tagId: tag.id, canView: false, canManage: false, canCreate: false };
    }
    for (const grant of access.grants ?? []) {
        if (nextGrants[grant.tagId]) {
            nextGrants[grant.tagId] = { ...grant };
        }
    }
    grants.value = nextGrants;
}

async function save(): Promise<void> {
    if (!props.user || saving.value) {
        return;
    }
    saving.value = true;
    formError.value = "";
    const res = await setUserAccess(props.user.id, {
        instances: selectedInstances.value,
        grants: normalizeGrants(),
    });
    saving.value = false;
    if (!res.ok) {
        formError.value = message(res, "access.errors.saveFailed");
        return;
    }
    toastSuccess(translate("users.access.saved"));
    emit("saved");
    emit("close");
}

function requestClose(): void {
    if (saving.value) {
        return;
    }
    emit("close");
}

watch(
    () => [props.open, props.user?.id] as const,
    ([open]) => {
        if (open) {
            void load();
        } else {
            loadError.value = null;
            formError.value = "";
        }
    },
    { immediate: true },
);
</script>

<style scoped>
.user-access {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.user-access-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.user-access-state,
.user-access-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.user-access-error {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.user-access-error-text {
    margin: 0;
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.user-access-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.user-access-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.user-access-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.user-access-instances {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.user-access-check {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    cursor: pointer;
}

.user-access-endpoint {
    margin-left: auto;
    color: var(--muted);
    font-size: 11px;
}

.user-access-tags {
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    overflow: hidden;
}

.user-access-tag-head,
.user-access-tag-row {
    display: grid;
    grid-template-columns: minmax(90px, 1fr) 64px 64px 64px;
    align-items: center;
    gap: 4px;
    padding: 6px 10px;
}

.user-access-tag-head {
    background: var(--raised);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.user-access-tag-head span:not(:first-child),
.user-access-tag-row input {
    justify-self: center;
}

.user-access-tag-row {
    border-top: 1px solid var(--line-soft);
}

.user-access-tag-name {
    font-size: 12.5px;
    overflow-wrap: anywhere;
}

@media (max-width: 600px) {
    .user-access-tag-head,
    .user-access-tag-row {
        grid-template-columns: minmax(70px, 1fr) 48px 48px 48px;
        padding: 6px;
    }
}
</style>
