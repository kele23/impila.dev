<template>
    <div class="stack-detail" :class="{ 'is-mobile': isMobile }">
        <template v-if="isMobile">
            <div class="m-detail">
                <div class="m-scroll">
                    <RouterLink to="/stacks" class="m-back">
                        <Icon name="arrow-left" :size="15" />
                        <span>{{ $t("appShell.nav.stacks") }}</span>
                    </RouterLink>
                    <template v-if="stack">
                        <header class="m-detail-head">
                            <div class="m-detail-top">
                                <h1>{{ stackName }}</h1>
                                <StackStatusChip :status="stack.status" />
                                <BaseBadge v-if="isManagedStack" tone="accent">{{ $t("stacks.managedBadge") }}</BaseBadge>
                                <BaseBadge v-for="tag in stack.tags ?? []" :key="tag" tone="neutral">{{ tag }}</BaseBadge>
                                <span class="m-head-spacer"></span>
                                <StackOverflowMenu
                                    v-if="canOperate && !isManagedStack"
                                    :disabled="busy"
                                    @deploy-build="onDeploy(true)"
                                    @update="onUpdate"
                                    @move="moveOpen = true"
                                    @backup="backupOpen = true"
                                    @down="onDown"
                                    @delete="onDelete"
                                />
                            </div>
                            <p class="m-detail-path mono" :title="composePath">{{ composePath }}</p>
                            <p class="m-detail-meta">
                                <span v-if="serviceCount > 0 || loaded">{{ serviceCountLabel }}</span>
                                <template v-if="endpointLabel">
                                    <span class="m-meta-sep" aria-hidden="true">·</span>
                                    <span>{{ endpointLabel }}</span>
                                </template>
                                <template v-if="backupStatusLoaded">
                                    <span class="m-meta-sep" aria-hidden="true">·</span>
                                    <BackupStatusBadge :status="backupStatus" data-cy="stack-backup-status" />
                                </template>
                                <BaseButton
                                    v-if="isAdmin && !isManagedStack"
                                    size="sm"
                                    variant="ghost"
                                    icon="edit"
                                    data-cy="edit-stack-tags"
                                    @click="tagsOpen = true"
                                >
                                    {{ $t("stackTags.edit") }}
                                </BaseButton>
                            </p>
                            <p v-if="isManagedStack" class="managed-lock" data-cy="managed-stack-notice">
                                <Icon name="shield" :size="13" />
                                <span>{{ managedNotice }}</span>
                                <RouterLink v-if="isManagedGateway" to="/gateway">
                                    {{ $t("stacks.managedNotice.openGateway") }}
                                </RouterLink>
                            </p>
                        </header>
                        <template v-if="canManage">
                            <div class="m-tabs">
                                <BaseTabs
                                    :model-value="activeTab"
                                    :tabs="tabs"
                                    :label="$t('stacks.tabs.label')"
                                    @update:model-value="setTab"
                                />
                            </div>
                            <div class="m-content" :class="'is-' + activeTab">
                                <div v-if="showOperation" class="m-op">
                                    <StackOperationPanel
                                        :running="operationRunning"
                                        :command="stack.operation?.command || ''"
                                        :output="operationOutput"
                                        :stopping="stopping"
                                        @stop="onStopOperation"
                                    />
                                </div>
                                <div v-if="loadError" class="inline-error" role="alert">
                                    <Icon name="alert" :size="15" />
                                    <span>{{ loadError }}</span>
                                    <BaseButton size="sm" variant="secondary" @click="retry">{{ $t("stacks.error.retry") }}</BaseButton>
                                </div>
                                <StackServicesTab
                                    v-if="activeTab === 'services'"
                                    :stack="stack"
                                    :services="serviceStatusMap"
                                    :docker-stats="stats"
                                    :busy="busy || !canOperate || isManagedStack"
                                    :loading="loading && serviceCount === 0"
                                    @start-service="onServiceAction('start', $event)"
                                    @stop-service="onServiceAction('stop', $event)"
                                    @restart-service="onServiceAction('restart', $event)"
                                />
                                <div v-if="composeMounted" v-show="activeTab === 'compose'" class="compose-panel">
                                    <StackComposeTab :stack="stack" :read-only="isManagedStack" />
                                </div>
                                <StackLogsTab v-if="activeTab === 'logs'" :stack="stack" />
                                <StackTerminalTab v-if="activeTab === 'terminal'" :stack="stack" />
                                <StackGatewayTab v-if="activeTab === 'balancing'" :stack="stack" :endpoint="endpoint" />
                                <StackOpsTab v-if="activeTab === 'ops' && isAdmin" :stack="stack" :endpoint="endpoint" />
                            </div>
                        </template>
                        <div v-else class="m-content">
                            <div class="panel notice-panel">{{ $t("stackNotManagedByDockgeMsg") }}</div>
                        </div>
                    </template>
                    <div v-else class="state-panel">
                        <template v-if="loading">
                            <BaseSpinner size="md" :label="$t('stacks.loading')" />
                            <p>{{ $t("stacks.loading") }}</p>
                        </template>
                        <template v-else>
                            <span class="state-icon"><Icon name="alert" :size="20" /></span>
                            <p class="state-title">{{ $t("stacks.error.notFound") }}</p>
                            <p class="state-text">{{ loadError || $t("stacks.error.notFoundBody", { name: stackName }) }}</p>
                            <div class="state-actions">
                                <BaseButton variant="secondary" icon="rotate" @click="retry">{{ $t("stacks.error.retry") }}</BaseButton>
                            </div>
                        </template>
                    </div>
                </div>
                <div
                    v-if="stack && canOperate && !isManagedStack"
                    class="m-actionbar"
                    role="group"
                    :aria-label="$t('stacks.header.actions')"
                >
                    <BaseButton
                        class="m-action"
                        variant="primary"
                        icon="play"
                        :loading="deploying"
                        :disabled="busy"
                        @click="onDeploy(false)"
                    >
                        {{ $t("deployStack") }}
                    </BaseButton>
                    <BaseButton
                        v-if="isActive"
                        class="m-action"
                        variant="secondary"
                        icon="rotate"
                        :loading="activeAction === 'restart'"
                        :disabled="busy"
                        @click="onRestart"
                    >
                        {{ $t("restartStack") }}
                    </BaseButton>
                    <BaseButton
                        v-else
                        class="m-action"
                        variant="secondary"
                        icon="play"
                        :loading="activeAction === 'start'"
                        :disabled="busy"
                        @click="onStart"
                    >
                        {{ $t("startStack") }}
                    </BaseButton>
                    <BaseButton
                        class="m-action stop-ghost"
                        variant="secondary"
                        icon="stop"
                        :loading="activeAction === 'stop'"
                        :disabled="busy || !isActive"
                        @click="onStop"
                    >
                        {{ $t("stopStack") }}
                    </BaseButton>
                </div>
            </div>
        </template>

        <template v-else>
            <div class="detail-pane">
                <template v-if="stack">
                    <header class="stack-head">
                        <div class="sh-main">
                            <div class="sh-title">
                                <h1>{{ stackName }}</h1>
                                <StackStatusChip :status="stack.status" />
                                <BaseBadge v-if="isManagedStack" tone="accent">{{ $t("stacks.managedBadge") }}</BaseBadge>
                                <BaseBadge v-if="endpointLabel" tone="neutral">{{ endpointLabel }}</BaseBadge>
                                <BaseBadge v-for="tag in stack.tags ?? []" :key="tag" tone="neutral">{{ tag }}</BaseBadge>
                                <BaseButton
                                    v-if="isAdmin && !isManagedStack"
                                    size="sm"
                                    variant="ghost"
                                    icon="edit"
                                    data-cy="edit-stack-tags"
                                    @click="tagsOpen = true"
                                >
                                    {{ $t("stackTags.edit") }}
                                </BaseButton>
                            </div>
                            <div class="sh-meta">
                                <span class="mono sh-path" :title="composePath">{{ composePath }}</span>
                                <template v-if="serviceCount > 0 || loaded">
                                    <span class="sh-sep" aria-hidden="true">·</span>
                                    <span>{{ serviceCountLabel }}</span>
                                </template>
                                <template v-if="backupStatusLoaded">
                                    <span class="sh-sep" aria-hidden="true">·</span>
                                    <BackupStatusBadge :status="backupStatus" data-cy="stack-backup-status" />
                                </template>
                                <template v-if="stack.operation">
                                    <span class="sh-sep" aria-hidden="true">·</span>
                                    <span class="sh-op">{{ $t("operationRunning") }}</span>
                                </template>
                            </div>
                            <p v-if="isManagedStack" class="managed-lock" data-cy="managed-stack-notice">
                                <Icon name="shield" :size="13" />
                                <span>{{ managedNotice }}</span>
                                <RouterLink v-if="isManagedGateway" to="/gateway">
                                    {{ $t("stacks.managedNotice.openGateway") }}
                                </RouterLink>
                            </p>
                        </div>
                        <div v-if="canOperate && !isManagedStack" class="sh-actions">
                            <BaseButton variant="primary" icon="play" :loading="deploying" :disabled="busy" @click="onDeploy(false)">
                                {{ $t("deployStack") }}
                            </BaseButton>
                            <BaseButton
                                v-if="isActive"
                                variant="secondary"
                                icon="rotate"
                                :loading="activeAction === 'restart'"
                                :disabled="busy"
                                @click="onRestart"
                            >
                                {{ $t("restartStack") }}
                            </BaseButton>
                            <BaseButton
                                v-else
                                variant="secondary"
                                icon="play"
                                :loading="activeAction === 'start'"
                                :disabled="busy"
                                @click="onStart"
                            >
                                {{ $t("startStack") }}
                            </BaseButton>
                            <BaseButton
                                v-if="isActive"
                                variant="secondary"
                                class="stop-ghost"
                                icon="stop"
                                :loading="activeAction === 'stop'"
                                :disabled="busy"
                                @click="onStop"
                            >
                                {{ $t("stopStack") }}
                            </BaseButton>
                            <StackOverflowMenu
                                :disabled="busy"
                                @deploy-build="onDeploy(true)"
                                @update="onUpdate"
                                @move="moveOpen = true"
                                @backup="backupOpen = true"
                                @down="onDown"
                                @delete="onDelete"
                            />
                        </div>
                    </header>
                    <template v-if="canManage">
                        <div class="tab-strip">
                            <BaseTabs :model-value="activeTab" :tabs="tabs" :label="$t('stacks.tabs.label')" @update:model-value="setTab" />
                            <div v-if="updatedAt > 0" class="tabs-right">
                                <span class="live">
                                    <span class="live-dot" aria-hidden="true"></span>
                                    <span>{{ liveLabel }}</span>
                                </span>
                            </div>
                        </div>
                        <div v-if="showOperation" class="detail-op">
                            <StackOperationPanel
                                :running="operationRunning"
                                :command="stack.operation?.command || ''"
                                :output="operationOutput"
                                :stopping="stopping"
                                @stop="onStopOperation"
                            />
                        </div>
                        <div class="detail-content" :class="'is-' + activeTab">
                            <div v-if="loadError" class="inline-error" role="alert">
                                <Icon name="alert" :size="15" />
                                <span>{{ loadError }}</span>
                                <BaseButton size="sm" variant="secondary" @click="retry">{{ $t("stacks.error.retry") }}</BaseButton>
                            </div>
                            <StackServicesTab
                                v-if="activeTab === 'services'"
                                :stack="stack"
                                :services="serviceStatusMap"
                                :docker-stats="stats"
                                :busy="busy || !canOperate || isManagedStack"
                                :loading="loading && serviceCount === 0"
                                @start-service="onServiceAction('start', $event)"
                                @stop-service="onServiceAction('stop', $event)"
                                @restart-service="onServiceAction('restart', $event)"
                            />
                            <div v-if="composeMounted" v-show="activeTab === 'compose'" class="compose-panel">
                                <StackComposeTab :stack="stack" :read-only="isManagedStack" />
                            </div>
                            <StackLogsTab v-if="activeTab === 'logs'" :stack="stack" />
                            <StackTerminalTab v-if="activeTab === 'terminal'" :stack="stack" />
                            <StackGatewayTab v-if="activeTab === 'balancing'" :stack="stack" :endpoint="endpoint" />
                            <StackOpsTab v-if="activeTab === 'ops' && isAdmin" :stack="stack" :endpoint="endpoint" />
                        </div>
                        <!--
                            DOCKED TERMINAL SLOT (lead integration): render
                            components/terminal/TerminalDock.vue here with :stack="stack".
                            Owned by the terminal worker; intentionally not imported yet.
                        -->
                        <div v-if="activeTab === 'services'" class="terminal-dock-slot">
                            <TerminalDock :stack="stack" />
                        </div>
                    </template>
                    <div v-else class="detail-content">
                        <div class="panel notice-panel">{{ $t("stackNotManagedByDockgeMsg") }}</div>
                    </div>
                </template>
                <div v-else class="state-panel detail-state">
                    <template v-if="loading">
                        <BaseSpinner size="md" :label="$t('stacks.loading')" />
                        <p>{{ $t("stacks.loading") }}</p>
                    </template>
                    <template v-else>
                        <span class="state-icon"><Icon name="alert" :size="20" /></span>
                        <p class="state-title">{{ $t("stacks.error.notFound") }}</p>
                        <p class="state-text">{{ loadError || $t("stacks.error.notFoundBody", { name: stackName }) }}</p>
                        <div class="state-actions">
                            <BaseButton variant="secondary" icon="rotate" @click="retry">{{ $t("stacks.error.retry") }}</BaseButton>
                            <RouterLink to="/stacks" class="btn btn-secondary">{{ $t("stacks.error.back") }}</RouterLink>
                        </div>
                    </template>
                </div>
            </div>
        </template>
        <StackTagsModal
            :open="tagsOpen"
            :endpoint="endpoint"
            :stack-name="stackName"
            :current-tags="stack?.tags ?? []"
            @close="tagsOpen = false"
            @saved="onTagsSaved"
        />
        <MoveStackModal :open="moveOpen" :stack-name="stackName" :source="endpoint" @close="moveOpen = false" />
        <BackupModal
            :open="backupOpen"
            :stack-name="stackName"
            :endpoint="endpoint"
            @close="backupOpen = false"
            @updated="onBackupUpdated"
        />
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { RUNNING, getComposeTerminalName } from "../../../common/util-common";
import { translateMessage, useI18n } from "../lib/i18n";
import { canManageStack, getMyAccess } from "../lib/access";
import { agentAck, onAgentEvent } from "../lib/socket";
import { nodeLabel, nodes } from "../stores/nodes";
import { confirm } from "../stores/confirm";
import {
    deleteStack,
    deployStack,
    downStack,
    getStack,
    getStackEntry,
    getStackOperation,
    restartStack,
    restartService,
    requestStackList,
    serviceStatusList,
    stackListUpdatedAt,
    stacks,
    backupStatusByEndpoint,
    backupStatusFor,
    refreshBackupStatuses,
    startStack,
    startService,
    stopStack,
    stopStackOperation,
    stopService,
    updateStack,
} from "../stores/stacks";
import { toastError } from "../stores/toasts";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import BaseTabs from "../components/ui/BaseTabs.vue";
import Icon from "../components/ui/Icon.vue";
import StackComposeTab from "../components/stacks/StackComposeTab.vue";
import StackGatewayTab from "../components/stacks/StackGatewayTab.vue";
import StackLogsTab from "../components/stacks/StackLogsTab.vue";
import StackOperationPanel from "../components/stacks/StackOperationPanel.vue";
import StackOpsTab from "../components/stacks/StackOpsTab.vue";
import StackOverflowMenu from "../components/stacks/StackOverflowMenu.vue";
import StackServicesTab from "../components/stacks/StackServicesTab.vue";
import StackStatusChip from "../components/stacks/StackStatusChip.vue";
import StackTerminalTab from "../components/stacks/StackTerminalTab.vue";
import StackTagsModal from "../components/stacks/StackTagsModal.vue";
import MoveStackModal from "../components/stacks/MoveStackModal.vue";
import BackupModal from "../components/stacks/BackupModal.vue";
import BackupStatusBadge from "../components/stacks/BackupStatusBadge.vue";
import TerminalDock from "../components/terminal/TerminalDock.vue";
import { useMobile } from "../components/stacks/useMobile";
import {
    composeFilePath,
    dockerStatsByEndpoint,
    parseComposeDisplay,
    readLocalComposeInput,
    refreshDockerStats,
    stripAnsi,
    suppressNextIndexAutoSelect,
} from "../components/stacks/stackWorkspace";
import type { LocalComposeInput } from "../components/stacks/stackWorkspace";
import type { BaseRes, MyAccessRes, ServiceStatusMap, StackInfo, TabItem } from "../lib/types";

