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

            <div v-if="policyNames.length === 0" class="ops-inline-empty" data-cy="ops-policies-empty">
                <p>{{ t("ops.policies.emptyDescription") }}</p>
                <RouterLink to="/stacks" class="btn btn-secondary btn-sm" data-cy="ops-policies-open-stacks">
                    <Icon name="layers" :size="14" />
                    <span>{{ t("ops.policies.openStacks") }}</span>
                </RouterLink>
            </div>
            <ul v-else class="ops-policy-list">
                <li v-for="name in policyNames" :key="name" class="ops-policy-row" :data-policy="name" data-cy="ops-policy-row">
                    <div class="ops-policy-head">
                        <div class="ops-policy-id">
                            <span class="ops-stack-name mono">{{ name }}</span>
                            <BaseBadge :tone="modeTone(config.policies[name].mode)" dot>
                                {{ modeLabel(config.policies[name].mode) }}
                            </BaseBadge>
                        </div>
                        <RouterLink
                            :to="{ name: 'stack-detail', params: { name }, query: { tab: 'ops' } }"
                            class="btn btn-secondary btn-sm"
                            data-cy="ops-policy-open"
                            @click="selectEndpoint"
                        >
                            <Icon name="arrow-right" :size="14" />
                            <span>{{ t("ops.policies.openWorkspace") }}</span>
                        </RouterLink>
                    </div>
                    <ul class="ops-policy-options" :aria-label="t('ops.policies.optionsLabel', { stack: name })">
                        <li v-for="option in enabledOptions(config.policies[name])" :key="option" class="ops-policy-option">
                            <Icon name="check" :size="12" />
                            <span>{{ option }}</span>
                        </li>
                    </ul>
                </li>
            </ul>

            <p v-if="actionError" class="ops-error" role="alert" data-cy="ops-policies-action-error">
                <Icon name="alert" :size="14" />
                <span>{{ actionError }}</span>
            </p>
            <p v-if="runMessage" class="ops-run-result" role="status" data-cy="ops-policies-run-result">
                <Icon name="check" :size="14" />
                <span>{{ runMessage }}</span>
            </p>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import Icon from "../ui/Icon.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { runOpsTask } from "../../lib/ops";
import type { OpsConfigPublic, OpsPolicyMode, StackOpsPolicy } from "../../lib/ops";
import { confirm } from "../../stores/confirm";
import { setCurrentEndpoint } from "../../stores/nodes";

const props = defineProps<{
    config: OpsConfigPublic;
    disabled: boolean;
    endpoint: string;
}>();

const emit = defineEmits<{
    (e: "ran"): void;
}>();

const { t } = useI18n();

const running = ref(false);
const actionError = ref("");
const runMessage = ref("");

const busy = computed(() => props.disabled || running.value);
const policyNames = computed(() => Object.keys(props.config.policies).sort((a, b) => a.localeCompare(b)));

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

function enabledOptions(policy: StackOpsPolicy): string[] {
    const options: string[] = [];
    if (policy.preBackup) {
        options.push(t("ops.policies.preBackup"));
    }
    if (policy.rollback) {
        options.push(t("ops.policies.rollback"));
    }
    if (policy.heal) {
        options.push(t("ops.policies.heal"));
    }
    if (policy.autoSleep) {
        options.push(t("ops.policies.autoSleep"));
    }
    return options.length > 0 ? options : [t("ops.policies.optionsNone")];
}

/** Open the stack workspace on the node whose policies are shown. */
function selectEndpoint(): void {
    setCurrentEndpoint(props.endpoint);
}

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function runStatusLabel(status: string): string {
    if (status === "success" || status === "failed" || status === "running") {
        return t("ops.activity.status." + status);
    }
    return status;
}

async function runUpdateCheck(): Promise<void> {
    if (busy.value) {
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
    const res = await runOpsTask({ task: "update-check" }, props.endpoint);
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
    gap: 12px;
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

.ops-inline-empty {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin: 12px 0 0;
    padding: 12px;
    border: 1px dashed var(--line);
    border-radius: var(--radius-panel);
    color: var(--muted);
    font-size: 12px;
}

.ops-inline-empty p {
    margin: 0;
    flex: 1;
    min-width: 180px;
    line-height: 1.45;
}

.ops-policy-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 12px 0 0;
    padding: 0;
    list-style: none;
}

.ops-policy-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.ops-policy-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.ops-policy-id {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.ops-stack-name {
    font-size: 12.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.ops-policy-options {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.ops-policy-option {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
    font-size: 11.5px;
}

.ops-error {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.ops-run-result {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--ok-line);
    border-radius: var(--radius-panel);
    background: var(--ok-soft);
    color: var(--ok);
    font-size: 12px;
}
</style>
