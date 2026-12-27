<template>
    <div class="ops-policies" data-cy="ops-policies-section">
        <BaseCard padding="md">
            <div class="ops-card-head">
                <div class="ops-card-heading">
                    <h2 class="section-label ops-card-title">{{ t("ops.policies.title") }}</h2>
                    <p class="ops-desc">{{ t("ops.policies.description") }}</p>
                </div>
                <div class="ops-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="running"
                        :disabled="busy || running"
                        data-cy="ops-update-check"
                        @click="runUpdateCheck"
                    >
                        {{ t("ops.policies.runNow") }}
                    </BaseButton>
                </div>
            </div>

            <ul class="ops-hints">
                <li>{{ t("ops.policies.modeHint") }}</li>
                <li>{{ t("ops.policies.preBackupHint") }}</li>
                <li>{{ t("ops.policies.rollbackHint") }}</li>
                <li>{{ t("ops.policies.healHint") }}</li>
            </ul>

            <p v-if="policyNames.length === 0" class="ops-inline-empty" data-cy="ops-policies-empty">
                {{ t("ops.policies.emptyDescription") }}
            </p>
            <ul v-else class="ops-policy-list">
                <li v-for="name in policyNames" :key="name" class="ops-policy-row" :data-policy="name" data-cy="ops-policy-row">
                    <div class="ops-policy-head">
                        <span class="ops-stack-name mono">{{ name }}</span>
                        <BaseBadge :tone="modeTone(policies[name].mode)" dot>{{ modeLabel(policies[name].mode) }}</BaseBadge>
                        <BaseButton
                            size="sm"
                            variant="ghost"
                            icon="trash"
                            :disabled="busy"
                            :aria-label="t('ops.policies.removeLabel', { stack: name })"
                            data-cy="ops-policy-remove"
                            @click="removePolicy(name)"
                        >
                            {{ t("ops.policies.remove") }}
                        </BaseButton>
                    </div>
                    <div class="ops-policy-fields">
                        <BaseField :label="t('ops.policies.mode')">
                            <BaseSelect
                                :model-value="policies[name].mode"
                                :options="modeOptions"
                                :disabled="busy"
                                :aria-label="t('ops.policies.modeFor', { stack: name })"
                                @update:model-value="setPolicyMode(name, $event)"
                            />
                        </BaseField>
                        <label class="ops-check ops-check-sm" :title="t('ops.policies.preBackupHint')">
                            <input v-model="policies[name].preBackup" type="checkbox" :disabled="busy" />
                            <span>{{ t("ops.policies.preBackup") }}</span>
                        </label>
                        <label class="ops-check ops-check-sm" :title="t('ops.policies.rollbackHint')">
                            <input v-model="policies[name].rollback" type="checkbox" :disabled="busy" />
                            <span>{{ t("ops.policies.rollback") }}</span>
                        </label>
                        <label class="ops-check ops-check-sm" :title="t('ops.policies.healHint')">
                            <input v-model="policies[name].heal" type="checkbox" :disabled="busy" />
                            <span>{{ t("ops.policies.heal") }}</span>
                        </label>
                    </div>
                </li>
            </ul>

            <form class="ops-policy-add" novalidate @submit.prevent="addPolicyRow">
                <BaseField
                    id="ops-policy-add-name"
                    :label="t('ops.policies.stackName')"
                    :hint="t('ops.policies.stackNameHint')"
                    :error="addError"
                >
                    <BaseInput
                        id="ops-policy-add-name"
                        v-model="addName"
                        mono
                        :placeholder="t('ops.policies.stackNamePlaceholder')"
                        :disabled="busy"
                        :invalid="Boolean(addError)"
                        autocomplete="off"
                        spellcheck="false"
                        data-cy="ops-policy-add-name"
                    />
                </BaseField>
                <BaseField :label="t('ops.policies.mode')">
                    <BaseSelect
                        :model-value="addPolicy.mode"
                        :options="modeOptions"
                        :disabled="busy"
                        :aria-label="t('ops.policies.mode')"
                        @update:model-value="setAddMode"
                    />
                </BaseField>
                <div class="ops-add-checks">
                    <label class="ops-check ops-check-sm" :title="t('ops.policies.preBackupHint')">
                        <input v-model="addPolicy.preBackup" type="checkbox" :disabled="busy" />
                        <span>{{ t("ops.policies.preBackup") }}</span>
                    </label>
                    <label class="ops-check ops-check-sm" :title="t('ops.policies.rollbackHint')">
                        <input v-model="addPolicy.rollback" type="checkbox" :disabled="busy" />
                        <span>{{ t("ops.policies.rollback") }}</span>
                    </label>
                    <label class="ops-check ops-check-sm" :title="t('ops.policies.healHint')">
                        <input v-model="addPolicy.heal" type="checkbox" :disabled="busy" />
                        <span>{{ t("ops.policies.heal") }}</span>
                    </label>
                </div>
                <BaseButton type="submit" variant="secondary" icon="plus" :disabled="busy" data-cy="ops-policy-add">
                    {{ t("ops.policies.add") }}
                </BaseButton>
            </form>

            <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-policies-action-error">
                <Icon name="alert" :size="14" />
                <span>{{ actionError }}</span>
            </p>
            <p v-if="runMessage" class="ops-run-result" role="status" data-cy="ops-policies-run-result">
                <Icon name="check" :size="14" />
                <span>{{ runMessage }}</span>
            </p>
            <div class="ops-actions">
                <BaseButton
                    type="button"
                    variant="primary"
                    icon="save"
                    :loading="saving"
                    :disabled="busy"
                    data-cy="ops-policies-save"
                    @click="save"
                >
                    {{ saving ? t("ops.actions.saving") : t("ops.policies.save") }}
                </BaseButton>
                <span class="ops-actions-hint">{{ t("ops.policies.saveHint") }}</span>
            </div>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import Icon from "../ui/Icon.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { OPS_POLICY_MODES, OPS_STACK_NAME_RE, defaultStackOpsPolicy, opsConfigToInput, runOpsTask, setOpsConfig } from "../../lib/ops";
