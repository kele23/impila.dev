<template>
    <BaseModal :open="open" :title="t('nodes.drain.title')" size="lg" :closable="!busy" footer-sticky @close="requestClose">
        <div class="drain-modal">
            <p class="drain-intro">{{ t("nodes.drain.description") }}</p>
            <BaseField id="drain-target" :label="t('nodes.drain.targetLabel')" :hint="t('nodes.drain.targetHint')">
                <BaseSelect
                    id="drain-target"
                    v-model="selectedTarget"
                    :options="targetOptions"
                    :disabled="busy || !hasSelectableTarget"
                    data-cy="drain-target"
                />
            </BaseField>
            <p v-if="!hasSelectableTarget" class="drain-error" role="alert">{{ t("nodes.drain.noTargets") }}</p>
            <label v-if="canKeepSource" class="drain-check">
                <input v-model="keepSource" type="checkbox" :disabled="busy" data-cy="drain-keep-source" />
                <span class="drain-check-text">
                    <span class="drain-check-label">{{ t("nodes.drain.keepSourceLabel") }}</span>
                    <span class="drain-check-hint">{{ t("nodes.drain.keepSourceHint") }}</span>
                </span>
            </label>
            <div class="drain-warning" role="note">
                <Icon name="alert" :size="15" />
                <div class="drain-warning-text">
                    <p>{{ t("nodes.drain.warningMove") }}</p>
                    <p>{{ targetSupportsMoveV2 ? t("nodes.drain.warningV2") : t("nodes.drain.warningLegacy") }}</p>
                    <p v-if="hasTarget" data-cy="drain-gateway-note">{{ t("nodes.drain.gatewayAwareNote") }}</p>
                </div>
            </div>
            <p v-if="busy" class="drain-busy" role="status" data-cy="drain-busy">
                <BaseSpinner size="sm" />
                <span>{{ busyKind === "dryRun" ? t("nodes.drain.dryRunBusy") : t("nodes.drain.runBusy") }}</span>
            </p>
            <p v-if="busy && progressText" class="drain-progress" role="status" data-cy="drain-progress">{{ progressText }}</p>
            <p v-if="busy" class="drain-busy-hint">{{ t("nodes.drain.busyHint") }}</p>
            <p v-if="error" class="drain-error" role="alert" data-cy="drain-error">{{ error }}</p>
            <p v-if="dryRunErrored" class="drain-error-hint" role="note" data-cy="drain-dry-run-hint">
                {{ t("nodes.drain.portConflicts.dryRunFailedHint") }}
            </p>
            <div v-if="dryRunStale" class="drain-pending" role="status" data-cy="drain-remap-pending">
                <Icon name="alert" :size="14" />
                <span class="drain-pending-text">{{ t("nodes.drain.portConflicts.pendingChanges") }}</span>
                <BaseButton
                    size="sm"
                    variant="secondary"
                    icon="rotate"
                    :disabled="busy || !hasTarget"
                    data-cy="drain-recheck"
                    @click="runDryRun"
                >
                    {{ t("nodes.drain.portConflicts.recheck") }}
                </BaseButton>
            </div>
            <section v-if="result" class="drain-result" aria-live="polite" data-cy="drain-result">
                <h3 class="drain-section-title">
                    {{ result.dryRun ? t("nodes.drain.resultDryRunTitle") : t("nodes.drain.resultRunTitle") }}
                </h3>
                <p class="drain-summary" data-cy="drain-summary">{{ resultSummary }}</p>
                <p v-if="result.stopped" class="drain-stopped" role="status" data-cy="drain-stopped">{{ t("nodes.drain.stopped") }}</p>
                <p v-if="resultStacks.length === 0" class="drain-empty">{{ t("nodes.drain.empty") }}</p>
                <ul v-else class="drain-list">
                    <li v-for="(stack, stackIndex) in resultStacks" :key="stack.stackName" class="drain-row" data-cy="drain-stack">
                        <div class="drain-row-top">
                            <span class="drain-row-name mono">{{ stack.stackName }}</span>
                            <span class="drain-row-badges">
                                <BaseBadge :tone="statusTone(stack.status)">{{ statusLabel(stack.status) }}</BaseBadge>
                                <BaseBadge v-if="stack.mode" tone="neutral" mono>{{ modeLabel(stack.mode) }}</BaseBadge>
                            </span>
                        </div>
                        <p v-if="stack.reason" class="drain-row-reason">{{ stack.reason }}</p>
                        <div v-if="stack.conflicts && stack.conflicts.length > 0" class="drain-conflicts" data-cy="drain-stack-conflicts">
                            <div class="drain-conflicts-head">
                                <h4 class="drain-conflicts-title">{{ t("nodes.drain.portConflicts.title") }}</h4>
                                <BaseBadge :tone="stackHasActiveConflict(stack) ? 'err' : 'warn'">
                                    {{ t("nodes.drain.portConflicts.count", stack.conflicts.length) }}
                                </BaseBadge>
                            </div>
                            <ul class="drain-conflict-list">
                                <li
                                    v-for="(conflict, conflictIndex) in visibleStackConflicts(stack)"
                                    :key="portConflictKey(conflict)"
                                    class="drain-conflict"
                                    :class="{ 'is-active': isConflictActive(conflict) }"
                                    data-cy="drain-conflict"
                                >
                                    <div class="drain-conflict-head">
                                        <span class="drain-conflict-binding mono">
                                            {{ conflict.service }} · {{ conflict.hostPort }}/{{ conflict.protocol }}
                                        </span>
                                        <BaseBadge :tone="isConflictActive(conflict) ? 'err' : 'warn'">
                                            {{
                                                isConflictActive(conflict)
                                                    ? t("nodes.drain.portConflicts.active")
                                                    : t("nodes.drain.portConflicts.declared")
                                            }}
                                        </BaseBadge>
                                    </div>
                                    <ul class="drain-conflict-targets">
                                        <li
                                            v-for="target in conflict.conflicts"
                                            :key="
                                                target.stackName +
                                                '-' +
                                                target.service +
                                                '-' +
                                                target.hostPort +
                                                '-' +
                                                (target.hostIp ?? 'any')
                                            "
                                            class="drain-conflict-target"
                                        >
                                            <span class="drain-conflict-target-text">
                                                {{
                                                    t("nodes.drain.portConflicts.target", {
                                                        stack: target.stackName,
                                                        service: target.service,
                                                        hostPort: target.hostPort,
                                                    })
                                                }}
                                            </span>
                                            <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                                {{
                                                    target.running
                                                        ? t("nodes.drain.portConflicts.running")
                                                        : t("nodes.drain.portConflicts.stopped")
                                                }}
                                            </BaseBadge>
                                        </li>
                                    </ul>
                                    <BaseField
                                        v-if="isDryRunResult"
                                        :id="remapFieldId(stackIndex, conflictIndex)"
                                        :label="t('nodes.drain.portConflicts.remapLabel', { service: conflict.service })"
                                        :required="isConflictActive(conflict)"
                                        :hint="remapHint(conflict)"
                                        :error="remapErrorText(stack.stackName, conflict)"
                                    >
                                        <div class="drain-remap">
                                            <BaseInput
                                                :id="remapFieldId(stackIndex, conflictIndex)"
                                                :model-value="remapValueFor(stack.stackName, conflict)"
                                                :placeholder="conflict.suggestedPort || t('nodes.drain.portConflicts.remapPlaceholder')"
                                                :invalid="remapInvalid(stack.stackName, conflict)"
                                                :required="isConflictActive(conflict)"
                                                :disabled="busy"
                                                autocomplete="off"
                                                spellcheck="false"
                                                mono
                                                :data-cy="'drain-remap-input-' + stackIndex + '-' + conflictIndex"
                                                @update:model-value="setRemapValue(stack.stackName, conflict, $event)"
                                                @blur="markRemapTouched(drainRemapKey(stack.stackName, conflict))"
                                            />
                                            <BaseButton
                                                v-if="conflict.suggestedPort"
                                                size="sm"
                                                variant="secondary"
                                                :disabled="busy || suggestionApplied(stack.stackName, conflict)"
                                                :data-cy="'drain-remap-suggest-' + stackIndex + '-' + conflictIndex"
                                                @click="applySuggestion(stack.stackName, conflict)"
                                            >
                                                {{
                                                    t("nodes.drain.portConflicts.useSuggestion", {
                                                        port: conflict.suggestedPort,
                                                    })
                                                }}
                                            </BaseButton>
                                        </div>
                                        <p v-if="conflict.suggestedPort" class="drain-remap-suggested">
                                            {{ t("nodes.drain.portConflicts.suggested", { port: conflict.suggestedPort }) }}
                                        </p>
                                    </BaseField>
                                </li>
                            </ul>
                            <BaseButton
                                v-if="hasMoreStackConflicts(stack)"
                                variant="ghost"
                                size="sm"
                                class="drain-conflicts-toggle"
                                :icon="isStackExpanded(stack.stackName) ? 'chevron-down' : 'chevron-right'"
                                :aria-expanded="isStackExpanded(stack.stackName) ? 'true' : 'false'"
                                data-cy="drain-conflicts-toggle"
                                @click="toggleStackConflicts(stack.stackName)"
                            >
                                {{
                                    isStackExpanded(stack.stackName)
                                        ? t("nodes.drain.portConflicts.showFewer")
                                        : t("nodes.drain.portConflicts.showMore", {
                                              count: hiddenConflictCount(stack),
                                          })
                                }}
                            </BaseButton>
                        </div>
                        <div
                            v-if="isDryRunResult && plannedRemapsForStack(stack).length > 0"
                            class="drain-planned-remaps"
                            data-cy="drain-planned-remaps"
                        >
                            <div class="drain-warnings-title">{{ t("nodes.drain.portConflicts.plannedRemapsTitle") }}</div>
                            <ul class="drain-planned-remap-list">
                                <li
                                    v-for="(row, remapIndex) in plannedRemapsForStack(stack)"
                                    :key="row.key"
                                    class="drain-planned-remap-row"
                                    data-cy="drain-planned-remap-row"
                                >
                                    <div class="drain-planned-remap-main">
                                        <span class="drain-planned-remap mono">
                                            {{
                                                t("nodes.drain.portConflicts.plannedRemapLine", {
                                                    service: row.descriptor.service,
                                                    hostPort: row.descriptor.hostPort,
                                                    protocol: row.descriptor.protocol,
                                                    newHostPort: row.newHostPort || "—",
                                                })
                                            }}
                                        </span>
                                        <span class="drain-planned-remap-actions">
                                            <BaseButton
                                                size="sm"
                                                variant="ghost"
                                                :disabled="busy"
                                                :aria-expanded="editingPlannedKey === row.key ? 'true' : 'false'"
                                                data-cy="drain-planned-remap-edit"
                                                @click="togglePlannedRemapEdit(row.key)"
                                            >
                                                {{
                                                    editingPlannedKey === row.key
                                                        ? t("nodes.drain.portConflicts.closeEdit")
                                                        : t("nodes.drain.portConflicts.editRemap")
                                                }}
                                            </BaseButton>
                                            <BaseButton
                                                size="sm"
                                                variant="ghost"
                                                :disabled="busy"
                                                data-cy="drain-planned-remap-remove"
                                                @click="removePlannedRemap(row.key)"
                                            >
                                                {{ t("nodes.drain.portConflicts.removeRemap") }}
                                            </BaseButton>
                                        </span>
                                    </div>
                                    <BaseField
                                        v-if="editingPlannedKey === row.key"
                                        :id="plannedRemapFieldId(stackIndex, remapIndex)"
                                        :label="t('nodes.drain.portConflicts.remapLabel', { service: row.descriptor.service })"
                                        :hint="t('nodes.drain.portConflicts.remapHintEditing')"
                                        :error="plannedRemapErrorText(row.key, row.descriptor.hostPort)"
                                    >
                                        <div class="drain-remap">
                                            <BaseInput
                                                :id="plannedRemapFieldId(stackIndex, remapIndex)"
                                                :model-value="plannedRemapValue(row.key)"
                                                :placeholder="row.suggestedPort || t('nodes.drain.portConflicts.remapPlaceholder')"
                                                :invalid="plannedRemapErrorText(row.key, row.descriptor.hostPort) !== ''"
                                                :disabled="busy"
                                                autocomplete="off"
                                                spellcheck="false"
                                                mono
                                                data-cy="drain-planned-remap-input"
                                                @update:model-value="setPlannedRemapValue(row.key, $event)"
                                                @blur="markRemapTouched(row.key)"
                                            />
                                        </div>
                                        <p v-if="row.suggestedPort" class="drain-remap-suggested">
                                            {{ t("nodes.drain.portConflicts.suggested", { port: row.suggestedPort }) }}
                                        </p>
                                    </BaseField>
                                    <p
                                        v-else-if="plannedRemapErrorText(row.key, row.descriptor.hostPort)"
                                        class="drain-planned-remap-error"
                                        role="alert"
                                    >
                                        {{ plannedRemapErrorText(row.key, row.descriptor.hostPort) }}
                                    </p>
                                </li>
                            </ul>
                        </div>
                        <div
                            v-if="stack.warnings && stack.warnings.length > 0"
                            class="drain-warnings"
                            role="note"
                            :aria-label="t('nodes.drain.portConflicts.warningsTitle')"
                            data-cy="drain-stack-warnings"
                        >
                            <div class="drain-warnings-title">{{ t("nodes.drain.portConflicts.warningsTitle") }}</div>
                            <ul class="drain-warning-list">
                                <li v-for="(warning, index) in stack.warnings" :key="index" class="drain-warning">
                                    <Icon name="alert" :size="12" />
                                    <span>
                                        {{ warningText(warning) }}
                                    </span>
                                </li>
                            </ul>
                        </div>
                        <div
                            v-if="stack.ingressConflicts && stack.ingressConflicts.length > 0"
                            class="drain-ingress"
                            role="note"
                            :aria-label="t('nodes.drain.portConflicts.ingressTitle')"
                            data-cy="drain-stack-ingress-conflicts"
                        >
                            <div class="drain-ingress-head">
                                <div class="drain-conflicts-title drain-ingress-title">
                                    <Icon name="link" :size="12" />
                                    <span>{{ t("nodes.drain.portConflicts.ingressTitle") }}</span>
                                </div>
                                <BaseBadge tone="warn">
                                    {{ t("nodes.drain.portConflicts.ingressCount", stack.ingressConflicts.length) }}
                                </BaseBadge>
                            </div>
                            <ul class="drain-ingress-list">
                                <li
                                    v-for="conflict in stack.ingressConflicts"
                                    :key="
                                        (conflict.nodeId ?? '') +
                                        '-' +
                                        (conflict.stackName ?? '') +
                                        '-' +
                                        conflict.service +
                                        '-' +
                                        conflict.host +
                                        '-' +
                                        conflict.source
                                    "
                                    class="drain-ingress-row"
                                    data-cy="drain-ingress-conflict"
                                >
                                    <div class="drain-conflict-head">
                                        <span class="drain-conflict-binding mono"> {{ conflict.service }} · {{ conflict.host }} </span>
                                        <BaseBadge tone="warn" mono>{{ conflict.source }}</BaseBadge>
                                    </div>
                                    <ul class="drain-conflict-targets">
                                        <li
                                            v-for="target in conflict.conflicts"
                                            :key="(target.nodeId ?? '') + '-' + target.stackName + '-' + target.service + '-' + target.host"
                                            class="drain-conflict-target"
                                        >
                                            <span class="drain-conflict-target-text">
                                                {{
                                                    t("nodes.drain.portConflicts.ingressTarget", {
                                                        stack: target.stackName || "—",
                                                        service: target.service,
                                                        host: target.host,
                                                    })
                                                }}
                                            </span>
                                            <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                                {{
                                                    target.running
                                                        ? t("nodes.drain.portConflicts.running")
                                                        : t("nodes.drain.portConflicts.stopped")
                                                }}
                                            </BaseBadge>
                                        </li>
                                    </ul>
                                </li>
                            </ul>
                        </div>
                    </li>
                </ul>
            </section>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="busy" data-cy="drain-cancel" @click="requestClose">
                {{ t("cancel") }}
            </BaseButton>
            <BaseButton
                variant="secondary"
                :loading="busyKind === 'dryRun'"
                :disabled="busy || !hasTarget"
                data-cy="drain-dry-run"
                @click="runDryRun"
            >
                {{ t("nodes.drain.dryRunAction") }}
            </BaseButton>
            <BaseButton
                variant="primary"
                :loading="busyKind === 'run'"
                :disabled="busy || !hasTarget || drainConfirmBlocked"
                data-cy="drain-run"
                @click="confirmAndRun"
            >
                {{ t("nodes.drain.runAction") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { confirm } from "../../stores/confirm";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import { drainNode } from "../../lib/node-drain";
import {
    buildDrainPortRemaps,
    drainRemapDescriptor,
    drainRemapKey,
    hasActivePortConflict,
    isConflictActive,
    plannedDrainRemaps,
    portConflictKey,
    portInventoryWarningLine,
} from "../../lib/ports";
import { onAgentEvent } from "../../lib/socket";
import {
    MOVE_PROGRESS_EVENT,
    defaultMoveTarget,
    isMoveProgressForStack,
    moveProgressLabel,
    moveTargetOptions,
    peerSupportsMoveV2,
} from "../../lib/stack-move";
import { endpoints } from "../../stores/nodes";
import { requestStackList } from "../../stores/stacks";
import type { DrainRemapDescriptor, DrainRemapError, PortConflict, PortInventoryWarning } from "../../lib/ports";
import type { MoveProgress, MoveProgressPayload } from "../../lib/stack-move";
import type { DrainNodeRes, DrainStackResult, DrainStackStatus } from "../../lib/types";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();
const { t } = useI18n();

type BusyKind = "" | "dryRun" | "run";

interface PlannedRemapRow {
    key: string;
    descriptor: DrainRemapDescriptor;
    value: string;
    newHostPort: string;
    suggestedPort?: string;
}

const busyKind = ref<BusyKind>("");
const busy = computed(() => busyKind.value !== "");
const error = ref("");
const result = ref<DrainNodeRes | null>(null);
const selectedTarget = ref("");
const keepSource = ref(false);
const activeProgress = ref<MoveProgress | null>(null);
const expandedConflictStacks = ref<Record<string, boolean>>({});
const CONFLICT_PREVIEW_LIMIT = 3;
const remapFieldPrefix = useId();
const remapInputs = ref<Record<string, string>>({});
const remapTouched = ref<Record<string, boolean>>({});
const remapRegistry = ref<Record<string, DrainRemapDescriptor>>({});
const dryRunStale = ref(false);
const dryRunErrored = ref(false);
const editingPlannedKey = ref("");

const localLabel = computed(() => t("appShell.nodes.local"));
const targetOptions = computed(() => moveTargetOptions(endpoints.value, "", localLabel.value));
const hasSelectableTarget = computed(() => targetOptions.value.some((option) => !option.disabled));
const hasTarget = computed(() => targetOptions.value.some((option) => !option.disabled && option.value === selectedTarget.value));
const selectedTargetNode = computed(() => endpoints.value.find((node) => node.endpoint === selectedTarget.value));
const targetSupportsMoveV2 = computed(
    () => selectedTargetNode.value !== undefined && !selectedTargetNode.value.isLocal && peerSupportsMoveV2(selectedTargetNode.value),
);
const canKeepSource = computed(() => targetSupportsMoveV2.value);
const resultStacks = computed<DrainStackResult[]>(() => result.value?.stacks ?? []);
const progressText = computed(() => {
    const progress = activeProgress.value;
    if (!progress) {
        return "";
    }
    return progress.stackName + " · " + moveProgressLabel(progress, (key) => translate(key));
});
const resultSummary = computed(() => {
    const res = result.value;
    if (!res) {
        return "";
    }
    const stacks = res.stacks ?? [];
    if (res.dryRun === true) {
        const planned = stacks.filter((stack) => stack.status === "planned").length;
        const failed = stacks.filter((stack) => stack.status === "failed").length;
        return t("nodes.drain.dryRunSummary", { total: stacks.length, planned, failed });
    }
    return t("nodes.drain.runSummary", { moved: res.moved ?? 0, failed: res.failed ?? 0 });
});
const isDryRunResult = computed(() => result.value?.dryRun === true);
const drainRemapBuild = computed(() => buildDrainPortRemaps(Object.values(remapRegistry.value), remapInputs.value));
const dryRunHasActiveConflict = computed(
    () => isDryRunResult.value && resultStacks.value.some((stack) => hasActivePortConflict(stack.conflicts)),
);
const drainConfirmBlocked = computed(
    () =>
        busyKind.value === "dryRun" ||
        dryRunErrored.value ||
        dryRunStale.value ||
        dryRunHasActiveConflict.value ||
        !drainRemapBuild.value.valid,
);

function statusTone(status: DrainStackStatus): "ok" | "err" | "neutral" {
    if (status === "moved") {
        return "ok";
    }
    if (status === "failed") {
        return "err";
    }
    return "neutral";
}

function statusLabel(status: DrainStackStatus): string {
    return t("nodes.drain.status." + status);
}

function modeLabel(mode: "v2" | "legacy"): string {
    return t("nodes.drain.mode." + mode);
}

function stackHasActiveConflict(stack: DrainStackResult): boolean {
    return hasActivePortConflict(stack.conflicts);
}

function isStackExpanded(stackName: string): boolean {
    return expandedConflictStacks.value[stackName] === true;
}

function visibleStackConflicts(stack: DrainStackResult): PortConflict[] {
    const conflicts = stack.conflicts ?? [];
    return isStackExpanded(stack.stackName) ? conflicts : conflicts.slice(0, CONFLICT_PREVIEW_LIMIT);
}

function hasMoreStackConflicts(stack: DrainStackResult): boolean {
    return (stack.conflicts?.length ?? 0) > CONFLICT_PREVIEW_LIMIT;
}

function hiddenConflictCount(stack: DrainStackResult): number {
    return Math.max(0, (stack.conflicts?.length ?? 0) - CONFLICT_PREVIEW_LIMIT);
}

function toggleStackConflicts(stackName: string): void {
    expandedConflictStacks.value = { ...expandedConflictStacks.value, [stackName]: !isStackExpanded(stackName) };
}

function clearRemapState(): void {
    remapInputs.value = {};
    remapTouched.value = {};
    remapRegistry.value = {};
    dryRunStale.value = false;
    dryRunErrored.value = false;
    editingPlannedKey.value = "";
}

function registerDryRunConflicts(res: DrainNodeRes): void {
    const stackNames = new Set<string>();
    for (const stack of res.stacks ?? []) {
        stackNames.add(stack.stackName);
    }
    const nextRegistry: Record<string, DrainRemapDescriptor> = {};
    const nextInputs: Record<string, string> = {};
    const nextTouched: Record<string, boolean> = {};
    for (const [key, descriptor] of Object.entries(remapRegistry.value)) {
        if (!stackNames.has(descriptor.stackName)) {
            continue;
        }
        nextRegistry[key] = descriptor;
        if (remapInputs.value[key] !== undefined) {
            nextInputs[key] = remapInputs.value[key];
        }
        if (remapTouched.value[key]) {
            nextTouched[key] = true;
        }
    }
    for (const stack of res.stacks ?? []) {
        for (const conflict of stack.conflicts ?? []) {
            const key = drainRemapKey(stack.stackName, conflict);
            const existing = nextRegistry[key];
            const descriptor = drainRemapDescriptor(stack.stackName, conflict);
            if (!descriptor.suggestedPort && existing?.suggestedPort) {
                descriptor.suggestedPort = existing.suggestedPort;
            }
            nextRegistry[key] = descriptor;
        }
    }
    remapRegistry.value = nextRegistry;
    remapInputs.value = nextInputs;
    remapTouched.value = nextTouched;
}

function remapFieldId(stackIndex: number, conflictIndex: number): string {
    return remapFieldPrefix + "-remap-" + stackIndex + "-" + conflictIndex;
}

function remapValueFor(stackName: string, conflict: PortConflict): string {
    return remapInputs.value[drainRemapKey(stackName, conflict)] ?? "";
}

function markRemapTouched(key: string): void {
    if (remapTouched.value[key]) {
        return;
    }
    remapTouched.value = { ...remapTouched.value, [key]: true };
}

function setRemapValue(stackName: string, conflict: PortConflict, value: string): void {
    const key = drainRemapKey(stackName, conflict);
    remapInputs.value = { ...remapInputs.value, [key]: value };
    markRemapTouched(key);
    dryRunStale.value = true;
}

function applySuggestion(stackName: string, conflict: PortConflict): void {
    if (conflict.suggestedPort) {
        setRemapValue(stackName, conflict, conflict.suggestedPort);
    }
}

function suggestionApplied(stackName: string, conflict: PortConflict): boolean {
    const suggested = conflict.suggestedPort;
    if (!suggested) {
        return false;
    }
    return remapValueFor(stackName, conflict).trim() === suggested.trim();
}

function remapErrorCode(stackName: string, conflict: PortConflict): DrainRemapError {
    return drainRemapBuild.value.errors[drainRemapKey(stackName, conflict)] ?? "";
}

/** Suppress the required error until the field is touched; the hint already explains the requirement. */
function remapDisplayErrorCode(stackName: string, conflict: PortConflict): DrainRemapError {
    const key = drainRemapKey(stackName, conflict);
    const code = remapErrorCode(stackName, conflict);
    if (code === "" || (code === "required" && !remapTouched.value[key])) {
        return "";
    }
    return code;
}

function remapInvalid(stackName: string, conflict: PortConflict): boolean {
    return remapDisplayErrorCode(stackName, conflict) !== "";
}

function remapErrorText(stackName: string, conflict: PortConflict): string {
    const code = remapDisplayErrorCode(stackName, conflict);
    return code !== "" ? t("nodes.drain.portConflicts.remapErrors." + code, { hostPort: conflict.hostPort }) : "";
}

function remapHint(conflict: PortConflict): string {
    return isConflictActive(conflict)
        ? t("nodes.drain.portConflicts.remapHintRequired")
        : t("nodes.drain.portConflicts.remapHintOptional", { hostPort: conflict.hostPort });
}

/** Planned remaps for a stack whose conflicts are no longer reported by the latest dry-run. */
function plannedRemapsForStack(stack: DrainStackResult): PlannedRemapRow[] {
    const currentKeys = new Set((stack.conflicts ?? []).map((conflict) => drainRemapKey(stack.stackName, conflict)));
    const baseRows = plannedDrainRemaps(remapRegistry.value, stack.stackName, currentKeys, remapInputs.value);
    const entries = drainRemapBuild.value.portRemaps[stack.stackName] ?? [];
    return baseRows.map((base) => {
        const entry = entries.find((item) => {
            return (
                drainRemapKey(stack.stackName, {
                    service: item.service,
                    protocol: item.protocol ?? "tcp",
                    hostPort: item.hostPort,
                }) === base.key
            );
        });
        const row: PlannedRemapRow = {
            key: base.key,
            descriptor: base.descriptor,
            value: base.value,
            newHostPort: entry?.newHostPort ?? base.value.trim(),
        };
        if (base.descriptor.suggestedPort) {
            row.suggestedPort = base.descriptor.suggestedPort;
        }
        return row;
    });
}

function plannedRemapFieldId(stackIndex: number, remapIndex: number): string {
    return remapFieldPrefix + "-planned-" + stackIndex + "-" + remapIndex;
}

function plannedRemapValue(key: string): string {
    return remapInputs.value[key] ?? "";
}

function setPlannedRemapValue(key: string, value: string): void {
    const previous = remapInputs.value[key] ?? "";
    remapInputs.value = { ...remapInputs.value, [key]: value };
    markRemapTouched(key);
    if (previous !== value) {
        dryRunStale.value = true;
    }
}

function plannedRemapErrorText(key: string, hostPort: string): string {
    const code = drainRemapBuild.value.errors[key] ?? "";
    if (code === "" || (code === "required" && !remapTouched.value[key])) {
        return "";
    }
    return t("nodes.drain.portConflicts.remapErrors." + code, { hostPort });
}

function togglePlannedRemapEdit(key: string): void {
    if (editingPlannedKey.value === key) {
        editingPlannedKey.value = "";
        return;
    }
    editingPlannedKey.value = key;
}

function removePlannedRemap(key: string): void {
    const nextInputs = { ...remapInputs.value };
    delete nextInputs[key];
    const nextTouched = { ...remapTouched.value };
    delete nextTouched[key];
    const nextRegistry = { ...remapRegistry.value };
    delete nextRegistry[key];
    remapInputs.value = nextInputs;
    remapTouched.value = nextTouched;
    remapRegistry.value = nextRegistry;
    if (editingPlannedKey.value === key) {
        editingPlannedKey.value = "";
    }
    dryRunStale.value = true;
}

function errorText(res: DrainNodeRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate("nodes.drain.errors.failed");
}

function warningText(warning: PortInventoryWarning): string {
    return portInventoryWarningLine(warning, (stack, message) => t("nodes.drain.portConflicts.warningLine", { stack, message }));
}

let offMoveProgress: (() => void) | undefined;

function subscribeMoveProgress(): void {
    if (offMoveProgress) {
        return;
    }
    offMoveProgress = onAgentEvent(MOVE_PROGRESS_EVENT, onMoveProgress);
}

function unsubscribeMoveProgress(): void {
    offMoveProgress?.();
    offMoveProgress = undefined;
}

function onMoveProgress(raw: unknown): void {
    if (!raw || typeof raw !== "object" || !props.open || busyKind.value !== "run") {
        return;
    }
    const payload = raw as MoveProgressPayload;
    const progress = payload.progress;
    if (!progress || !isMoveProgressForStack(payload, progress.stackName, "")) {
        return;
    }
    activeProgress.value = progress;
}

async function execute(dryRun: boolean): Promise<void> {
    if (busy.value || !hasTarget.value) {
        return;
    }
    const target = selectedTarget.value;
    const keep = targetSupportsMoveV2.value && keepSource.value;
    const portRemaps = drainRemapBuild.value.portRemaps;
    const hasRemaps = Object.keys(portRemaps).length > 0;
    error.value = "";
    if (!dryRun) {
        result.value = null;
    }
    activeProgress.value = null;
    expandedConflictStacks.value = {};
    if (dryRun) {
        dryRunErrored.value = false;
    }
    busyKind.value = dryRun ? "dryRun" : "run";
    try {
        const res = await drainNode({
            target,
            dryRun,
            ...(keep ? { keepSource: true } : {}),
            ...(hasRemaps ? { portRemaps } : {}),
        });
        if (Array.isArray(res.stacks) && res.stacks.length > 0) {
            if (dryRun) {
                registerDryRunConflicts(res);
            }
            result.value = res;
        } else if (dryRun && !res.ok) {
            result.value = null;
        }
        if (!res.ok) {
            if (dryRun) {
                dryRunErrored.value = true;
            }
            error.value = errorText(res);
            return;
        }
        if (dryRun) {
            dryRunErrored.value = false;
            dryRunStale.value = false;
            editingPlannedKey.value = "";
            registerDryRunConflicts(res);
        }
        result.value = res;
        if (!dryRun) {
            await Promise.all([requestStackList("", { silent: true }), requestStackList(target, { silent: true })]).catch(() => {});
        }
    } finally {
        busyKind.value = "";
        activeProgress.value = null;
    }
}

async function runDryRun(): Promise<void> {
    await execute(true);
}

async function confirmAndRun(): Promise<void> {
    if (busy.value || !hasTarget.value || drainConfirmBlocked.value) {
        return;
    }
    const target = selectedTarget.value;
    const targetName = selectedTargetNode.value?.name || target;
    const keep = targetSupportsMoveV2.value && keepSource.value;
    const confirmed = await confirm({
        title: t("nodes.drain.confirmTitle"),
        message: t(keep ? "nodes.drain.confirmMessageClone" : "nodes.drain.confirmMessage", { target: targetName }),
        confirmLabel: t("nodes.drain.confirmAction"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    await execute(false);
}

function requestClose(): void {
    if (busy.value) {
        return;
    }
    error.value = "";
    emit("close");
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            error.value = "";
            result.value = null;
            activeProgress.value = null;
            expandedConflictStacks.value = {};
            keepSource.value = false;
            clearRemapState();
            selectedTarget.value = defaultMoveTarget(targetOptions.value) ?? "";
            subscribeMoveProgress();
        } else {
            unsubscribeMoveProgress();
            activeProgress.value = null;
            clearRemapState();
        }
    },
    { immediate: true },
);

watch(targetOptions, (options) => {
    if (!props.open || busy.value) {
        return;
    }
    if (!options.some((option) => !option.disabled && option.value === selectedTarget.value)) {
        selectedTarget.value = defaultMoveTarget(options) ?? "";
    }
});

watch(selectedTarget, () => {
    if (!busy.value) {
        result.value = null;
        error.value = "";
        activeProgress.value = null;
        expandedConflictStacks.value = {};
        clearRemapState();
    }
});

watch(targetSupportsMoveV2, (supports) => {
    if (!supports) {
        keepSource.value = false;
    }
});

onBeforeUnmount(unsubscribeMoveProgress);
</script>

<style scoped>
.drain-modal {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.drain-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.drain-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-warning :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.drain-warning-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.drain-warning-text p {
    margin: 0;
}

.drain-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    user-select: none;
}

.drain-check input {
    flex: none;
    margin-top: 2px;
    cursor: pointer;
}

.drain-check input:disabled {
    cursor: default;
}

.drain-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.drain-check-label {
    color: var(--ink);
    font-size: 12.5px;
}

.drain-check-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-error {
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.drain-busy {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--ink);
    font-size: 12px;
}

.drain-progress {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    line-height: 1.45;
}

.drain-busy-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-result {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.drain-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.drain-summary {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-stopped {
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-empty {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.drain-row-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
}

.drain-row-name {
    color: var(--ink);
    font-size: 12.5px;
    overflow-wrap: anywhere;
}

.drain-row-badges {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
}

.drain-row-reason {
    margin: 0;
    padding-left: 8px;
    border-left: 2px solid var(--line);
    color: var(--ink);
    font-size: 11.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.drain-conflicts {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
}

.drain-conflicts-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.drain-conflicts-title {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
}

.drain-conflict-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-conflict {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-left: 3px solid var(--warn);
    border-radius: var(--radius-control);
    background: var(--field);
}

.drain-conflict.is-active {
    border-color: var(--err-line);
    border-left-color: var(--err);
    background: var(--err-soft);
}

.drain-conflict-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.drain-conflict-binding {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--ink);
    font-size: 12px;
    font-weight: 550;
    overflow-wrap: anywhere;
}

.drain-conflict-targets {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-conflict-target {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-conflict-target-text {
    min-width: 0;
    overflow-wrap: anywhere;
}

.drain-conflicts-toggle {
    align-self: flex-start;
}

.drain-remap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.drain-remap > :first-child {
    flex: 1 1 150px;
    min-width: 0;
}

.drain-remap > :not(:first-child) {
    flex: none;
}

.drain-remap-suggested {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.drain-pending {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.drain-pending :deep(.icon) {
    flex: none;
}

.drain-pending-text {
    flex: 1;
    min-width: 140px;
    overflow-wrap: anywhere;
}

.drain-error-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.drain-planned-remaps {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.drain-planned-remap-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-planned-remap-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.drain-planned-remap-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.drain-planned-remap-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-wrap: wrap;
    flex: none;
}

.drain-planned-remap {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.drain-planned-remap-error {
    margin: 0;
    color: var(--err);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.drain-ingress {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
}

.drain-ingress-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.drain-ingress-title {
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--warn);
    font-size: 11.5px;
}

.drain-ingress-title :deep(.icon) {
    flex: none;
}

.drain-ingress-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-ingress-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--field);
}

.drain-warnings {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.drain-warnings-title {
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.drain-warning-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--warn);
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.drain-warning :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

@media (max-width: 480px) {
    .drain-row-top {
        flex-direction: column;
    }

    .drain-row-badges {
        align-self: flex-start;
        justify-content: flex-start;
    }
}
</style>