type TabKey = "services" | "compose" | "logs" | "terminal" | "ops" | "balancing";
type ServiceActionKind = "start" | "stop" | "restart";

interface ReadOperationBufferRes extends BaseRes {
    buffer?: string;
}

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const isMobile = useMobile();

const stackName = computed(() => (typeof route.params.name === "string" ? route.params.name : ""));

/** Current node endpoint, or the unique endpoint that owns this stack name. */
const endpoint = computed(() => {
    if (getStackEntry(stackName.value, nodes.currentEndpoint)) {
        return nodes.currentEndpoint;
    }
    const matches = Object.values(stacks).filter((entry) => entry.name === stackName.value);
    if (matches.length === 1) {
        return matches[0].endpoint;
    }
    return nodes.currentEndpoint;
});

const stack = computed<StackInfo | null>(() => getStackEntry(stackName.value, endpoint.value) ?? null);
const backupStatus = computed(() => backupStatusFor(stackName.value, endpoint.value));
const backupStatusLoaded = computed(() => backupStatusByEndpoint[endpoint.value] !== undefined);

const loading = ref(true);
const loaded = ref(false);
const loadError = ref("");
const serviceStatusMap = ref<ServiceStatusMap>({});
const myAccess = ref<MyAccessRes | null>(null);
const tagsOpen = ref(false);
const moveOpen = ref(false);
const backupOpen = ref(false);
const activeTab = computed<TabKey>(() => {
    const raw = route.query.tab;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (
        value === "compose" ||
        value === "logs" ||
        value === "terminal" ||
        value === "services" ||
        value === "ops" ||
        value === "balancing"
    ) {
        return value;
    }
    return "services";
});
const composeMounted = ref(activeTab.value === "compose");

