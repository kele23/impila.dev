<template>
    <div class="dash-page">
        <header class="page-head">
            <div>
                <h1>{{ $t("appShell.nav.dashboard") }}</h1>
                <p class="page-sub">
                    <span>{{ $t("dashboard.subtitle") }}</span>
                    <template v-if="updatedText">
                        <span class="sep" aria-hidden="true">·</span>
                        <span>{{ $t("dashboard.updatedAgo", { time: updatedText }) }}</span>
                    </template>
                </p>
            </div>
            <div class="page-actions">
                <BaseButton variant="secondary" icon="rotate" :loading="refreshing" @click="refreshAll">
                    {{ $t("dashboard.refresh") }}
                </BaseButton>
                <RouterLink :to="newStackRoute" class="btn btn-primary">
                    <Icon name="plus" :size="14" />
                    <span>{{ $t("compose") }}</span>
                </RouterLink>
            </div>
        </header>

        <section class="stat-strip" :aria-label="$t('dashboard.hostSummary')">
            <HostStatTile
                :label="$t('CPU')"
                icon="cpu"
                :state="statsState"
                :value="cpuValue"
                unit="%"
                :bar="cpuBar"
                :loading-text="$t('dashboard.loading')"
                :error-text="$t('dashboard.statsUnavailable')"
            >
                <template #sub>{{ $t("dashboard.cpuSub") }}</template>
            </HostStatTile>
            <HostStatTile
                :label="$t('memory')"
                icon="memory"
                :state="statsState"
                :value="memValue"
                :unit="memUnit"
                :bar="memHasLimit ? memPercent : null"
                :loading-text="$t('dashboard.loading')"
                :error-text="$t('dashboard.statsUnavailable')"
            >
                <template #sub>{{ memSub }}</template>
            </HostStatTile>
            <HostStatTile
                :label="$t('dashboard.containers')"
                icon="server"
                :state="statsState"
                :value="containerValue"
                :units="containerUnits"
                :loading-text="$t('dashboard.loading')"
                :error-text="$t('dashboard.statsUnavailable')"
            >
                <template #sub>{{ $t("dashboard.containersSub") }}</template>
            </HostStatTile>
            <HostStatTile
                :label="$t('appShell.nav.stacks')"
                icon="grid"
                :state="stacksState"
                :value="stacksValue"
                :units="stackUnits"
                :loading-text="$t('dashboard.loading')"
                :error-text="$t('dashboard.stacksUnavailable')"
            >
                <template #sub>
                    <template v-if="stackSummary.length > 0">
                        <template v-for="(segment, index) in stackSummary" :key="segment.key">
                            <span v-if="index > 0" class="sep" aria-hidden="true"> · </span>
                            <span class="summary-dot" :class="'tone-' + segment.tone" aria-hidden="true"></span>{{ segment.text }}
                        </template>
                    </template>
                    <template v-else>{{ $t("dashboard.noStacks") }}</template>
                </template>
            </HostStatTile>
        </section>

        <div class="dash-grid">
            <div class="dash-col">
                <StacksOverview :stacks="currentStacks" :state="stacksState" @retry="retryStacks" />
            </div>
            <div class="dash-col">
                <DashboardPanel>
                    <template #title>{{ $t("dashboard.quickActions") }}</template>
                    <div class="quick-grid">
                        <RouterLink :to="newStackRoute" class="q-btn">
                            <Icon name="plus" :size="15" class="q-ico" />
                            <span>{{ $t("dashboard.newStack") }}</span>
                        </RouterLink>
                        <RouterLink to="/stacks" class="q-btn">
                            <Icon name="layers" :size="15" class="q-ico" />
                            <span>{{ $t("dashboard.openWorkspace") }}</span>
                        </RouterLink>
                    </div>
                </DashboardPanel>
                <AgentPanel />
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { CREATED_FILE, CREATED_STACK, EXITED, RUNNING } from "../../../common/util-common";
import { aggregateDockerStats, formatBytes } from "../../util-hoststats";
import type { HostStats } from "../../util-hoststats";
import AgentPanel from "../components/dashboard/AgentPanel.vue";
import DashboardPanel from "../components/dashboard/DashboardPanel.vue";
import HostStatTile from "../components/dashboard/HostStatTile.vue";
import StacksOverview from "../components/dashboard/StacksOverview.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import Icon from "../components/ui/Icon.vue";
import { formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { connection } from "../lib/socket";
import type { StackInfo } from "../lib/types";
import { agents } from "../stores/agents";
import { dockerStats, requestStackList, stackListUpdatedAt, stacksForEndpoint } from "../stores/stacks";

type TileState = "loading" | "ready" | "error";

interface StackCounts {
    active: number;
    inactive: number;
    exited: number;
    unknown: number;
}

interface StackSummarySegment {
    key: string;
    tone: string;
    text: string;
}

const HOST_STATS_POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 10000;
const CLOCK_TICK_MS = 1000;

const { t } = useI18n();

const newStackRoute = {
    path: "/stacks",
    query: { new: "1" },
};

const endpoint = computed<string>(() => agents.currentEndpoint);
const currentStacks = computed<StackInfo[]>(() => stacksForEndpoint(endpoint.value));

const hostStats = ref<HostStats | null>(null);
const statsError = ref(false);
const lastStatsAt = ref(0);
const stacksError = reactive<Record<string, boolean>>({});
const refreshing = ref(false);
const now = ref(Date.now());

let statsSeq = 0;
let statsPending = false;
let statsTimeout: ReturnType<typeof setTimeout> | null = null;
let statsPoll: ReturnType<typeof setInterval> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let stacksTimeout: ReturnType<typeof setTimeout> | null = null;

function clearStacksTimeout(): void {
    if (stacksTimeout !== null) {
        clearTimeout(stacksTimeout);
        stacksTimeout = null;
    }
}

function invalidateStatsRequest(): void {
    statsSeq += 1;
    statsPending = false;
    if (statsTimeout !== null) {
        clearTimeout(statsTimeout);
        statsTimeout = null;
    }
}

async function loadHostStats(): Promise<void> {
    if (statsPending) {
        return;
    }
    statsPending = true;
    const requestEndpoint = endpoint.value;
    const seq = ++statsSeq;
    if (statsTimeout !== null) {
        clearTimeout(statsTimeout);
    }
    statsTimeout = setTimeout(() => {
        statsTimeout = null;
        if (seq === statsSeq) {
            statsError.value = true;
            statsPending = false;
        }
    }, REQUEST_TIMEOUT_MS);
    const res = await dockerStats(requestEndpoint);
    if (seq !== statsSeq) {
        return;
    }
    statsPending = false;
    if (statsTimeout !== null) {
        clearTimeout(statsTimeout);
        statsTimeout = null;
    }
    if (requestEndpoint !== endpoint.value) {
        return;
    }
    if (res.ok && res.dockerStats) {
        hostStats.value = aggregateDockerStats(res.dockerStats);
        statsError.value = false;
        lastStatsAt.value = Date.now();
    } else {
        statsError.value = true;
    }
}

async function loadStacks(options: { silent?: boolean } = {}): Promise<void> {
    const requestEndpoint = endpoint.value;
    clearStacksTimeout();
    const timeoutPromise = new Promise<null>((resolve) => {
        stacksTimeout = setTimeout(() => {
            stacksTimeout = null;
            if (endpoint.value === requestEndpoint && stackListUpdatedAt[requestEndpoint] === undefined) {
                stacksError[requestEndpoint] = true;
            }
            resolve(null);
        }, REQUEST_TIMEOUT_MS);
    });
    const res = await Promise.race([requestStackList(requestEndpoint, options), timeoutPromise]);
    if (res === null || requestEndpoint !== endpoint.value) {
        return;
    }
    if (res.ok) {
        stacksError[requestEndpoint] = false;
        if (stackListUpdatedAt[requestEndpoint] !== undefined) {
            clearStacksTimeout();
        }
    } else if (stackListUpdatedAt[requestEndpoint] === undefined) {
        stacksError[requestEndpoint] = true;
        clearStacksTimeout();
    }
}

async function refreshAll(): Promise<void> {
    if (refreshing.value) {
        return;
    }
    refreshing.value = true;
    const requestEndpoint = endpoint.value;
    stacksError[requestEndpoint] = false;
    invalidateStatsRequest();
    try {
        await Promise.all([loadStacks(), loadHostStats()]);
    } finally {
        refreshing.value = false;
    }
}

function retryStacks(): void {
    const requestEndpoint = endpoint.value;
    stacksError[requestEndpoint] = false;
    void loadStacks();
}

const statsState = computed<TileState>(() => {
    if (statsError.value) {
        return "error";
    }
    if (hostStats.value === null) {
        return "loading";
    }
    return "ready";
});

const stacksState = computed<TileState>(() => {
    if (stackListUpdatedAt[endpoint.value] !== undefined) {
        return "ready";
    }
    if (stacksError[endpoint.value]) {
        return "error";
    }
    return "loading";
});

const cpuValue = computed<string>(() => (hostStats.value?.cpuPercent ?? 0).toFixed(1));
const cpuBar = computed<number>(() => Math.min(100, Math.max(0, hostStats.value?.cpuPercent ?? 0)));

const memLimit = computed<number>(() => hostStats.value?.memLimitBytes ?? 0);
const memUsed = computed<number>(() => hostStats.value?.memUsedBytes ?? 0);
const memHasLimit = computed<boolean>(() => memLimit.value > 0);
const memPercent = computed<number>(() => {
    if (!memHasLimit.value) {
        return 0;
    }
    return Math.min(100, Math.max(0, (memUsed.value / memLimit.value) * 100));
});
const memValue = computed<string>(() => (memHasLimit.value ? formatBytes(memUsed.value) : t("notAvailableShort")));
const memUnit = computed<string>(() => (memHasLimit.value ? "/ " + formatBytes(memLimit.value) : ""));
const memSub = computed<string>(() => {
    if (!memHasLimit.value) {
        return t("dashboard.memoryUnavailable");
    }
    const free = Math.max(0, memLimit.value - memUsed.value);
    return t("dashboard.memorySub", {
        percent: memPercent.value.toFixed(0) + "%",
        free: formatBytes(free),
    });
});

const containerCount = computed<number>(() => hostStats.value?.containerCount ?? 0);
const containerValue = computed<string>(() => String(containerCount.value));
const containerUnits = computed<string[]>(() => Array.from({ length: containerCount.value }, () => "on"));

const stackCounts = computed<StackCounts>(() => {
    const counts: StackCounts = {
        active: 0,
        inactive: 0,
        exited: 0,
        unknown: 0,
    };
    for (const stack of currentStacks.value) {
        if (stack.status === RUNNING) {
            counts.active += 1;
        } else if (stack.status === CREATED_FILE || stack.status === CREATED_STACK) {
            counts.inactive += 1;
        } else if (stack.status === EXITED) {
            counts.exited += 1;
        } else {
            counts.unknown += 1;
        }
    }
    return counts;
});

const stackSummary = computed<StackSummarySegment[]>(() => {
    const counts = stackCounts.value;
    const segments: StackSummarySegment[] = [];
    if (counts.active > 0) {
        segments.push({
            key: "active",
            tone: "ok",
            text: counts.active + " " + t("active"),
        });
    }
    if (counts.inactive > 0) {
        segments.push({
            key: "inactive",
            tone: "mute",
            text: counts.inactive + " " + t("inactive"),
        });
    }
    if (counts.exited > 0) {
        segments.push({
            key: "exited",
            tone: "warn",
            text: counts.exited + " " + t("exited"),
        });
    }
    if (counts.unknown > 0) {
        segments.push({
            key: "unknown",
            tone: "err",
            text: counts.unknown + " " + t("dashboard.status.unknown"),
        });
    }
    return segments;
});

const stackUnits = computed<string[]>(() =>
    currentStacks.value.map((stack) => {
        if (stack.status === RUNNING) {
            return "ok";
        }
        if (stack.status === EXITED) {
            return "warn";
        }
        return "mute";
    }),
);

const stacksValue = computed<string>(() => String(currentStacks.value.length));

const lastUpdated = computed<number>(() => {
    const stackUpdated = stackListUpdatedAt[endpoint.value] ?? 0;
    return Math.max(stackUpdated, lastStatsAt.value);
});

const updatedText = computed<string>(() => {
    if (lastUpdated.value <= 0) {
        return "";
    }
    return formatDuration(Math.max(0, now.value - lastUpdated.value));
});

watch(endpoint, () => {
    invalidateStatsRequest();
    hostStats.value = null;
    statsError.value = false;
    lastStatsAt.value = 0;
    const requestEndpoint = endpoint.value;
    stacksError[requestEndpoint] = false;
    void loadStacks({ silent: true });
    void loadHostStats();
});

watch(
    () => connection.connected,
    (connected) => {
        if (!connected) {
            return;
        }
        invalidateStatsRequest();
        void loadStacks({ silent: true });
        void loadHostStats();
    },
);

onMounted(() => {
    void loadHostStats();
    void loadStacks({ silent: true });
    statsPoll = setInterval(() => {
        void loadHostStats();
    }, HOST_STATS_POLL_MS);
    clockTimer = setInterval(() => {
        now.value = Date.now();
    }, CLOCK_TICK_MS);
});

onBeforeUnmount(() => {
    invalidateStatsRequest();
    if (statsPoll !== null) {
        clearInterval(statsPoll);
        statsPoll = null;
    }
    if (clockTimer !== null) {
        clearInterval(clockTimer);
        clockTimer = null;
    }
    clearStacksTimeout();
});
</script>

<style scoped>
.dash-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 20px 24px 26px;
}