import type { OpsConfigPublic, OpsPolicyMode, StackOpsPolicy } from "../../lib/ops";
import type { SelectOption } from "../../lib/types";
import { confirm } from "../../stores/confirm";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
}>();

const emit = defineEmits<{
    (e: "saved", config: OpsConfigPublic): void;
    (e: "ran"): void;
}>();

const { t } = useI18n();

const policies = ref<Record<string, StackOpsPolicy>>({});
const addName = ref("");
const addPolicy = ref<StackOpsPolicy>(defaultStackOpsPolicy());
const addError = ref("");
const saving = ref(false);
const running = ref(false);
const actionError = ref("");
const runMessage = ref("");

const busy = computed(() => props.disabled || saving.value);

const policyNames = computed(() => Object.keys(policies.value).sort((a, b) => a.localeCompare(b)));

const modeOptions = computed<SelectOption[]>(() =>
    OPS_POLICY_MODES.map((mode) => ({
        value: mode,
        label: t("ops.policies.mode" + mode.charAt(0).toUpperCase() + mode.slice(1)),
    })),
);

function syncPolicies(): void {
    policies.value = Object.fromEntries(Object.entries(props.config.policies).map(([name, policy]) => [name, { ...policy }]));
    addError.value = "";
    actionError.value = "";
}

watch(() => props.config, syncPolicies, { immediate: true });

function isPolicyMode(value: string): value is OpsPolicyMode {
    return value === "off" || value === "notify" || value === "update";
}

function setPolicyMode(name: string, value: string): void {
    if (!isPolicyMode(value)) {
        return;
    }
    const policy = policies.value[name];
    if (!policy) {
        return;
    }
    policy.mode = value;
}

function setAddMode(value: string): void {
    if (isPolicyMode(value)) {
        addPolicy.value.mode = value;
    }
}

function modeLabel(mode: OpsPolicyMode): string {
    if (mode === "off") {
        return t("ops.policies.modeOff");
    }
    if (mode === "notify") {
        return t("ops.policies.modeNotify");
    }
    return t("ops.policies.modeUpdate");
}

function modeTone(mode: OpsPolicyMode): "neutral" | "accent" | "ok" {
    if (mode === "notify") {
        return "accent";
    }
    if (mode === "update") {
        return "ok";
    }
    return "neutral";
}

function addPolicyRow(): void {
    if (busy.value) {
        return;
    }
    const name = addName.value.trim();
    if (!name) {
        addError.value = t("ops.errors.stackNameRequired");
        return;
    }
    if (!OPS_STACK_NAME_RE.test(name)) {
        addError.value = t("ops.errors.stackName");
        return;
    }
    if (policies.value[name]) {
        addError.value = t("ops.errors.policyExists");
        return;
    }
    policies.value = { ...policies.value, [name]: { ...addPolicy.value } };
    addName.value = "";
    addPolicy.value = defaultStackOpsPolicy();
    addError.value = "";
}