const displayData = computed(() => (stack.value ? parseComposeDisplay(stack.value) : null));
const stats = computed(() => dockerStatsByEndpoint[endpoint.value] ?? {});
const serviceCount = computed(() => {
    const parsed = displayData.value?.services.length ?? 0;
    if (parsed > 0) {
        return parsed;
    }
    return Object.keys(serviceStatusMap.value).length;
});
const serviceCountLabel = computed(() => t("stacks.serviceCount", serviceCount.value));
const composePath = computed(() => (stack.value ? composeFilePath(stack.value) : ""));
const endpointLabel = computed(() => (endpoint.value ? nodeLabel(endpoint.value) : ""));
const isActive = computed(() => stack.value?.status === RUNNING);
const canManage = computed(() => stack.value?.isManagedByDockge === true);
const isManagedStack = computed(() => stack.value?.managedKind != null);
const isManagedGateway = computed(() => stack.value?.managedKind === "gateway");
const managedNotice = computed(() => (isManagedGateway.value ? t("stacks.managedNotice.gateway") : t("stacks.managedNotice.other")));
const isAdmin = computed(() => myAccess.value?.role === "admin");
const canOperate = computed(() => canManage.value && canManageStack(myAccess.value, stack.value?.tags));

const tabs = computed<TabItem[]>(() => {
    const all: TabItem[] = [
        {
            key: "services",
            label: t("stacks.tabs.services"),
            count: loaded.value || serviceCount.value > 0 ? serviceCount.value : undefined,
            icon: "grid",
        },
        {
            key: "compose",
            label: t("compose"),
            icon: "code",
        },
        {
            key: "logs",
            label: t("stacks.tabs.logs"),
            icon: "list",
        },
        {
            key: "balancing",
            label: t("stacks.balancing.tab"),
            icon: "sliders",
        },
        {
            key: "terminal",
            label: t("terminal"),
            icon: "terminal",
        },
    ];
    if (isAdmin.value) {
        all.push({
            key: "ops",
            label: t("stacks.tabs.ops"),
            icon: "sliders",
        });
    }
    const visible = all.filter((tab) => tab.key !== "balancing" || (canOperate.value && !isManagedStack.value));
    return canOperate.value && !isManagedStack.value ? visible : visible.filter((tab) => tab.key !== "terminal");
});

