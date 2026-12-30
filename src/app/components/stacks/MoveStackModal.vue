<template>
    <BaseModal :open="open" :title="t('stacks.move.title')" size="md" :closable="!moving" footer-sticky @close="requestClose">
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
            <section
                v-if="showPortSection"
                class="move-stack-ports"
                :aria-labelledby="portTitleId"
                :aria-busy="portPreviewLoading ? 'true' : undefined"
                data-cy="move-stack-ports"
            >
                <div class="move-stack-ports-head">
                    <div class="move-stack-ports-heading">
                        <h3 :id="portTitleId" class="move-stack-ports-title">{{ t("stacks.move.portConflicts.title") }}</h3>
                        <div v-if="portPreviewLoaded && portPreviewSupported && portConflicts.length > 0" class="move-stack-ports-counts">
                            <BaseBadge v-if="activeConflicts.length > 0" tone="err">
                                {{ t("stacks.move.portConflicts.activeCount", activeConflicts.length) }}
                            </BaseBadge>
                            <BaseBadge v-if="declaredConflicts.length > 0" tone="warn">
                                {{ t("stacks.move.portConflicts.declaredCount", declaredConflicts.length) }}
                            </BaseBadge>
                        </div>
                    </div>
                    <span v-if="portPreviewLoading" class="move-stack-ports-status" role="status" data-cy="move-stack-ports-loading">
                        <BaseSpinner size="sm" />
                        <span>{{ t("stacks.move.portConflicts.checking") }}</span>
                    </span>
                </div>
                <div v-if="portPreviewError" class="move-stack-ports-error" role="alert" data-cy="move-stack-ports-error">
                    <Icon name="alert" :size="14" class="move-stack-ports-error-icon" />
                    <div class="move-stack-ports-error-body">
                        <p class="move-stack-ports-error-text">{{ portPreviewError }}</p>
                        <p class="move-stack-ports-error-hint">{{ t("stacks.move.portConflicts.errors.hint") }}</p>
                    </div>
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :disabled="moving"
                        data-cy="move-stack-ports-retry"
                        @click="retryPortPreview"
                    >
                        {{ t("stacks.move.portConflicts.retry") }}
                    </BaseButton>
                </div>
                <p
                    v-else-if="portPreviewLoaded && !portPreviewSupported"
                    class="move-stack-ports-note move-stack-ports-note-box"
                    role="note"
                    data-cy="move-stack-ports-unsupported"
                >
                    <Icon name="info" :size="14" class="move-stack-ports-note-icon" />
                    <span>{{ t("stacks.move.portConflicts.unsupported") }}</span>
                </p>
                <template v-else-if="portPreviewLoaded">
                    <p
                        v-if="portConflicts.length === 0"
                        class="move-stack-ports-note move-stack-ports-note-box is-ok"
                        role="note"
                        data-cy="move-stack-ports-none"
                    >
                        <Icon name="check" :size="14" class="move-stack-ports-note-icon" />
                        <span>{{ t("stacks.move.portConflicts.none") }}</span>
                    </p>
                    <template v-else>
                        <ul class="move-stack-ports-list">
                            <li
                                v-for="(conflict, index) in displayedConflicts"
                                :key="portConflictKey(conflict)"
                                class="move-stack-port"
                                :class="{ 'is-active': isConflictActive(conflict) }"
                                data-cy="move-stack-port-conflict"
                            >
                                <div class="move-stack-port-head">
                                    <span class="move-stack-port-binding mono">
                                        {{ conflict.service }} · {{ conflict.hostPort }}/{{ conflict.protocol }}
                                    </span>
                                    <BaseBadge :tone="isConflictActive(conflict) ? 'err' : 'warn'">
                                        {{
                                            isConflictActive(conflict)
                                                ? t("stacks.move.portConflicts.activeBadge")
                                                : t("stacks.move.portConflicts.declaredBadge")
                                        }}
                                    </BaseBadge>
                                </div>
                                <ul class="move-stack-port-targets">
                                    <li
                                        v-for="target in conflict.conflicts"
                                        :key="
                                            target.stackName + '-' + target.service + '-' + target.hostPort + '-' + (target.hostIp ?? 'any')
                                        "
                                        class="move-stack-port-target"
                                    >
                                        <span class="move-stack-port-target-text">
                                            {{
                                                t("stacks.move.portConflicts.conflictTarget", {
                                                    stack: target.stackName,
                                                    service: target.service,
                                                    hostPort: target.hostPort,
                                                })
                                            }}
                                        </span>
                                        <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                            {{
                                                target.running
                                                    ? t("stacks.move.portConflicts.running")
                                                    : t("stacks.move.portConflicts.stopped")
                                            }}
                                        </BaseBadge>
                                    </li>
                                </ul>
                                <BaseField
                                    :id="remapFieldId(index)"
                                    :label="t('stacks.move.portConflicts.remapLabel', { service: conflict.service })"
                                    :required="isConflictActive(conflict)"
                                    :hint="remapHint(conflict)"
                                    :error="remapErrorText(conflict)"
                                >
                                    <div class="move-stack-port-remap">
                                        <BaseInput
                                            :id="remapFieldId(index)"
                                            :model-value="remapValueFor(conflict)"
                                            :placeholder="conflict.suggestedPort || t('stacks.move.portConflicts.remapPlaceholder')"
                                            :invalid="remapInvalid(conflict)"
                                            :required="isConflictActive(conflict)"
                                            :disabled="moving"
                                            autocomplete="off"
                                            spellcheck="false"
                                            mono
                                            :data-cy="'move-stack-port-remap-input-' + index"
                                            @update:model-value="setRemapValue(conflict, $event)"
                                            @blur="markRemapTouched(conflict)"
                                        />
                                        <BaseButton
                                            v-if="conflict.suggestedPort"
                                            size="sm"
                                            variant="secondary"
                                            :disabled="moving || suggestionApplied(conflict)"
                                            :data-cy="'move-stack-port-suggest-' + index"
                                            @click="applySuggestion(conflict)"
                                        >
                                            {{ t("stacks.move.portConflicts.useSuggestion", { port: conflict.suggestedPort }) }}
                                        </BaseButton>
                                    </div>
                                    <p v-if="conflict.suggestedPort" class="move-stack-port-suggested">
                                        {{ t("stacks.move.portConflicts.suggested", { port: conflict.suggestedPort }) }}
                                    </p>
                                </BaseField>
                            </li>
                        </ul>
                        <BaseButton
                            v-if="hasDeclaredToggle"
                            variant="ghost"
                            size="sm"
                            class="move-stack-ports-toggle"
                            :icon="showAllDeclared ? 'chevron-down' : 'chevron-right'"
                            :aria-expanded="showAllDeclared ? 'true' : 'false'"
                            data-cy="move-stack-ports-toggle"
                            @click="toggleDeclaredConflicts"
                        >
                            {{
                                showAllDeclared
                                    ? t("stacks.move.portConflicts.showFewer")
                                    : t("stacks.move.portConflicts.showMore", { count: hiddenDeclaredCount })
                            }}
                        </BaseButton>
                    </template>
                    <div v-if="portPreviewWarnings.length > 0" class="move-stack-ports-warnings" data-cy="move-stack-port-warnings">
                        <div class="move-stack-ports-group-label">{{ t("stacks.move.portConflicts.warningsTitle") }}</div>
                        <ul class="move-stack-port-warning-list">
                            <li v-for="(warning, index) in portPreviewWarnings" :key="index" class="move-stack-port-warning">
                                <Icon name="alert" :size="12" />
                                <span>{{ warningText(warning) }}</span>
                            </li>
                        </ul>
                    </div>
                    <div
                        v-if="portPreviewIngressConflicts.length > 0"
                        class="move-stack-ingress"
                        role="note"
                        :aria-label="t('stacks.move.ingressConflicts.title')"
                        data-cy="move-stack-ingress-conflicts"
                    >
                        <div class="move-stack-ingress-head">
                            <h4 class="move-stack-ingress-title">
                                <Icon name="link" :size="13" />
                                <span>{{ t("stacks.move.ingressConflicts.title") }}</span>
                            </h4>
                            <BaseBadge tone="warn">
                                {{ t("stacks.move.ingressConflicts.count", portPreviewIngressConflicts.length) }}
                            </BaseBadge>
                        </div>
                        <ul class="move-stack-ingress-list">
                            <li
                                v-for="conflict in portPreviewIngressConflicts"
                                :key="ingressConflictKey(conflict)"
                                class="move-stack-ingress-row"
                                data-cy="move-stack-ingress-conflict"
                            >
                                <div class="move-stack-port-head">
                                    <span class="move-stack-port-binding mono">{{ conflict.service }} · {{ conflict.host }}</span>
                                    <BaseBadge tone="warn" mono>{{ conflict.source }}</BaseBadge>
                                </div>
                                <ul class="move-stack-port-targets">
                                    <li
                                        v-for="target in conflict.conflicts"
                                        :key="(target.nodeId ?? '') + '-' + target.stackName + '-' + target.service + '-' + target.host"
                                        class="move-stack-port-target"
                                    >
                                        <span class="move-stack-port-target-text">
                                            {{
                                                t("stacks.move.ingressConflicts.target", {
                                                    stack: target.stackName || "—",
                                                    service: target.service,
                                                    host: target.host,
                                                })
                                            }}
                                        </span>
                                        <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                            {{
                                                target.running
                                                    ? t("stacks.move.portConflicts.running")
                                                    : t("stacks.move.portConflicts.stopped")
                                            }}
                                        </BaseBadge>
                                    </li>
                                </ul>
                            </li>
                        </ul>
                    </div>
                </template>
            </section>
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
                    <p v-if="hasTarget" data-cy="move-stack-gateway-note">{{ t("stacks.move.gatewayAwareNote") }}</p>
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
            <BaseButton
                variant="primary"
                :loading="moving"
                :disabled="moving || !hasTarget || portPreviewBlocking || !portRemapValidation.valid"
                data-cy="move-stack-confirm"
                @click="submit"
            >
                {{ t("stacks.move.confirm") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import { buildPortRemap, isConflictActive, portConflictKey, portInventoryWarningLine, previewMoveStackPorts } from "../../lib/ports";
import { onAgentEvent } from "../../lib/socket";
import {
    MOVE_PROGRESS_EVENT,
    defaultMoveTarget,
    ingressConflictKey,
    isMoveProgressForStack,
    moveProgressLabel,
    moveStack,
    moveTargetOptions,
    peerSupportsMoveV2,
} from "../../lib/stack-move";
import { endpoints, nodeLabel, setCurrentEndpoint } from "../../stores/nodes";
import { requestStackList } from "../../stores/stacks";
import { toastSuccess } from "../../stores/toasts";
import type { IngressConflict, PortConflict, PortInventoryWarning } from "../../lib/ports";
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
const portConflicts = ref<PortConflict[]>([]);
const portPreviewSupported = ref(true);
const portPreviewLoaded = ref(false);
const portPreviewLoading = ref(false);
const portPreviewError = ref("");
const portPreviewWarnings = ref<PortInventoryWarning[]>([]);
const portPreviewIngressConflicts = ref<IngressConflict[]>([]);
const portRemapValues = ref<Record<string, string>>({});
const portRemapTouched = ref<Record<string, boolean>>({});
const showAllDeclared = ref(false);
const portFieldPrefix = useId();
const portTitleId = useId();
const DECLARED_CONFLICT_PREVIEW_LIMIT = 2;
let portPreviewRequest = 0;
let lastPortPreviewKey = "";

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
const portRemapValidation = computed(() => buildPortRemap(portConflicts.value, portRemapValues.value));
const activeConflicts = computed(() => portConflicts.value.filter((conflict) => isConflictActive(conflict)));
const declaredConflicts = computed(() => portConflicts.value.filter((conflict) => !isConflictActive(conflict)));
const visibleDeclaredConflicts = computed(() =>
    showAllDeclared.value ? declaredConflicts.value : declaredConflicts.value.slice(0, DECLARED_CONFLICT_PREVIEW_LIMIT),
);
const displayedConflicts = computed(() => [...activeConflicts.value, ...visibleDeclaredConflicts.value]);
const hiddenDeclaredCount = computed(() => declaredConflicts.value.length - visibleDeclaredConflicts.value.length);
const hasDeclaredToggle = computed(() => declaredConflicts.value.length > DECLARED_CONFLICT_PREVIEW_LIMIT);
const showPortSection = computed(
    () => hasTarget.value && (portPreviewLoaded.value || portPreviewLoading.value || portPreviewError.value !== ""),
);
/** Block submit while the latest destination preflight is pending or failed. */
const portPreviewBlocking = computed(() => hasTarget.value && (portPreviewLoading.value || portPreviewError.value !== ""));

function errorText(res: MoveStackRes): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate("stacks.move.errors.failed");
}

function warningText(warning: PortInventoryWarning): string {
    return portInventoryWarningLine(warning, (stack, message) => t("stacks.move.portConflicts.warningLine", { stack, message }));
}

function clearPortPreview(): void {
    portConflicts.value = [];
    portPreviewSupported.value = true;
    portPreviewLoaded.value = false;
    portPreviewLoading.value = false;
    portPreviewError.value = "";
    portPreviewWarnings.value = [];
    portPreviewIngressConflicts.value = [];
    portRemapValues.value = {};
    portRemapTouched.value = {};
    showAllDeclared.value = false;
}

function resetPortPreview(): void {
    portPreviewRequest += 1;
    lastPortPreviewKey = "";
    clearPortPreview();
}

function portPreviewKey(): string {
    return [props.stackName, props.source, selectedTarget.value].join("\u0000");
}

function schedulePortPreview(): void {
    if (!props.open || moving.value || !hasTarget.value) {
        return;
    }
    const key = portPreviewKey();
    if (key === lastPortPreviewKey) {
        return;
    }
    lastPortPreviewKey = key;
    const requestId = ++portPreviewRequest;
    clearPortPreview();
    portPreviewLoading.value = true;
    void loadPortPreview(key, requestId);
}

async function loadPortPreview(key: string, requestId: number): Promise<void> {
    const stackName = props.stackName;
    const source = props.source;
    const target = selectedTarget.value;
    const res = await previewMoveStackPorts({ stackName, source, target });
    // Ignore stale responses when the target or stack changed while the preflight was pending.
    if (requestId !== portPreviewRequest || !props.open || portPreviewKey() !== key) {
        return;
    }
    portPreviewLoading.value = false;
    portPreviewLoaded.value = true;
    if (!res.ok) {
        portPreviewError.value = translateMessage(res.msg, res.msgi18n === true) || translate("stacks.move.portConflicts.errors.failed");
        portPreviewSupported.value = true;
        portConflicts.value = [];
        portPreviewWarnings.value = [];
        portPreviewIngressConflicts.value = [];
        return;
    }
    const supported = res.supported !== false;
    portPreviewSupported.value = supported;
    portConflicts.value = supported ? (res.conflicts ?? []) : [];
    portPreviewWarnings.value = supported ? [...(res.sourceWarnings ?? []), ...(res.targetWarnings ?? [])] : [];
    portPreviewIngressConflicts.value = supported ? (res.ingressConflicts ?? []) : [];
    portRemapValues.value = {};
}

function retryPortPreview(): void {
    lastPortPreviewKey = "";
    schedulePortPreview();
}

function remapFieldId(index: number): string {
    return portFieldPrefix + "-port-remap-" + index;
}

function remapValueFor(conflict: PortConflict): string {
    return portRemapValues.value[portConflictKey(conflict)] ?? "";
}

function markRemapTouched(conflict: PortConflict): void {
    const key = portConflictKey(conflict);
    if (portRemapTouched.value[key]) {
        return;
    }
    portRemapTouched.value = { ...portRemapTouched.value, [key]: true };
}

function setRemapValue(conflict: PortConflict, value: string): void {
    portRemapValues.value = { ...portRemapValues.value, [portConflictKey(conflict)]: value };
    markRemapTouched(conflict);
}

function remapErrorCode(conflict: PortConflict): string {
    return portRemapValidation.value.errors[portConflictKey(conflict)] ?? "";
}

/** Suppress the required error until the field is touched; the hint already explains the requirement. */
function remapDisplayErrorCode(conflict: PortConflict): string {
    const code = remapErrorCode(conflict);
    if (code === "" || (code === "required" && !portRemapTouched.value[portConflictKey(conflict)])) {
        return "";
    }
    return code;
}

function remapInvalid(conflict: PortConflict): boolean {
    return remapDisplayErrorCode(conflict) !== "";
}

function remapErrorText(conflict: PortConflict): string {
    const code = remapDisplayErrorCode(conflict);
    return code !== "" ? t(`stacks.move.portConflicts.remapErrors.${code}`, { hostPort: conflict.hostPort }) : "";
}

function remapHint(conflict: PortConflict): string {
    return isConflictActive(conflict)
        ? t("stacks.move.portConflicts.remapHintRequired")
        : t("stacks.move.portConflicts.remapHintOptional", { hostPort: conflict.hostPort });
}

function applySuggestion(conflict: PortConflict): void {
    if (conflict.suggestedPort) {
        setRemapValue(conflict, conflict.suggestedPort);
    }
}

/** True when the draft already matches the suggested port, making the quick action redundant. */
function suggestionApplied(conflict: PortConflict): boolean {
    const suggested = conflict.suggestedPort;
    if (!suggested) {
        return false;
    }
    return remapValueFor(conflict).trim() === suggested.trim();
}

function toggleDeclaredConflicts(): void {
    showAllDeclared.value = !showAllDeclared.value;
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
    if (moving.value || !hasTarget.value || portPreviewBlocking.value || !portRemapValidation.value.valid) {
        return;
    }
    const stackName = props.stackName;
    const source = props.source;
    const target = selectedTarget.value;
    const v2 = canUseMoveV2.value;
    const keep = v2 && keepSource.value;
    const portRemap = portRemapValidation.value.portRemap;
    activeProgress.value = null;
    moving.value = true;
    error.value = "";
    const res = await moveStack({
        stackName,
        source,
        target,
        copyData: v2 ? false : copyData.value,
        ...(keep ? { keepSource: true } : {}),
        ...(portRemap.length > 0 ? { portRemap } : {}),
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
            lastPortPreviewKey = "";
            subscribeMoveProgress();
            if (hasTarget.value) {
                schedulePortPreview();
            }
        } else {
            activeProgress.value = null;
            resetPortPreview();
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

watch(selectedTarget, () => {
    if (!props.open || moving.value) {
        return;
    }
    if (!hasTarget.value) {
        resetPortPreview();
        return;
    }
    schedulePortPreview();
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
    gap: 12px;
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
    gap: 8px;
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
    padding: 12px;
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

.move-stack-ports {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.move-stack-ports-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.move-stack-ports-heading {
    min-width: 0;
}

.move-stack-ports-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.move-stack-ports-counts {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    margin-top: 4px;
}

.move-stack-ports-status {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
    color: var(--muted);
    font-size: 11.5px;
}

.move-stack-ports-status :deep(.spinner) {
    flex: none;
}

.move-stack-ports-note {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.move-stack-ports-note-box {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--field);
}

.move-stack-ports-note-box.is-ok {
    border-color: var(--ok-line);
    background: var(--ok-soft);
    color: var(--ok);
}

.move-stack-ports-note-icon {
    flex: none;
    margin-top: 1px;
}

.move-stack-ports-error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.move-stack-ports-error-icon {
    flex: none;
    margin-top: 1px;
}

.move-stack-ports-error-body {
    flex: 1;
    min-width: 140px;
}

.move-stack-ports-error-text {
    margin: 0;
    overflow-wrap: anywhere;
}

.move-stack-ports-error-hint {
    margin: 4px 0 0;
    color: var(--ink);
    opacity: 0.78;
    font-size: 11px;
    line-height: 1.4;
}

.move-stack-ports-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.move-stack-port {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding: 12px;
    border: 1px solid var(--line);
    border-left: 3px solid var(--warn);
    border-radius: var(--radius-control);
    background: var(--field);
}

.move-stack-port.is-active {
    border-color: var(--err-line);
    border-left-color: var(--err);
    background: var(--err-soft);
}

.move-stack-port-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.move-stack-port-binding {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--ink);
    font-size: 12px;
    font-weight: 550;
    overflow-wrap: anywhere;
}

.move-stack-port-targets {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.move-stack-port-target {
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

.move-stack-port-target-text {
    min-width: 0;
    overflow-wrap: anywhere;
}

.move-stack-port-remap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
}

.move-stack-port-remap > :first-child {
    flex: 1 1 160px;
    min-width: 0;
}

.move-stack-port-remap > :not(:first-child) {
    flex: none;
}

.move-stack-port-suggested {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.move-stack-ports-toggle {
    align-self: flex-start;
}

.move-stack-ports-warnings {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.move-stack-ports-group-label {
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.move-stack-port-warning-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.move-stack-port-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--warn);
    font-size: 11px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.move-stack-port-warning :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.move-stack-ingress {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
}

.move-stack-ingress-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.move-stack-ingress-title {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: 0;
    color: var(--warn);
    font-size: 12px;
    font-weight: 600;
}

.move-stack-ingress-title :deep(.icon) {
    flex: none;
}

.move-stack-ingress-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.move-stack-ingress-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--field);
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
    padding: 8px 12px;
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
