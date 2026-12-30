<template>
    <div class="stack-placement" data-cy="stack-placement">
        <BaseCard padding="md">
            <div class="sp-head">
                <div class="sp-heading">
                    <h2 class="section-label sp-title">{{ t("ops.stack.placementTitle") }}</h2>
                    <p class="sp-desc">{{ t("ops.stack.placementDescription") }}</p>
                </div>
                <div class="sp-head-actions">
                    <RouterLink
                        :to="{ path: '/ops', query: { tab: 'placement', stack: stackName } }"
                        class="btn btn-secondary btn-sm"
                        data-cy="stack-placement-open-ops"
                    >
                        <Icon name="arrow-right" :size="14" />
                        <span>{{ t("ops.stack.placementOpenOps") }}</span>
                    </RouterLink>
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="loading"
                        :disabled="offline || loading || executing"
                        data-cy="stack-placement-refresh"
                        @click="runPreview"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>

            <p v-if="loading && !plan" class="sp-state" role="status" data-cy="stack-placement-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.placement.previewing") }}</span>
            </p>
            <div v-else-if="previewError" class="sp-error" role="alert" data-cy="stack-placement-error">
                <Icon name="alert" :size="14" />
                <span class="sp-error-text">{{ previewError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline || loading" @click="runPreview">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <template v-if="plan">
                <PlacementPlanDetails :plan="plan" />
                <div class="sp-execute-row">
                    <BaseButton
                        variant="primary"
                        icon="arrow-right"
                        :loading="executing"
                        :disabled="offline || executing || loading || !plan.executable"
                        data-cy="stack-placement-execute"
                        @click="confirmExecute"
                    >
                        {{ executing ? t("ops.placement.executing") : t("ops.placement.executeAction") }}
                    </BaseButton>
                    <span class="sp-hint">
                        {{ plan.executable ? t("ops.placement.executeHint") : t("ops.placement.executeBlockedHint") }}
                    </span>
                </div>
            </template>
            <PlacementExecutionNotice
                :result="executeResult"
                :error="executeError"
                :error-title-key="executeErrorTitleKey"
                :reasons="executeReasons"
                :rollback="executeRollback"
                :audit-run-id="executeAuditRunId"
            />
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import PlacementExecutionNotice from "../ops/PlacementExecutionNotice.vue";
import PlacementPlanDetails from "../ops/PlacementPlanDetails.vue";
import { translateMessage, useI18n } from "../../lib/i18n";
import { executeGatewayPlacement, placementErrorView, previewGatewayPlacement } from "../../lib/gateway-placement";
import type { GatewayPlacementExecuteRes, GatewayPlacementPlan, PlacementRefusalReason } from "../../lib/gateway-placement";
import { connection } from "../../lib/socket";
import { confirm } from "../../stores/confirm";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    stackName: string;
}>();

const emit = defineEmits<{
    (e: "placed"): void;
}>();

const { t } = useI18n();
const offline = computed(() => !connection.connected);

const plan = ref<GatewayPlacementPlan | null>(null);
const loading = ref(false);
const previewError = ref("");
let previewRequest = 0;

const executing = ref(false);
const executeResult = ref<GatewayPlacementExecuteRes | null>(null);
const executeError = ref("");
const executeErrorTitleKey = ref("ops.placement.executeFailedTitle");
const executeReasons = ref<PlacementRefusalReason[]>([]);
const executeRollback = ref<string | null>(null);
const executeAuditRunId = ref<number | null>(null);

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function clearPlan(): void {
    previewRequest += 1;
    loading.value = false;
    previewError.value = "";
    plan.value = null;
    executeResult.value = null;
    executeError.value = "";
    executeErrorTitleKey.value = "ops.placement.executeFailedTitle";
    executeReasons.value = [];
    executeRollback.value = null;
    executeAuditRunId.value = null;
}

async function runPreview(): Promise<void> {
    if (offline.value || props.stackName.length === 0) {
        return;
    }
    const request = ++previewRequest;
    loading.value = true;
    previewError.value = "";
    const res = await previewGatewayPlacement(props.stackName);
    if (request !== previewRequest) {
        return;
    }
    loading.value = false;
    if (!res.ok || !res.placement) {
        plan.value = null;
        previewError.value = errorText(res, "ops.placement.errors.previewFailed");
        return;
    }
    plan.value = res.placement;
}

async function confirmExecute(): Promise<void> {
    if (executing.value || loading.value || !plan.value || !plan.value.executable || !plan.value.selected) {
        return;
    }
    const target = plan.value.selected;
    const confirmed = await confirm({
        title: t("ops.placement.confirmTitle"),
        message: t("ops.placement.confirmMessage", {
            stack: props.stackName,
            target: target.name || target.nodeId,
            node: target.nodeId,
        }),
        confirmLabel: t("ops.placement.confirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    executing.value = true;
    executeResult.value = null;
    executeError.value = "";
    executeErrorTitleKey.value = "ops.placement.executeFailedTitle";
    executeReasons.value = [];
    executeRollback.value = null;
    executeAuditRunId.value = null;
    const res = await executeGatewayPlacement(props.stackName);
    executing.value = false;
    if (res.ok && res.stackName) {
        executeResult.value = res;
        plan.value = null;
        toastSuccess(t("ops.placement.executeSucceeded", { stack: props.stackName }));
        emit("placed");
        return;
    }
    const view = placementErrorView(res);
    executeError.value = res.code === "busy" ? t("ops.placement.errors.busy") : errorText(res, "ops.placement.errors.executeFailed");
    executeErrorTitleKey.value = view.titleKey;
    executeReasons.value = view.reasons;
    executeRollback.value = view.rollback;
    executeAuditRunId.value = view.auditRunId;
}

watch(
    () => props.stackName,
    () => {
        clearPlan();
        void runPreview();
    },
);

watch(
    () => connection.connected,
    (online) => {
        if (online) {
            void runPreview();
        }
    },
);

onMounted(() => {
    if (!offline.value) {
        void runPreview();
    }
});
</script>

<style scoped>
.stack-placement {
    min-width: 0;
}

.sp-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 12px;
}

.sp-heading {
    min-width: 0;
}

.sp-title {
    margin: 0;
}

.sp-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.sp-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.sp-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 8px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.sp-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 8px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.sp-error-text {
    flex: 1;
    min-width: 140px;
}

.sp-execute-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    margin: 14px 0 4px;
}

.sp-hint {
    color: var(--muted);
    font-size: 11px;
}

@media (max-width: 767px) {
    .sp-head-actions {
        width: 100%;
    }
}
</style>