const now = ref(Date.now());
const updatedAt = computed(() => stackListUpdatedAt[endpoint.value] ?? 0);
const liveLabel = computed(() => {
    if (!updatedAt.value) {
        return "";
    }
    const seconds = Math.max(0, Math.floor((now.value - updatedAt.value) / 1000));
    if (seconds <= 0) {
        return t("stacks.tabs.liveUpdatedNow");
    }
    return t("stacks.tabs.liveUpdated", {
        seconds,
    });
});

const operating = ref(false);
const localOperation = ref(false);
const showOperationPanel = ref(false);
const stopping = ref(false);
const operationOutput = ref("");
const actionBusy = ref(false);
const activeAction = ref("");
const operationRunning = computed(() => operating.value || !!stack.value?.operation);
const busy = computed(() => operationRunning.value || actionBusy.value);
const deploying = computed(() => activeAction.value === "deploy" || activeAction.value === "deploy-build");
const showOperation = computed(() => canManage.value && (operationRunning.value || showOperationPanel.value));
const composeTerminalName = computed(() => getComposeTerminalName(endpoint.value, stackName.value));

let emptyPolls = 0;
let operationTimer: ReturnType<typeof setInterval> | undefined;
let serviceTimer: ReturnType<typeof setTimeout> | undefined;
let statsTimer: ReturnType<typeof setTimeout> | undefined;
let nowTimer: ReturnType<typeof setInterval> | undefined;
let disposed = false;
let ending = false;
let attaching = false;
let attachedKey = "";
let offTerminalWrite: (() => void) | undefined;
let offTerminalExit: (() => void) | undefined;

