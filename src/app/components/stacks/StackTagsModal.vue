<template>
    <BaseModal :open="open" :title="t('stackTags.title')" size="md" :closable="!saving" @close="requestClose">
        <div class="stack-tags">
            <p class="stack-tags-intro">{{ t("stackTags.description") }}</p>
            <div v-if="loading" class="stack-tags-state" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("access.tags.title") }}…</span>
            </div>
            <div v-else-if="loadError" class="stack-tags-error" role="alert">
                <Icon name="alert" :size="14" />
                <span class="stack-tags-error-text">{{ loadError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" @click="load">
                    {{ t("users.access.retry") }}
                </BaseButton>
            </div>
            <template v-else>
                <p v-if="tags.length === 0" class="stack-tags-hint">{{ t("stackTags.empty") }}</p>
                <div v-else class="stack-tags-options">
                    <label v-for="tag in tags" :key="tag.id" class="stack-tags-option">
                        <input
                            type="checkbox"
                            :checked="selected.includes(tag.name)"
                            :disabled="saving"
                            :data-cy="'stack-tag-' + tag.name"
                            @change="toggle(tag.name)"
                        />
                        <BaseBadge tone="neutral">{{ tag.name }}</BaseBadge>
                    </label>
                </div>
                <p class="stack-tags-hint">{{ t("stackTags.hint") }}</p>
                <p v-if="formError" class="stack-tags-error-text" role="alert">{{ formError }}</p>
            </template>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="saving" @click="requestClose">{{ t("cancel") }}</BaseButton>
            <BaseButton
                variant="primary"
                :loading="saving"
                :disabled="loading || Boolean(loadError) || saving"
                data-cy="stack-tags-save"
                @click="save"
            >
                {{ t("stackTags.save") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { getMyAccess, setStackTags } from "../../lib/access";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import type { AccessTag, BaseRes } from "../../lib/types";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{ open: boolean; endpoint: string; stackName: string; currentTags: string[] }>();
const emit = defineEmits<{ (e: "close"): void; (e: "saved"): void }>();
const { t } = useI18n();

const loading = ref(false);
const saving = ref(false);
const loadError = ref<string | null>(null);
const formError = ref("");
const tags = ref<AccessTag[]>([]);
const selected = ref<string[]>([]);

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function toggle(tagName: string): void {
    selected.value = selected.value.includes(tagName) ? selected.value.filter((item) => item !== tagName) : [...selected.value, tagName];
}

async function load(): Promise<void> {
    loading.value = true;
    loadError.value = null;
    const res = await getMyAccess();
    loading.value = false;
    if (res.ok) {
        tags.value = res.tags ?? [];
    } else {
        loadError.value = message(res, "access.errors.loadFailed");
    }
}

async function save(): Promise<void> {
    if (saving.value) {
        return;
    }
    saving.value = true;
    formError.value = "";
    const res = await setStackTags(props.endpoint, props.stackName, selected.value);
    saving.value = false;
    if (!res.ok) {
        formError.value = message(res, "access.errors.saveFailed");
        return;
    }
    toastSuccess(translate("stackTags.saved"));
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
    () => [props.open, props.stackName, props.endpoint] as const,
    ([open]) => {
        if (open) {
            selected.value = [...props.currentTags];
            formError.value = "";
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
.stack-tags {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.stack-tags-intro,
.stack-tags-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.stack-tags-state,
.stack-tags-error {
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

.stack-tags-error {
    border-color: var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.stack-tags-error-text {
    margin: 0;
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.stack-tags-options {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
}

.stack-tags-option {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    user-select: none;
}
</style>