.page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.page-head h1 {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
}

.page-sub {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.sep {
    opacity: 0.7;
}

.page-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.stat-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--line);
    overflow: hidden;
}

.dash-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr);
    gap: 14px;
    align-items: start;
}

.dash-col {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.quick-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 12px;
}

.q-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 36px;
    min-width: 0;
    padding: 0 10px;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--canvas);
    color: var(--ink);
    font-size: 12px;
    font-weight: 500;
    text-align: left;
    white-space: nowrap;
    transition:
        background 0.16s ease,
        border-color 0.16s ease,
        color 0.16s ease;
}

.q-btn:hover {
    border-color: var(--accent-line);
    background: var(--accent-soft);
    color: var(--ink);
}

.q-btn .q-ico {
    color: var(--muted);
}

.q-btn:hover .q-ico {
    color: var(--accent);
}

.q-btn > span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
}

.summary-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    margin-right: 4px;
    border-radius: 50%;
    background: var(--subtle);
}

.summary-dot.tone-ok {
    background: var(--ok);
}

.summary-dot.tone-warn {
    background: var(--warn);
}

.summary-dot.tone-mute {
    background: var(--subtle);
}

.summary-dot.tone-err {
    background: var(--err);
}

@media (max-width: 900px) {
    .dash-page {
        gap: 12px;
        padding: 14px 12px 22px;
    }

    .page-head {
        align-items: center;
        gap: 10px;
    }

    .page-actions .btn {
        height: 40px;
    }

    .stat-strip {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .dash-grid {
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
    }

    .dash-col {
        gap: 12px;
    }

    .q-btn {
        height: 40px;
    }
}

@media (max-width: 420px) {
    .quick-grid {
        grid-template-columns: 1fr;
    }
}
</style>
