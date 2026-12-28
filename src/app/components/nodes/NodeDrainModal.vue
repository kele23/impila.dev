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
                </div>
            </div>
            <p v-if="busy" class="drain-busy" role="status" data-cy="drain-busy">
                <BaseSpinner size="sm" />
                <span>{{ busyKind === "dryRun" ? t("nodes.drain.dryRunBusy") : t("nodes.drain.runBusy") }}</span>
            </p>
            <p v-if="busy && progressText" class="drain-progress" role="status" data-cy="drain-progress">{{ progressText }}</p>
            <p v-if="busy" class="drain-busy-hint">{{ t("nodes.drain.busyHint") }}</p>
            <p v-if="error" class="drain-error" role="alert" data-cy="drain-error">{{ error }}</p>
            <section v-if="result" class="drain-result" aria-live="polite" data-cy="drain-result">
                <h3 class="drain-section-title">
                    {{ result.dryRun ? t("nodes.drain.resultDryRunTitle") : t("nodes.drain.resultRunTitle") }}
                </h3>
                <p class="drain-summary" data-cy="drain-summary">{{ resultSummary }}</p>
                <p v-if="result.stopped" class="drain-stopped" role="status" data-cy="drain-stopped">{{ t("nodes.drain.stopped") }}</p>
                <p v-if="resultStacks.length === 0" class="drain-empty">{{ t("nodes.drain.empty") }}</p>
                <ul v-else class="drain-list">
                    <li v-for="stack in resultStacks" :key="stack.stackName" class="drain-row" data-cy="drain-stack">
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
                                    v-for="conflict in visibleStackConflicts(stack)"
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
                                        {{
                                            t("nodes.drain.portConflicts.warningLine", {
                                                stack: warning.stackName || "—",
                                                message: warning.message,
                                            })
                                        }}
                                    </span>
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
                :disabled="busy || !hasTarget"
                data-cy="drain-run"
                @click="confirmAndRun"
            >
                {{ t("nodes.drain.runAction") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { confirm } from "../../stores/confirm";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import { drainNode } from "../../lib/node-drain";
import { hasActivePortConflict, isConflictActive, portConflictKey } from "../../lib/ports";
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
import type { PortConflict } from "../../lib/ports";
import type { MoveProgress, MoveProgressPayload } from "../../lib/stack-move";
import type { DrainNodeRes, DrainStackResult, DrainStackStatus } from "../../lib/types";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();
const { t } = useI18n();

type BusyKind = "" | "dryRun" | "run";

const busyKind = ref<BusyKind>("");
const busy = computed(() => busyKind.value !== "");
const error = ref("");
const result = ref<DrainNodeRes | null>(null);
const selectedTarget = ref("");
const keepSource = ref(false);
const activeProgress = ref<MoveProgress | null>(null);
const expandedConflictStacks = ref<Record<string, boolean>>({});
const CONFLICT_PREVIEW_LIMIT = 3;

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
    return `${progress.stackName} · ${moveProgressLabel(progress, (key) => translate(key))}`;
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
    return t(`nodes.drain.status.${status}`);
}

function modeLabel(mode: "v2" | "legacy"): string {
    return t(`nodes.drain.mode.${mode}`);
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

function errorText(res: DrainNodeRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate("nodes.drain.errors.failed");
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
    error.value = "";
    result.value = null;
    activeProgress.value = null;
    expandedConflictStacks.value = {};
    busyKind.value = dryRun ? "dryRun" : "run";
    try {
        const res = await drainNode({ target, dryRun, ...(keep ? { keepSource: true } : {}) });
        if (Array.isArray(res.stacks) && res.stacks.length > 0) {
            result.value = res;
        }
        if (!res.ok) {
            error.value = errorText(res);
            return;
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
    if (busy.value || !hasTarget.value) {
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
            selectedTarget.value = defaultMoveTarget(targetOptions.value) ?? "";
            subscribeMoveProgress();
        } else {
            unsubscribeMoveProgress();
            activeProgress.value = null;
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
    gap: 10px;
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
    padding: 10px;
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
    padding: 8px 10px;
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
    padding: 8px 10px;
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
    padding: 10px;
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
    gap: 6px;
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
    gap: 6px;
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
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.drain-conflict {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    padding: 8px 10px;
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
    gap: 6px;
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
