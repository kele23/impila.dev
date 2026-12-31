<template>
    <div class="stack-ops" data-cy="stack-ops-tab">
        <BaseCard padding="md">
            <div class="so-head">
                <div class="so-heading">
                    <h2 class="section-label so-title">{{ t("ops.stack.policyTitle") }}</h2>
                    <p class="so-desc">{{ t("ops.stack.policyDescription") }}</p>
                </div>
            </div>

            <p v-if="configLoading && !config" class="so-state" role="status" data-cy="stack-policy-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.stack.loading") }}</span>
            </p>
            <div v-else-if="configError" class="so-error" role="alert" data-cy="stack-policy-error">
                <Icon name="alert" :size="14" />
                <span class="so-error-text">{{ configError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline || configLoading" @click="loadConfig">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <div v-else-if="!draft" class="so-empty-row" data-cy="stack-policy-empty">
                <p class="so-empty-text">{{ t("ops.stack.policyEmpty") }}</p>
                <BaseButton variant="secondary" icon="plus" :disabled="offline || saving" data-cy="stack-policy-add" @click="addPolicy">
                    {{ t("ops.stack.policyAdd") }}
                </BaseButton>
            </div>
            <form v-else class="so-policy" novalidate @submit.prevent="savePolicy">
                <div class="so-policy-grid">
                    <BaseField :label="t('ops.policies.mode')">
                        <BaseSelect
                            :model-value="draft.mode"
                            :options="modeOptions"
                            :disabled="busy"
                            :aria-label="t('ops.policies.modeFor', { stack: stackName })"
                            data-cy="stack-policy-mode"
                            @update:model-value="setMode"
                        />
                    </BaseField>
                    <div class="so-checks">
                        <label class="so-check" :title="t('ops.policies.preBackupHint')">
                            <input v-model="draft.preBackup" type="checkbox" :disabled="busy" data-cy="stack-policy-prebackup" />
                            <span>{{ t("ops.policies.preBackup") }}</span>
                        </label>
                        <label class="so-check" :title="t('ops.policies.rollbackHint')">
                            <input v-model="draft.rollback" type="checkbox" :disabled="busy" data-cy="stack-policy-rollback" />
                            <span>{{ t("ops.policies.rollback") }}</span>
                        </label>
                        <label class="so-check" :title="t('ops.policies.healHint')">
                            <input v-model="draft.heal" type="checkbox" :disabled="busy" data-cy="stack-policy-heal" />
                            <span>{{ t("ops.policies.heal") }}</span>
                        </label>
                        <label class="so-check" :title="t('ops.policies.autoSleepHint')">
                            <input v-model="draft.autoSleep" type="checkbox" :disabled="busy" data-cy="stack-policy-autosleep" />
                            <span>{{ t("ops.policies.autoSleep") }}</span>
                        </label>
                    </div>
                </div>
                <p class="so-hint">{{ t("ops.policies.modeHint") }}</p>
                <p v-if="draft.autoSleep && config && !config.autoSleep.enabled" class="so-hint" data-cy="stack-policy-autosleep-off">
                    {{ t("ops.policies.autoSleepGlobalOff") }}
                </p>
                <p v-if="policyError" class="so-error" role="alert" data-cy="stack-policy-action-error">
                    <Icon name="alert" :size="14" />
                    <span class="so-error-text">{{ policyError }}</span>
                </p>
                <div class="so-actions">
                    <BaseButton type="submit" variant="primary" icon="save" :loading="saving" :disabled="busy" data-cy="stack-policy-save">
                        {{ saving ? t("ops.actions.saving") : t("ops.stack.policySave") }}
                    </BaseButton>
                    <BaseButton
                        type="button"
                        variant="ghost"
                        icon="trash"
                        :disabled="busy"
                        data-cy="stack-policy-remove"
                        @click="removePolicy"
                    >
                        {{ t("ops.policies.remove") }}
                    </BaseButton>
                    <span class="so-actions-hint">{{ t("ops.policies.saveHint") }}</span>
                </div>
            </form>
        </BaseCard>

        <BaseCard padding="md">
            <div class="so-head">
                <div class="so-heading">
                    <h2 class="section-label so-title">{{ t("ops.stack.portsTitle") }}</h2>
                    <p class="so-desc">{{ t("ops.stack.portsDescription") }}</p>
                </div>
                <div class="so-head-actions">
                    <RouterLink
                        :to="{ path: '/ops', query: { tab: 'ports', ...(currentNodeId ? { node: currentNodeId } : {}) } }"
                        class="btn btn-secondary btn-sm"
                        data-cy="stack-ports-open-ops"
                    >
                        <Icon name="list" :size="14" />
                        <span>{{ t("ops.stack.portsOpenAll") }}</span>
                    </RouterLink>
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="portsLoading"
                        :disabled="offline || portsLoading"
                        data-cy="stack-ports-refresh"
                        @click="loadPorts"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>

            <p v-if="portsStaleNote" class="so-note" role="note" data-cy="stack-ports-stale">
                <Icon name="info" :size="14" />
                <span>{{ portsStaleNote }}</span>
            </p>
            <p v-if="portsLoading && portsNodes.length === 0" class="so-state" role="status" data-cy="stack-ports-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.stack.loading") }}</span>
            </p>
            <div v-else-if="portsError" class="so-error" role="alert" data-cy="stack-ports-error">
                <Icon name="alert" :size="14" />
                <span class="so-error-text">{{ portsError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline || portsLoading" @click="loadPorts">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <p v-else-if="portsUnavailableReason" class="so-note" role="note" data-cy="stack-ports-note">
                <Icon name="info" :size="14" />
                <span>{{ portsUnavailableReason }}</span>
            </p>
            <div v-else-if="!portsNode" class="so-empty-row" data-cy="stack-ports-empty">
                <p class="so-empty-text">{{ t("ops.stack.portsNoNode") }}</p>
            </div>
            <div v-else-if="!hasStackPorts" class="so-empty-row" data-cy="stack-ports-empty">
                <p class="so-empty-text">{{ t("ops.stack.portsEmpty") }}</p>
            </div>
            <div v-else class="so-ports" data-cy="stack-ports-content">
                <div class="so-ports-summary">
                    <BaseBadge :tone="stackRunning ? 'ok' : 'neutral'" dot>
                        {{ stackRunning ? t("ops.ports.running") : t("ops.ports.stopped") }}
                    </BaseBadge>
                    <BaseBadge v-if="conflictCount > 0" tone="warn">
                        {{ t("ops.ports.conflictCount", conflictCount) }}
                    </BaseBadge>
                </div>
                <div v-for="service in portServices" :key="service.service" class="so-port-service">
                    <div class="so-port-service-name mono">{{ service.service }}</div>
                    <ul class="so-port-list">
                        <li
                            v-for="row in service.rows"
                            :key="row.key"
                            class="so-port-row"
                            :class="{ 'is-conflict': row.conflict, 'is-live': row.entry.declared === false }"
                            data-cy="stack-port-entry"
                        >
                            <BaseBadge tone="neutral" mono>{{ row.entry.protocol }}</BaseBadge>
                            <span class="so-port-address mono"> {{ formatHostIpLabel(row.entry.hostIp) }}:{{ row.entry.hostPort }} </span>
                            <BaseBadge v-if="row.entry.declared === false" tone="accent" :title="t('ops.ports.liveHint')">
                                {{ t("ops.ports.liveBadge") }}
                            </BaseBadge>
                            <BaseBadge v-else-if="row.entry.observed === true" tone="neutral" dot :title="t('ops.ports.observedHint')">
                                {{ t("ops.ports.observedBadge") }}
                            </BaseBadge>
                            <BaseBadge v-if="row.conflict" tone="warn">{{ t("ops.ports.conflictBadge") }}</BaseBadge>
                        </li>
                    </ul>
                </div>
                <div v-if="stackWarnings.length > 0" class="so-subsection" data-cy="stack-ports-warnings">
                    <h3 class="so-subtitle">{{ t("ops.ports.warnings") }}</h3>
                    <ul class="so-warning-list">
                        <li v-for="(warning, index) in stackWarnings" :key="index" class="so-warning">
                            <Icon name="alert" :size="13" />
                            <span>{{ warning.message }}</span>
                        </li>
                    </ul>
                </div>
                <div v-if="stackIngress.length > 0" class="so-subsection" data-cy="stack-ports-ingress">
                    <h3 class="so-subtitle">{{ t("ops.ports.ingressTitle") }}</h3>
                    <ul class="so-ingress-list">
                        <li
                            v-for="row in stackIngress"
                            :key="row.key"
                            class="so-ingress-row"
                            :class="{ 'is-conflict': row.conflict }"
                            data-cy="stack-ingress-entry"
                        >
                            <div class="so-ingress-main">
                                <span class="so-ingress-host mono">{{ row.entry.host }}</span>
                                <span class="so-port-service-name mono">{{ row.entry.service }}</span>
                                <BaseBadge
                                    :tone="row.entry.source === 'gateway' ? 'accent' : 'neutral'"
                                    :mono="row.entry.source !== 'gateway'"
                                >
                                    {{ row.sourceLabel }}
                                </BaseBadge>
                                <span v-if="row.contextLabel" class="so-ingress-context" :title="row.routeTitle">
                                    {{ row.contextLabel }}
                                </span>
                                <BaseBadge v-if="row.conflict" tone="warn">
                                    {{ t("ops.ports.duplicateHostBadge") }}
                                </BaseBadge>
                            </div>
                            <ul v-if="row.targets.length > 0" class="so-ingress-targets">
                                <li v-for="target in row.targets" :key="target.stackName + '-' + target.service + '-' + target.host">
                                    <span>
                                        {{
                                            target.nodeId
                                                ? t("ops.ports.ingressConflictTargetHostNode", {
                                                      stack: target.stackName || "—",
                                                      service: target.service,
                                                      host: target.host || row.entry.host,
                                                      node: nodeLabelFor(target.nodeId),
                                                  })
                                                : t("ops.ports.ingressConflictTargetHost", {
                                                      stack: target.stackName || "—",
                                                      service: target.service,
                                                      host: target.host || row.entry.host,
                                                  })
                                        }}
                                    </span>
                                    <BaseBadge :tone="target.running ? 'err' : 'neutral'">
                                        {{ target.running ? t("ops.ports.running") : t("ops.ports.stopped") }}
                                    </BaseBadge>
                                </li>
                            </ul>
                        </li>
                    </ul>
                </div>
            </div>
        </BaseCard>

        <StackPlacementCard v-if="endpoint === ''" :stack-name="stackName" @placed="loadRuns" />

        <BaseCard padding="md">
            <div class="so-head">
                <div class="so-heading">
                    <h2 class="section-label so-title">{{ t("ops.stack.activityTitle") }}</h2>
                    <p class="so-desc">{{ t("ops.stack.activityDescription") }}</p>
                </div>
                <div class="so-head-actions">
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="runsLoading"
                        :disabled="offline || runsLoading"
                        data-cy="stack-activity-refresh"
                        @click="loadRuns"
                    >
                        {{ t("ops.actions.refresh") }}
                    </BaseButton>
                </div>
            </div>

            <p v-if="runsLoading && runs.length === 0" class="so-state" role="status" data-cy="stack-activity-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("ops.stack.loading") }}</span>
            </p>
            <div v-else-if="runsError" class="so-error" role="alert" data-cy="stack-activity-error">
                <Icon name="alert" :size="14" />
                <span class="so-error-text">{{ runsError }}</span>
                <BaseButton size="sm" variant="secondary" icon="rotate" :disabled="offline || runsLoading" @click="loadRuns">
                    {{ t("ops.actions.retry") }}
                </BaseButton>
            </div>
            <div v-else-if="stackRuns.length === 0" class="so-empty-row" data-cy="stack-activity-empty">
                <p class="so-empty-text">{{ t("ops.stack.activityEmpty") }}</p>
            </div>
            <ul v-else class="so-activity-list">
                <li
                    v-for="run in stackRuns"
                    :key="run.id"
                    class="so-activity-row"
                    :data-run-status="run.status"
                    data-cy="stack-activity-run"
                >
                    <div class="so-activity-head">
                        <BaseBadge :tone="runStatusTone(run.status)" dot>{{ runStatusLabel(run.status) }}</BaseBadge>
                        <span class="so-activity-kind">{{ runKindLabel(run.kind) }}</span>
                        <span class="so-activity-time">{{ timeLabel(run.startedAt) }}</span>
                        <span v-if="run.durationMs !== null" class="so-activity-duration">
                            {{ t("ops.activity.duration", { duration: formatDuration(run.durationMs) }) }}
                        </span>
                    </div>
                    <p v-if="run.detail" class="so-activity-detail">{{ run.detail }}</p>
                </li>
            </ul>
        </BaseCard>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseCard from "../ui/BaseCard.vue";
import BaseField from "../ui/BaseField.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { formatDateTime, formatDuration } from "../../lib/format";
import { translateMessage, useI18n } from "../../lib/i18n";
import StackPlacementCard from "./StackPlacementCard.vue";
import {
    OPS_LIST_MAX_LIMIT,
    OPS_POLICY_MODES,
    defaultStackOpsPolicy,
    getOpsConfig,
    listOpsRuns,
    opsConfigToInput,
    setOpsConfig,
} from "../../lib/ops";
import type { OpsConfigPublic, OpsPolicyMode, OpsRun, StackOpsPolicy } from "../../lib/ops";
import {
    findConflictingEntries,
    findIngressConflictsForEntry,
    findNodeIngressConflicts,
    formatHostIpLabel,
    gatewayIngressContextKey,
    getOpsPorts,
    groupInventoryByStack,
    ingressEntriesWithNodeId,
    portInventoryAgeMs,
} from "../../lib/ports";
import type { IngressConflictTarget, OpsPortsNode, PortIngressEntry, PortInventoryEntry, PortInventoryWarning } from "../../lib/ports";
import { connection } from "../../lib/socket";
import type { SelectOption, StackInfo } from "../../lib/types";
import { confirm } from "../../stores/confirm";
import { nodes } from "../../stores/nodes";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{
    stack: StackInfo;
    endpoint: string;
}>();

const { t, locale } = useI18n();
const stackName = computed(() => props.stack.name);
const offline = computed(() => !connection.connected);
const currentNodeId = computed(() => {
    if (!props.endpoint) {
        return nodes.local?.nodeId ?? "";
    }
    return nodes.list[props.endpoint]?.nodeId ?? "";
});

const config = ref<OpsConfigPublic | null>(null);
const configLoading = ref(false);
const configError = ref("");
const draft = ref<StackOpsPolicy | null>(null);
const saving = ref(false);
const removing = ref(false);
const policyError = ref("");
let configRequest = 0;

const busy = computed(() => offline.value || saving.value || removing.value);

const modeOptions = computed<SelectOption[]>(() =>
    OPS_POLICY_MODES.map((mode) => ({
        value: mode,
        label: t("ops.policies.mode" + mode.charAt(0).toUpperCase() + mode.slice(1)),
    })),
);

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function syncDraft(): void {
    const existing = config.value?.policies[stackName.value];
    draft.value = existing ? { ...existing } : null;
}

function isPolicyMode(value: string): value is OpsPolicyMode {
    return value === "off" || value === "notify" || value === "update";
}

function setMode(value: string): void {
    if (isPolicyMode(value) && draft.value) {
        draft.value.mode = value;
    }
}

function addPolicy(): void {
    if (busy.value) {
        return;
    }
    policyError.value = "";
    draft.value = defaultStackOpsPolicy();
}

async function savePolicy(): Promise<void> {
    if (busy.value || !config.value || !draft.value) {
        return;
    }
    saving.value = true;
    policyError.value = "";
    const input = opsConfigToInput(config.value);
    input.policies = { ...input.policies, [stackName.value]: { ...draft.value } };
    const res = await setOpsConfig(input, props.endpoint);
    saving.value = false;
    if (!res.ok || !res.config) {
        policyError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    config.value = res.config;
    syncDraft();
    toastSuccess(t("ops.stack.policySaved"));
}

async function removePolicy(): Promise<void> {
    if (busy.value || !config.value || !draft.value) {
        return;
    }
    const confirmed = await confirm({
        title: t("ops.stack.policyRemoveConfirmTitle"),
        message: t("ops.stack.policyRemoveConfirmMessage", { stack: stackName.value }),
        confirmLabel: t("ops.policies.removeConfirmButton"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    removing.value = true;
    policyError.value = "";
    const input = opsConfigToInput(config.value);
    const next = { ...input.policies };
    delete next[stackName.value];
    input.policies = next;
    const res = await setOpsConfig(input, props.endpoint);
    removing.value = false;
    if (!res.ok || !res.config) {
        policyError.value = errorText(res, "ops.errors.saveConfig");
        return;
    }
    config.value = res.config;
    syncDraft();
    toastSuccess(t("ops.stack.policyRemoved"));
}

async function loadConfig(): Promise<void> {
    if (offline.value) {
        return;
    }
    const current = ++configRequest;
    configLoading.value = true;
    configError.value = "";
    const res = await getOpsConfig(props.endpoint);
    if (current !== configRequest) {
        return;
    }
    configLoading.value = false;
    if (!res.ok || !res.config) {
        configError.value = errorText(res, "ops.errors.loadConfig");
        return;
    }
    config.value = res.config;
    syncDraft();
}

const portsNodes = ref<OpsPortsNode[]>([]);
const portsLoading = ref(false);
const portsError = ref("");
let portsRequest = 0;

const portsNode = computed<OpsPortsNode | null>(() => {
    const id = currentNodeId.value;
    if (id) {
        return portsNodes.value.find((node) => node.nodeId === id) ?? null;
    }
    return portsNodes.value.find((node) => node.status === "local") ?? null;
});

const portsUnavailableReason = computed(() => {
    const node = portsNode.value;
    if (!node) {
        return "";
    }
    if (node.status === "unsupported") {
        return t("ops.stack.portsUnsupported");
    }
    if (node.stale) {
        return "";
    }
    if (node.status === "offline" || node.status === "unreachable") {
        return t("ops.stack.portsOffline");
    }
    return "";
});

const portsStaleNote = computed(() => {
    const node = portsNode.value;
    if (!node || node.stale !== true) {
        return "";
    }
    const ageMs = portInventoryAgeMs(node);
    return t("ops.ports.staleNote", { age: ageMs === undefined ? "" : formatDuration(ageMs) });
});

interface StackPortRow {
    key: string;
    entry: PortInventoryEntry;
    conflict: boolean;
}

interface StackPortService {
    service: string;
    rows: StackPortRow[];
}

interface StackIngressRow {
    key: string;
    entry: PortIngressEntry;
    conflict: boolean;
    targets: IngressConflictTarget[];
    sourceLabel: string;
    contextLabel: string;
    routeTitle?: string;
}

const stackPortGroup = computed(() => {
    const node = portsNode.value;
    if (!node) {
        return null;
    }
    return groupInventoryByStack(node.entries).find((group) => group.stackName === stackName.value) ?? null;
});

const stackRunning = computed(() => stackPortGroup.value?.running === true);

const portServices = computed<StackPortService[]>(() => {
    const node = portsNode.value;
    const group = stackPortGroup.value;
    if (!node || !group) {
        return [];
    }
    const conflicted = findConflictingEntries(node.entries);
    return group.services.map((service) => ({
        service: service.service,
        rows: service.entries.map((entry) => ({
            key: [entry.service, entry.protocol, entry.hostPort, entry.hostIp ?? "any"].join("|"),
            entry,
            conflict: conflicted.has(entry),
        })),
    }));
});

const stackWarnings = computed<PortInventoryWarning[]>(() => {
    const node = portsNode.value;
    if (!node) {
        return [];
    }
    return node.warnings.filter((warning) => warning.stackName === stackName.value);
});

const stackIngress = computed<StackIngressRow[]>(() => {
    const node = portsNode.value;
    if (!node) {
        return [];
    }
    const conflicts = findNodeIngressConflicts(node, portsNodes.value);
    return ingressEntriesWithNodeId(node.nodeId, node.ingress)
        .filter((entry) => entry.stackName === stackName.value)
        .map((entry) => {
            const targets = findIngressConflictsForEntry(entry, conflicts).flatMap((conflict) => conflict.conflicts);
            const contextKey = gatewayIngressContextKey(entry);
            const routeTitle = entry.gatewayRouteId ? t("ops.ports.ingressGatewayRoute", { id: entry.gatewayRouteId }) : undefined;
            return {
                key: [entry.nodeId ?? "", entry.stackName, entry.service, entry.host, entry.source].join("|"),
                entry,
                conflict: targets.length > 0,
                targets,
                sourceLabel: entry.source === "gateway" ? t("ops.ports.ingressSourceGateway") : entry.source,
                contextLabel: contextKey ? t(contextKey) : "",
                routeTitle,
            };
        });
});

const conflictCount = computed(
    () =>
        portServices.value.reduce((count, service) => count + service.rows.filter((row) => row.conflict).length, 0) +
        stackIngress.value.filter((row) => row.conflict).length,
);

const hasStackPorts = computed(() => portServices.value.length > 0 || stackIngress.value.length > 0 || stackWarnings.value.length > 0);

function nodeLabelFor(nodeId: string): string {
    if (nodes.local?.nodeId === nodeId) {
        return t("ops.inventory.status.local");
    }
    const peer = Object.values(nodes.list).find((item) => item.nodeId === nodeId);
    if (peer?.name) {
        return peer.name;
    }
    return portsNodes.value.find((node) => node.nodeId === nodeId)?.name ?? nodeId;
}

async function loadPorts(): Promise<void> {
    if (offline.value) {
        return;
    }
    const current = ++portsRequest;
    portsLoading.value = true;
    portsError.value = "";
    const res = await getOpsPorts();
    if (current !== portsRequest) {
        return;
    }
    portsLoading.value = false;
    if (!res.ok) {
        portsError.value = errorText(res, "ops.errors.loadPorts");
        return;
    }
    portsNodes.value = res.nodes ?? [];
}

const runs = ref<OpsRun[]>([]);
const runsLoading = ref(false);
const runsError = ref("");
let runsRequest = 0;

const stackRuns = computed(() => runs.value.filter((run) => run.stackName === stackName.value).slice(0, 10));

const RUN_KINDS = new Set(["prune", "update-check", "update", "heal", "rollback", "placement"]);
const KNOWN_RUN_STATUSES = new Set([
    "success",
    "failed",
    "running",
    "available",
    "updated",
    "rolled-back",
    "rollback-failed",
    "healed",
    "refused",
]);

function runKindLabel(kind: string): string {
    return RUN_KINDS.has(kind) ? t("ops.kinds." + kind) : kind;
}

function runStatusLabel(status: string): string {
    return KNOWN_RUN_STATUSES.has(status) ? t("ops.activity.status." + status) : status;
}

function runStatusTone(status: string): "ok" | "err" | "warn" | "accent" | "neutral" {
    if (status === "success" || status === "updated" || status === "healed") {
        return "ok";
    }
    if (status === "failed" || status === "rollback-failed") {
        return "err";
    }
    if (status === "available" || status === "rolled-back" || status === "refused") {
        return "warn";
    }
    if (status === "running") {
        return "accent";
    }
    return "neutral";
}

function timeLabel(value: string): string {
    return formatDateTime(value, locale.value) || value;
}

async function loadRuns(): Promise<void> {
    if (offline.value) {
        return;
    }
    const current = ++runsRequest;
    runsLoading.value = true;
    runsError.value = "";
    const res = await listOpsRuns({ limit: OPS_LIST_MAX_LIMIT }, props.endpoint);
    if (current !== runsRequest) {
        return;
    }
    runsLoading.value = false;
    if (!res.ok) {
        runsError.value = errorText(res, "ops.errors.loadRuns");
        return;
    }
    runs.value = res.runs ?? [];
}

function loadAll(): void {
    void loadConfig();
    void loadRuns();
    void loadPorts();
}

watch(
    () => [stackName.value, props.endpoint] as const,
    ([name, endpoint], previous) => {
        if (previous && (name !== previous[0] || endpoint !== previous[1])) {
            config.value = null;
            draft.value = null;
            configError.value = "";
            policyError.value = "";
            portsNodes.value = [];
            portsError.value = "";
            runs.value = [];
            runsError.value = "";
        }
        loadAll();
    },
    { immediate: true },
);

watch(
    () => connection.connected,
    (online) => {
        if (online) {
            loadAll();
        }
    },
);
</script>

<style scoped>
.stack-ops {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
    padding: 16px;
}

.so-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.so-heading {
    min-width: 0;
}

.so-title {
    margin: 0;
}

.so-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.so-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.so-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 12px 0 0;
    color: var(--muted);
    font-size: 12px;
}

.so-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.so-error-text {
    flex: 1;
    min-width: 140px;
}

.so-empty-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin: 12px 0 0;
    padding: 12px;
    border: 1px dashed var(--line);
    border-radius: var(--radius-panel);
}

.so-empty-text {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.so-policy {
    margin-top: 12px;
}

.so-policy-grid {
    display: grid;
    grid-template-columns: minmax(150px, 220px) minmax(0, 1fr);
    align-items: start;
    gap: 12px 16px;
}

.so-checks {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    padding-top: 18px;
}

.so-check {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    color: var(--ink);
    font-size: 12px;
    line-height: 1.35;
    cursor: pointer;
}

.so-check input {
    flex: none;
    accent-color: var(--accent);
}

.so-hint {
    margin: 12px 0 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.so-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
}

.so-actions-hint {
    color: var(--muted);
    font-size: 11px;
}

.so-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 12px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.so-note svg {
    flex: none;
    margin-top: 2px;
}

.so-ports {
    margin-top: 12px;
}

.so-ports-summary {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.so-port-service {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 12px;
}

.so-port-service-name {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.so-port-list,
.so-warning-list,
.so-ingress-list,
.so-ingress-targets,
.so-activity-list {
    margin: 0;
    padding: 0;
    list-style: none;
}

.so-port-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.so-port-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--field);
    font-size: 12px;
}

.so-port-row.is-conflict {
    border-color: var(--warn-line);
    background: var(--warn-soft);
}

.so-port-row.is-live {
    border-style: dashed;
}

.so-port-address {
    overflow-wrap: anywhere;
}

.so-subsection {
    margin-top: 12px;
}

.so-subtitle {
    margin: 0 0 8px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
}

.so-warning-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.so-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.4;
}

.so-warning svg {
    flex: none;
    margin-top: 2px;
}

.so-ingress-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.so-ingress-row {
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--field);
}

.so-ingress-row.is-conflict {
    border-color: var(--warn-line);
    background: var(--warn-soft);
}

.so-ingress-main {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.so-ingress-host {
    font-size: 12px;
    overflow-wrap: anywhere;
}

.so-ingress-context {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.so-ingress-targets {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 5px;
    color: var(--muted);
    font-size: 11px;
}

.so-ingress-targets li {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.so-activity-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 12px;
}

.so-activity-row {
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--field);
}

.so-activity-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
    font-size: 11.5px;
}

.so-activity-kind {
    color: var(--ink);
    font-weight: 600;
}

.so-activity-time,
.so-activity-duration {
    color: var(--muted);
}

.so-activity-detail {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

@media (max-width: 767px) {
    .stack-ops {
        padding: 12px 12px 16px;
    }

    .so-policy-grid {
        grid-template-columns: 1fr;
    }

    .so-checks {
        padding-top: 0;
    }
}
</style>