function setTab(key: string): void {
    if (key !== "services" && key !== "compose" && key !== "logs" && key !== "terminal" && key !== "ops" && key !== "balancing") {
        return;
    }
    const query = {
        ...route.query,
    };
    if (key === "services") {
        delete query.tab;
    } else {
        query.tab = key;
    }
    void router.replace({
        query,
    });
}

watch(activeTab, (tab, previous) => {
    if (tab === "compose") {
        composeMounted.value = true;
    }
    if (previous === "compose" && tab !== "compose" && stackName.value) {
        // Pick up compose/.env edits saved from the editor tab.
        void loadStackData({
            silent: true,
        });
    }
});

async function pollServiceStatus(): Promise<void> {
    if (!stackName.value || !loaded.value) {
        return;
    }
    const res = await serviceStatusList(stackName.value, endpoint.value);
    if (!disposed && res.ok && res.serviceStatusList) {
        serviceStatusMap.value = res.serviceStatusList;
    }
}

function scheduleServiceStatus(): void {
    if (disposed) {
        return;
    }
    if (serviceTimer !== undefined) {
        clearTimeout(serviceTimer);
    }
    serviceTimer = setTimeout(async () => {
        serviceTimer = undefined;
        await pollServiceStatus();
        scheduleServiceStatus();
    }, 5000);
}

async function pollDockerStats(): Promise<void> {
    if (!stackName.value) {
        return;
    }
    await refreshDockerStats(endpoint.value);
}

function scheduleDockerStats(): void {
    if (disposed) {
        return;
    }
    if (statsTimer !== undefined) {
        clearTimeout(statsTimer);
    }
    statsTimer = setTimeout(async () => {
        statsTimer = undefined;
        await pollDockerStats();
        scheduleDockerStats();
    }, 5000);
}

function stopOperationWatch(): void {
    if (operationTimer !== undefined) {
        clearInterval(operationTimer);
        operationTimer = undefined;
    }
}

function startOperationWatch(): void {
    stopOperationWatch();
    operationTimer = setInterval(() => {
        void refreshOperationState();
    }, 2000);
}

