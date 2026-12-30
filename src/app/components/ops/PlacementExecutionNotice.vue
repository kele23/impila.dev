<template>
    <div v-if="result" class="pen pen-ok" role="status" data-cy="placement-execute-success">
        <Icon name="check" :size="15" />
        <div class="pen-body">
            <p class="pen-title">{{ t("ops.placement.executeSuccessTitle", { stack: result.stackName || "" }) }}</p>
            <p v-if="result.target" class="pen-line" data-cy="placement-execute-target">
                {{
                    t("ops.placement.executeSuccessTarget", {
                        name: result.target.name || result.target.nodeId,
                        node: result.target.nodeId,
                        rank: result.target.rank,
                        score: formatPlacementScore(result.target.score),
                    })
                }}
            </p>
            <p v-if="result.move" class="pen-line" data-cy="placement-execute-mode">
                {{ t("ops.placement.executeSuccessMove", { mode: modeLabel(result.move.mode) }) }}
            </p>
            <p v-if="result.auditRunId !== null && result.auditRunId !== undefined" class="pen-line" data-cy="placement-execute-audit">
                {{ t("ops.placement.auditRun", { id: result.auditRunId }) }}
            </p>
        </div>
    </div>
    <div v-else-if="error" class="pen pen-err" role="alert" data-cy="placement-execute-error">
        <Icon name="alert" :size="15" />
        <div class="pen-body">
            <p class="pen-title" data-cy="placement-execute-error-title">{{ t(errorTitleKey || "ops.placement.executeFailedTitle") }}</p>
            <p class="pen-line" data-cy="placement-execute-error-text">{{ error }}</p>
            <p v-if="auditRunId !== null && auditRunId !== undefined" class="pen-line" data-cy="placement-execute-error-audit">
                {{ t("ops.placement.auditRun", { id: auditRunId }) }}
            </p>
            <p v-if="rollback" class="pen-line" data-cy="placement-rollback">
                {{ t("ops.placement.rollbackLabel", { rollback: rollbackLabel(rollback) }) }}
            </p>
            <ul v-if="reasons.length > 0" class="pen-reasons" data-cy="placement-execute-reasons">
                <li v-for="reason in reasons" :key="reason.code + reason.message" class="pen-reason">
                    <BaseBadge tone="warn" mono>{{ reason.code }}</BaseBadge>
                    <span>{{ reason.message }}</span>
                </li>
            </ul>
        </div>
    </div>
</template>

<script setup lang="ts">
import BaseBadge from "../ui/BaseBadge.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import { formatPlacementScore, placementRollbackKey } from "../../lib/gateway-placement";
import type { GatewayPlacementExecuteRes, PlacementRefusalReason } from "../../lib/gateway-placement";

defineProps<{
    result: GatewayPlacementExecuteRes | null;
    error: string;
    errorTitleKey?: string;
    reasons: PlacementRefusalReason[];
    rollback: string | null;
    auditRunId?: number | null;
}>();

const { t } = useI18n();

function rollbackLabel(value: string): string {
    const key = placementRollbackKey(value);
    return key ? t(key) : value;
}

function modeLabel(mode: string | undefined): string {
    if (mode === "v2") {
        return t("ops.placement.moveMode.v2");
    }
    return t("ops.placement.moveMode.legacy");
}
</script>

<style scoped>
.pen {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    border-radius: var(--radius-panel);
    font-size: 12px;
    line-height: 1.45;
}

.pen-ok {
    border: 1px solid var(--ok-line, var(--line));
    background: var(--ok-soft, var(--surface-2));
    color: var(--ink);
}

.pen-err {
    border: 1px solid var(--err-line);
    background: var(--err-soft);
    color: var(--err);
}

.pen-body {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.pen-title {
    margin: 0;
    font-weight: 650;
}

.pen-line {
    margin: 0;
    color: var(--ink);
    font-size: 11.5px;
    overflow-wrap: anywhere;
}

.pen-err .pen-line {
    color: var(--err);
}

.pen-reasons {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 2px 0 0;
    padding: 0;
    list-style: none;
}

.pen-reason {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 6px;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--ink);
}
</style>