async function removePolicy(name: string): Promise<void> {
    if (busy.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.policies.removeConfirmTitle"),
        message: t("ops.policies.removeConfirmMessage", { stack: name }),
        confirmLabel: t("ops.policies.removeConfirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    const next = { ...policies.value };
    delete next[name];
    policies.value = next;
}

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

async function save(): Promise<void> {
    if (busy.value) {
        return;
    }
    saving.value = true;
    actionError.value = "";
    const input = opsConfigToInput(props.config);
    input.policies = Object.fromEntries(Object.entries(policies.value).map(([name, policy]) => [name, { ...policy }]));
    const res = await setOpsConfig(input);
    saving.value = false;
    if (!res.ok || !res.config) {
        actionError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    emit("saved", res.config);
    toastSuccess(t("ops.policies.saved"));
}

function runStatusLabel(status: string): string {
    if (status === "success" || status === "failed" || status === "running") {
        return t("ops.activity.status." + status);
    }
    return status;
}

async function runUpdateCheck(): Promise<void> {
    if (busy.value || running.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.policies.runConfirmTitle"),
        message: t("ops.policies.runConfirmMessage"),
        confirmLabel: t("ops.policies.runConfirmButton"),
    });
    if (!confirmed) {
        return;
    }
    running.value = true;
    actionError.value = "";
    runMessage.value = "";
    const res = await runOpsTask({ task: "update-check" });
    running.value = false;
    if (!res.ok) {
        actionError.value = errorText(res, "ops.errors.task");
        return;
    }
    const status = res.run ? runStatusLabel(res.run.status) : "";
    runMessage.value = status ? t("ops.policies.runStatus", { status }) : t("ops.policies.runFinished");
    emit("ran");
}
</script>

<style scoped>
.ops-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.ops-card-heading {
    min-width: 0;
}

.ops-card-title {
    margin: 0;
}

.ops-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.ops-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-hints {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin: 10px 0 12px;
    padding: 9px 11px 9px 26px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--raised);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.ops-inline-empty {
    margin: 0 0 12px;
    padding: 10px 12px;
    border: 1px dashed var(--line);
    border-radius: var(--radius-panel);
    color: var(--muted);
    font-size: 12px;
}

.ops-policy-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 0 12px;
    padding: 0;
    list-style: none;
}

.ops-policy-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.ops-policy-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-stack-name {
    font-size: 12.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.ops-policy-head > :last-child {
    margin-left: auto;
}

.ops-policy-fields {
    display: grid;
    grid-template-columns: minmax(150px, 200px) repeat(3, minmax(120px, 1fr));
    align-items: center;
    gap: 8px 14px;
}

.ops-check {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    color: var(--ink);
    font-size: 12px;
    line-height: 1.35;
    cursor: pointer;
}

.ops-check input {
    flex: none;
    accent-color: var(--accent);
}

.ops-policy-add {
    display: grid;
    grid-template-columns: minmax(180px, 1.6fr) minmax(140px, 1fr) auto;
    align-items: end;
    gap: 10px 12px;
    padding: 10px 12px;
    border: 1px dashed var(--line);
    border-radius: var(--radius-panel);
}

.ops-add-checks {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    grid-column: 1 / 3;
}

.ops-policy-add > .btn {
    grid-column: 3;
    grid-row: 1 / 2;
    justify-self: end;
}

.ops-error {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    padding: 9px 11px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.ops-run-result {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 12px 0 0;
    padding: 8px 10px;
    border: 1px solid var(--ok-line);
    border-radius: var(--radius-panel);
    background: var(--ok-soft);
    color: var(--ok);
    font-size: 12px;
}

.ops-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
}

.ops-actions-hint {
    color: var(--muted);
    font-size: 11px;
}

@media (max-width: 767px) {
    .ops-policy-fields {
        grid-template-columns: 1fr;
    }

    .ops-policy-add {
        grid-template-columns: 1fr;
    }

    .ops-add-checks {
        grid-column: 1;
    }

    .ops-policy-add > .btn {
        grid-column: 1;
        grid-row: auto;
        justify-self: stretch;
    }
}
</style>