function observeOperation(): void {
    const operation = stack.value?.operation;
    if (!operation) {
        return;
    }
    showOperationPanel.value = true;
    if (!operating.value) {
        operating.value = true;
        localOperation.value = false;
        stopping.value = false;
        emptyPolls = 0;
        startOperationWatch();
    }
    if (localOperation.value) {
        return;
    }
    const key = operation.startedAt + "|" + operation.command;
    if (attachedKey === key) {
        return;
    }
    attachedKey = key;
    void attachOperationTerminal();
}

async function attachOperationTerminal(): Promise<void> {
    if (attaching || !stackName.value) {
        return;
    }
    attaching = true;
    try {
        const res = await getStack(stackName.value, endpoint.value);
        if (disposed || !res.ok) {
            return;
        }
        const bufferRes = await agentAck<ReadOperationBufferRes>(endpoint.value, "terminalJoin", composeTerminalName.value);
        if (disposed || !bufferRes.ok || typeof bufferRes.buffer !== "string") {
            return;
        }
        operationOutput.value = stripAnsi(bufferRes.buffer);
    } finally {
        attaching = false;
    }
}

function onTerminalWrite(name: unknown, data: unknown): void {
    if (name !== composeTerminalName.value || typeof data !== "string" || data.length === 0) {
        return;
    }
    const cleaned = stripAnsi(data);
    if (!cleaned) {
        return;
    }
    operationOutput.value = (operationOutput.value + cleaned).slice(-20000);
    showOperationPanel.value = true;
}

function onTerminalExit(name: unknown): void {
    if (name === composeTerminalName.value) {
        void refreshOperationState();
    }
}

async function refreshOperationState(): Promise<void> {
    if (!stackName.value) {
        return;
    }
    const res = await getStackOperation(stackName.value, endpoint.value);
    if (disposed || !res || !res.ok) {
        return;
    }
    if (res.operation) {
        emptyPolls = 0;
        showOperationPanel.value = true;
        if (!operating.value) {
            operating.value = true;
            localOperation.value = false;
            startOperationWatch();
        }
        if (!localOperation.value) {
            const key = res.operation.startedAt + "|" + res.operation.command;
            if (attachedKey !== key) {
                attachedKey = key;
                void attachOperationTerminal();
            }
        }
        return;
    }
    emptyPolls += 1;
    if (!localOperation.value || emptyPolls >= 5) {
        await endOperation();
    }
}

function beginOperation(action: string): void {
    activeAction.value = action;
    operating.value = true;
    localOperation.value = true;
    stopping.value = false;
    emptyPolls = 0;
    attachedKey = "";
    showOperationPanel.value = true;
    operationOutput.value = "";
    startOperationWatch();
}

async function endOperation(): Promise<void> {
    if (ending) {
        return;
    }
    ending = true;
    try {
        stopOperationWatch();
        activeAction.value = "";
        stopping.value = false;
        let stillRunning = false;
        if (stackName.value) {
            const res = await getStackOperation(stackName.value, endpoint.value);
            stillRunning = !!(res.ok && res.operation);
        }
        if (disposed) {
            return;
        }
        localOperation.value = false;
        operating.value = stillRunning;
        emptyPolls = 0;
        attachedKey = "";
        if (stillRunning) {
            startOperationWatch();
        }
        if (loaded.value) {
            void pollServiceStatus();
            scheduleServiceStatus();
        }
    } finally {
        ending = false;
    }
}

async function loadStackData(options: { silent?: boolean } = {}): Promise<void> {
    if (!stackName.value) {
        loading.value = false;
        return;
    }
    if (!options.silent) {
        loading.value = true;
    }
    loadError.value = "";
    const res = await getStack(stackName.value, endpoint.value);
    if (disposed) {
        return;
    }
    loading.value = false;
    if (res.ok && res.stack) {
        loaded.value = true;
        void pollServiceStatus();
        scheduleServiceStatus();
        if (res.stack.operation) {
            observeOperation();
        }
    } else {
        const message = res.msg ? translateMessage(res.msg, res.msgi18n === true) : "";
        loadError.value = message || t("stacks.error.loadFailed");
    }
}

function retry(): void {
    void loadStackData();
}

watch(
    () => !!stack.value?.operation,
    (hasOperation) => {
        if (hasOperation) {
            observeOperation();
        }
    },
);

watch(endpoint, (next, previous) => {
    if (next === previous || !stackName.value) {
        return;
    }
    loaded.value = false;
    serviceStatusMap.value = {};
    void loadStackData();
});

watch(
    () => nodes.currentEndpoint,
    (next, previous) => {
        if (next === previous || !stackName.value) {
            return;
        }
        if (getStackEntry(stackName.value, next)) {
            return;
        }
        // The selected node has no stack with this name: show its stacks.
        void router.push("/stacks");
    },
);

async function runStackOperation(action: string, runner: () => Promise<BaseRes>): Promise<void> {
    activeAction.value = action;
    beginOperation(action);
    try {
        await runner();
    } finally {
        await endOperation();
    }
}

function onStart(): void {
    if (busy.value) {
        return;
    }
    void runStackOperation("start", () => startStack(stackName.value, endpoint.value));
}

function onRestart(): void {
    if (busy.value) {
        return;
    }
    void runStackOperation("restart", () => restartStack(stackName.value, endpoint.value));
}

