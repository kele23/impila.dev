<template>
    <BaseModal :open="open" :title="t('stacks.move.title')" size="md" :closable="!moving" @close="requestClose">
        <div class="move-stack">
            <p class="move-stack-intro">{{ t("stacks.move.description", { name: stackName }) }}</p>
            <BaseCard padding="sm" class="move-stack-summary">
                <div class="move-stack-row">
                    <span class="move-stack-label">{{ t("stacks.move.stackLabel") }}</span>
                    <span class="move-stack-value mono">{{ stackName }}</span>
                </div>
                <div class="move-stack-row">
                    <span class="move-stack-label">{{ t("stacks.move.sourceLabel") }}</span>
                    <span class="move-stack-value">{{ sourceLabel }}</span>
                </div>
            </BaseCard>
            <BaseField id="move-stack-target" :label="t('stacks.move.targetLabel')" :hint="t('stacks.move.targetHint')">
                <BaseSelect
                    id="move-stack-target"
                    v-model="selectedTarget"
                    :options="targetOptions"
                    :disabled="moving || !hasSelectableTarget"
                    data-cy="move-stack-target"
                />
            </BaseField>
            <p v-if="!hasSelectableTarget" class="move-stack-empty" role="alert">{{ t("stacks.move.noTargets") }}</p>
            <p v-if="showLegacyHint" class="move-stack-hint" role="note" data-cy="move-stack-legacy-hint">
                {{ t("stacks.move.legacyTargetHint") }}
            </p>
            <label v-if="!canUseMoveV2" class="move-stack-copy">
                <input v-model="copyData" type="checkbox" :disabled="moving" data-cy="move-stack-copy-data" />
                <span class="move-stack-copy-text">
                    <span class="move-stack-copy-label">{{ t("stacks.move.copyDataLabel") }}</span>
                    <span class="move-stack-copy-hint">{{ t("stacks.move.copyDataHint") }}</span>
                </span>
            </label>
            <label v-if="canKeepSource" class="move-stack-copy">
                <input v-model="keepSource" type="checkbox" :disabled="moving" data-cy="move-stack-keep-source" />
                <span class="move-stack-copy-text">
                    <span class="move-stack-copy-label">{{ t("stacks.move.keepSourceLabel") }}</span>
                    <span class="move-stack-copy-hint">{{ t("stacks.move.keepSourceHint") }}</span>
                </span>
            </label>
            <div class="move-stack-warning" role="note">
                <Icon name="alert" :size="15" />
                <div class="move-stack-warning-text">
                    <p v-if="canUseMoveV2 && keepSource">{{ t("stacks.move.warningV2Clone") }}</p>
                    <p v-else>{{ t("stacks.move.warningMove") }}</p>
                    <template v-if="canUseMoveV2">
                        <p>{{ t("stacks.move.warningV2Data") }}</p>
                    </template>
                    <template v-else>
                        <p>{{ t("stacks.move.warningData") }}</p>
                        <p>{{ t(copyData ? "stacks.move.warningCopyData" : "stacks.move.warningLocalData") }}</p>
                    </template>
                </div>
            </div>
            <p v-if="moving" class="move-stack-busy" role="status" data-cy="move-stack-busy">
                <BaseSpinner size="sm" />
                <span>{{ t("stacks.move.moving") }}</span>
            </p>
            <p v-if="moving && progressText" class="move-stack-progress" role="status" data-cy="move-stack-progress">
                {{ progressText }}
            </p>
            <p v-if="moving" class="move-stack-busy-hint">{{ t("stacks.move.busyHint") }}</p>
            <p v-if="error" class="move-stack-error" role="alert" data-cy="move-stack-error">{{ error }}</p>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="moving" data-cy="move-stack-cancel" @click="requestClose">
                {{ t("cancel") }}
            </BaseButton>
            <BaseButton variant="primary" :loading="moving" :disabled="moving || !hasTarget" data-cy="move-stack-confirm" @click="submit">
                {{ t("stacks.move.confirm") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import { onAgentEvent } from "../../lib/socket";
import {
    MOVE_PROGRESS_EVENT,
    defaultMoveTarget,
    isMoveProgressForStack,
    moveProgressLabel,
    moveStack,
    moveTargetOptions,
    peerSupportsMoveV2,
} from "../../lib/stack-move";
import { endpoints, nodeLabel, setCurrentEndpoint } from "../../stores/nodes";
import { requestStackList } from "../../stores/stacks";
import { toastSuccess } from "../../stores/toasts";
import type { MoveProgress, MoveProgressPayload } from "../../lib/stack-move";
import type { MoveStackRes } from "../../lib/types";

const props = defineProps<{ open: boolean; stackName: string; source: string }>();
const emit = defineEmits<{ (e: "close"): void; (e: "moved", payload: { stackName: string; source: string; target: string }): void }>();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const moving = ref(false);
const error = ref("");
const selectedTarget = ref("");
const copyData = ref(false);
const keepSource = ref(false);
const activeProgress = ref<MoveProgress | null>(null);

const localLabel = computed(() => t("appShell.nodes.local"));
const sourceLabel = computed(() => (props.source ? nodeLabel(props.source) || props.source : localLabel.value));
const targetOptions = computed(() => moveTargetOptions(endpoints.value, props.source, localLabel.value));
const hasSelectableTarget = computed(() => targetOptions.value.some((option) => !option.disabled));
const hasTarget = computed(() => targetOptions.value.some((option) => !option.disabled && option.value === selectedTarget.value));
const selectedTargetNode = computed(() => endpoints.value.find((node) => node.endpoint === selectedTarget.value));
const isLocalSource = computed(() => props.source === "");
const targetSupportsMoveV2 = computed(
    () => selectedTargetNode.value !== undefined && !selectedTargetNode.value.isLocal && peerSupportsMoveV2(selectedTargetNode.value),
);
/** v2 is only used when the source is local and the target peer advertises move-v2. */
const canUseMoveV2 = computed(() => isLocalSource.value && targetSupportsMoveV2.value);
const canKeepSource = computed(() => canUseMoveV2.value);
const showLegacyHint = computed(
    () =>
        Boolean(selectedTarget.value) &&
        selectedTargetNode.value !== undefined &&
        !selectedTargetNode.value.isLocal &&
        !targetSupportsMoveV2.value,
);
const progressText = computed(() => moveProgressLabel(activeProgress.value, (key) => translate(key)));

function errorText(res: MoveStackRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate("stacks.move.errors.failed");
}

async function refreshLists(source: string, target: string): Promise<void> {
    const targets = [source, target].filter((endpoint, index, all) => all.indexOf(endpoint) === index);
    await Promise.all(targets.map((endpoint) => requestStackList(endpoint, { silent: true })));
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
    if (!raw || typeof raw !== "object" || !moving.value) {
        return;
    }
    const payload = raw as MoveProgressPayload;
    // v2 moves only run for a local source and the server stamps endpoint "".
    if (!isMoveProgressForStack(payload, props.stackName, "") || !payload.progress) {
        return;
    }
    activeProgress.value = payload.progress;
}

async function submit(): Promise<void> {
    if (moving.value || !hasTarget.value) {
        return;
    }
    const stackName = props.stackName;
    const source = props.source;
    const target = selectedTarget.value;
    const v2 = canUseMoveV2.value;
    const keep = v2 && keepSource.value;
    activeProgress.value = null;
    moving.value = true;
    error.value = "";
    const res = await moveStack({
        stackName,
        source,
        target,
        copyData: v2 ? false : copyData.value,
        ...(keep ? { keepSource: true } : {}),
    });
    await refreshLists(source, target);
    moving.value = false;
    activeProgress.value = null;
    if (!res.ok) {
        error.value = errorText(res);
        return;
    }
    setCurrentEndpoint(target);
    toastSuccess(translate("stacks.move.success", { name: stackName }));
    emit("moved", { stackName, source, target });
    emit("close");
    if (route.name === "stack-detail") {
        await router.push({ name: "stack-detail", params: { name: stackName } });
    }
}

function requestClose(): void {
    if (moving.value) {
        return;
    }
    error.value = "";
    emit("close");
}

watch(
    () => [props.open, props.stackName, props.source] as const,
    ([open]) => {
        error.value = "";
        if (open) {
            selectedTarget.value = defaultMoveTarget(targetOptions.value) ?? "";
            copyData.value = false;
            keepSource.value = false;
            activeProgress.value = null;
            subscribeMoveProgress();
        } else {
            activeProgress.value = null;
            unsubscribeMoveProgress();
            if (!moving.value) {
                selectedTarget.value = "";
            }
        }
    },
    { immediate: true },
);

watch(targetOptions, (options) => {
    if (!props.open || moving.value) {
        return;
    }
    if (!options.some((option) => !option.disabled && option.value === selectedTarget.value)) {
        selectedTarget.value = defaultMoveTarget(options) ?? "";
    }
});

watch(canUseMoveV2, (v2) => {
    if (v2) {
        copyData.value = false;
    } else {
        keepSource.value = false;
    }
});

onBeforeUnmount(unsubscribeMoveProgress);
</script>

<style scoped>
.move-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.move-stack-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.move-stack-summary {
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--raised);
}

.move-stack-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
}

.move-stack-label {
    flex: none;
    color: var(--muted);
    font-size: 11.5px;
}

.move-stack-value {
    min-width: 0;
    color: var(--ink);
    font-size: 12.5px;
    text-align: right;
    overflow-wrap: anywhere;
}

.move-stack-warning {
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

.move-stack-warning :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.move-stack-warning-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.move-stack-warning-text p {
    margin: 0;
}

.move-stack-copy {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    user-select: none;
}

.move-stack-copy input {
    flex: none;
    margin-top: 2px;
    cursor: pointer;
}

.move-stack-copy input:disabled {
    cursor: default;
}

.move-stack-copy-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.move-stack-copy-label {
    color: var(--ink);
    font-size: 12.5px;
}

.move-stack-copy-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.move-stack-empty,
.move-stack-error {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.move-stack-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.move-stack-progress {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    line-height: 1.45;
}

.move-stack-busy {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--ink);
    font-size: 12px;
}

.move-stack-busy-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

@media (max-width: 480px) {
    .move-stack-row {
        align-items: flex-start;
    }
}
</style>