function onStop(): void {
    if (busy.value) {
        return;
    }
    void runStackOperation("stop", () => stopStack(stackName.value, endpoint.value));
}

function onUpdate(): void {
    if (busy.value) {
        return;
    }
    void runStackOperation("update", () => updateStack(stackName.value, endpoint.value));
}

async function onDown(): Promise<void> {
    if (busy.value) {
        return;
    }
    const ok = await confirm({
        title: t("stacks.confirm.downTitle"),
        message: t("stacks.confirm.downBody", {
            name: stackName.value,
        }),
        confirmLabel: t("downStack"),
        cancelLabel: t("cancel"),
        danger: true,
    });
    if (!ok || busy.value) {
        return;
    }
    void runStackOperation("down", () => downStack(stackName.value, endpoint.value));
}

async function onDelete(): Promise<void> {
    if (busy.value) {
        return;
    }
    const ok = await confirm({
        title: t("stacks.confirm.deleteTitle"),
        message: t("stacks.confirm.deleteBody", {
            name: stackName.value,
        }),
        confirmLabel: t("deleteStack"),
        cancelLabel: t("cancel"),
        danger: true,
    });
    if (!ok || busy.value) {
        return;
    }
    actionBusy.value = true;
    activeAction.value = "delete";
    try {
        const res = await deleteStack(stackName.value, endpoint.value);
        if (res.ok) {
            suppressNextIndexAutoSelect();
            void router.push("/stacks");
        }
    } finally {
        actionBusy.value = false;
        if (activeAction.value === "delete") {
            activeAction.value = "";
        }
    }
}

async function onDeploy(build = false): Promise<void> {
    if (busy.value || !stack.value) {
        return;
    }
    const action = build ? "deploy-build" : "deploy";
    activeAction.value = action;
    actionBusy.value = true;
    let started = false;
    try {
        let input: LocalComposeInput | null = null;
        if (endpoint.value === "") {
            input = await readLocalComposeInput(stack.value);
        } else {
            const fresh = await getStack(stackName.value, endpoint.value);
            const target = fresh.ok && fresh.stack ? fresh.stack : stack.value;
            if (target && target.composeYAML && target.composeYAML.trim()) {
                input = {
                    yaml: target.composeYAML,
                    env: target.composeENV ?? "",
                };
            }
        }
        if (!input) {
            toastError(t("stacks.error.noCompose"));
            return;
        }
        actionBusy.value = false;
        beginOperation(action);
        started = true;
        await deployStack(stackName.value, input.yaml, input.env, false, build, endpoint.value);
    } finally {
        actionBusy.value = false;
        if (started) {
            await endOperation();
        } else if (activeAction.value === action) {
            activeAction.value = "";
        }
    }
}

async function onStopOperation(): Promise<void> {
    if (stopping.value || !stackName.value) {
        return;
    }
    stopping.value = true;
    const res = await stopStackOperation(stackName.value, endpoint.value);
    if (!res.ok) {
        stopping.value = false;
    }
}

async function onServiceAction(kind: ServiceActionKind, service: string): Promise<void> {
    if (busy.value) {
        return;
    }
    const action = "service-" + kind;
    activeAction.value = action;
    beginOperation(action);
    try {
        if (kind === "start") {
            await startService(stackName.value, service, endpoint.value);
        } else if (kind === "stop") {
            await stopService(stackName.value, service, endpoint.value);
        } else {
            await restartService(stackName.value, service, endpoint.value);
        }
    } finally {
        await endOperation();
    }
}

onMounted(() => {
    nowTimer = setInterval(() => {
        now.value = Date.now();
    }, 1000);
    offTerminalWrite = onAgentEvent("terminalWrite", onTerminalWrite);
    offTerminalExit = onAgentEvent("terminalExit", onTerminalExit);
    void loadStackData();
    void loadAccess();
    void pollDockerStats();
    scheduleDockerStats();
});

watch(
    [endpoint, stackName],
    ([value]) => {
        void refreshBackupStatuses(value);
    },
    { immediate: true },
);

async function loadAccess(): Promise<void> {
    const res = await getMyAccess();
    if (res.ok) {
        myAccess.value = res;
    }
}

function onTagsSaved(): void {
    void requestStackList(endpoint.value, { silent: true });
}

function onBackupUpdated(): void {
    void requestStackList(endpoint.value, { silent: true });
}

onBeforeUnmount(() => {
    disposed = true;
    if (serviceTimer !== undefined) {
        clearTimeout(serviceTimer);
    }
    if (statsTimer !== undefined) {
        clearTimeout(statsTimer);
    }
    if (nowTimer !== undefined) {
        clearInterval(nowTimer);
    }
    stopOperationWatch();
    offTerminalWrite?.();
    offTerminalExit?.();
    if (stackName.value) {
        void agentAck(endpoint.value, "leaveCombinedTerminal", stackName.value);
    }
});
</script>

<style scoped>
.stack-detail {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
}

.stack-detail.is-mobile {
    display: block;
    height: auto;
}

.detail-pane {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    height: 100%;
    background: var(--canvas);
}

.detail-state {
    flex: 1 1 auto;
}

.stack-head {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px 16px;
    padding: 16px 20px 12px;
    background: var(--surface);
    border-bottom: 1px solid var(--line);
}

.sh-main {
    flex: 1 1 220px;
    min-width: 0;
}

.sh-title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
}

.sh-title h1 {
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.012em;
    line-height: 1.2;
    overflow-wrap: anywhere;
}

.sh-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
    color: var(--muted);
    font-size: 11.5px;
}

.sh-path {
    max-width: 100%;
    color: var(--ink);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.sh-sep {
    color: var(--subtle);
}

.sh-op {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--warn);
}

.sh-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    flex: none;
}

.stop-ghost {
    color: var(--ink);
}

.stop-ghost:hover {
    background: var(--err-soft);
    border-color: var(--err-line);
    color: var(--err);
}

.tab-strip {
    flex: none;
    display: flex;
    align-items: center;
    height: 40px;
    padding: 0 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--line);
}

.tab-strip :deep(.tabs) {
    flex: 1;
    min-width: 0;
    height: 100%;
    border-bottom: 0;
}

.tabs-right {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: none;
    margin-left: auto;
    padding-left: 12px;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.live {
    display: inline-flex;
    align-items: center;
    gap: 4px;
}

.live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ok);
}

.detail-op {
    flex: none;
    padding: 12px 20px 0;
}

.detail-content {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 20px;
}

.detail-content.is-compose {
    padding: 16px 20px;
}

.detail-content.is-logs,
.detail-content.is-terminal {
    padding: 12px 20px;
}

.terminal-dock-slot:empty {
    display: none;
}

.inline-error {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.inline-error .btn {
    flex: none;
    margin-left: auto;
}

.notice-panel {
    padding: 16px;
    color: var(--muted);
    font-size: 13px;
}

.compose-panel {
    min-width: 0;
}

.state-panel {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 40px 20px;
    color: var(--muted);
    font-size: 12.5px;
    text-align: center;
}

.state-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--raised);
    color: var(--muted);
}

.state-title {
    color: var(--ink);
    font-size: 14px;
    font-weight: 600;
}

.state-text {
    max-width: 48ch;
    margin: 0;
    color: var(--muted);
    font-size: 12px;
}

.state-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 8px;
}

/* ---------- mobile ---------- */
.m-detail {
    display: flex;
    flex-direction: column;
    height: calc(100vh - var(--topbar-height));
    height: calc(100dvh - var(--topbar-height));
    min-width: 0;
    background: var(--canvas);
}

.m-scroll {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
}

.m-back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 40px;
    margin-left: 4px;
    padding: 0 12px 0 8px;
    color: var(--muted);
    font-size: 12.5px;
}

.m-back:hover {
    color: var(--ink);
}

.m-detail-head {
    padding: 0 16px 12px;
}

.m-detail-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
}

.m-detail-top h1 {
    min-width: 0;
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
    overflow-wrap: anywhere;
}

.m-head-spacer {
    flex: 1 1 auto;
}

.m-detail-path {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.m-detail-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.m-meta-sep {
    color: var(--subtle);
}

.m-tabs {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: stretch;
    height: 44px;
    padding: 0 8px;
    background: var(--surface);
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
}

.m-tabs :deep(.tabs) {
    flex: 1;
    height: 100%;
    gap: 0;
    border-bottom: 0;
}

.m-tabs :deep(.tab) {
    flex: 1;
    justify-content: center;
    padding: 0 4px;
    gap: 4px;
    font-size: 12.5px;
}

.m-tabs :deep(.tab .icon) {
    display: none;
}

.m-tabs :deep(.tab.is-active::after) {
    left: 12px;
    right: 12px;
}

.m-content {
    padding: 12px;
    min-width: 0;
}

.m-content.is-compose {
    padding: 0;
}

.m-op {
    margin-bottom: 12px;
}

.m-actionbar {
    position: sticky;
    bottom: 0;
    z-index: 30;
    flex: none;
    display: flex;
    gap: 8px;
    padding: 12px 12px calc(12px + env(safe-area-inset-bottom, 0px));
    background: var(--surface);
    border-top: 1px solid var(--line);
}

.m-actionbar .m-action {
    flex: 1 1 0;
    min-width: 0;
    height: 44px;
    padding: 0 8px;
    font-size: 13px;
}

@media (max-width: 1023px) {
    .tabs-right {
        display: none;
    }

    .stack-head {
        padding: 12px 16px;
    }

    .detail-content {
        padding: 12px 16px 16px;
    }

    .detail-op {
        padding: 12px 16px 0;
    }
}
</style>

<style scoped>
.managed-lock {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: 8px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface-2, transparent);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
}
.managed-lock a {
    color: var(--accent);
    font-weight: 550;
    text-decoration: none;
}
.managed-lock a:hover {
    text-decoration: underline;
}
</style>
