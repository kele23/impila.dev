<template>
    <div v-if="!isMobile" class="services-view">
        <div v-if="loading && rows.length === 0" class="state-panel">
            <BaseSpinner size="md" :label="$t('stacks.loading')" />
            <p>{{ $t("stacks.loading") }}</p>
        </div>
        <template v-else-if="rows.length === 0">
            <div class="panel empty-panel">
                <BaseEmptyState icon="boxes" :title="$t('stacks.services.empty')" :description="$t('stacks.services.emptyHint')" />
            </div>
        </template>
        <template v-else>
            <div class="svc-table" :class="{ 'has-actions': canManage }" role="table" :aria-label="$t('stacks.services.tableLabel')">
                <div class="svc-head" role="row">
                    <span role="columnheader">{{ $t("stacks.services.colService") }}</span>
                    <span role="columnheader">{{ $t("stacks.services.colImage") }}</span>
                    <span role="columnheader">{{ $t("stacks.services.colState") }}</span>
                    <span role="columnheader">{{ $t("stacks.services.colPort") }}</span>
                    <span class="num" role="columnheader">{{ $t("stacks.services.colCpu") }}</span>
                    <span class="num" role="columnheader">{{ $t("stacks.services.colMemory") }}</span>
                    <span v-if="canManage" role="columnheader" aria-hidden="true"></span>
                </div>
                <div v-for="row in rows" :key="row.name" class="svc-row" role="row">
                    <div class="svc-name" role="cell">
                        <span class="svc-ico"><Icon name="boxes" :size="15" /></span>
                        <span class="svc-id">
                            <span class="n">{{ row.name }}</span>
                            <span v-if="row.container" class="c mono">{{ row.container }}</span>
                        </span>
                    </div>
                    <span class="svc-image mono" role="cell" :title="row.image">{{ row.image || "—" }}</span>
                    <span class="svc-state" role="cell">
                        <BaseBadge v-if="row.state" :tone="row.stateTone" dot>{{ row.stateLabel }}</BaseBadge>
                        <span v-else class="svc-missing">—</span>
                    </span>
                    <span class="svc-port mono" role="cell">
                        <template v-if="row.portLinks.length > 0">
                            <span v-for="(port, index) in row.portLinks" :key="port.text + index" class="svc-port-item">
                                <a
                                    v-if="port.url"
                                    :href="port.url"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="svc-port-link"
                                >{{ port.text }}</a>
                                <span v-else>{{ port.text }}</span>
                            </span>
                        </template>
                        <span v-else class="svc-missing">—</span>
                    </span>
                    <span class="svc-num mono" role="cell">{{ row.cpu }}</span>
                    <span class="svc-num mono" role="cell">{{ row.memory }}</span>
                    <span v-if="canManage" class="svc-actions" role="cell">
                        <button
                            type="button"
                            class="icon-btn"
                            :aria-label="t('stacks.services.actionsFor', { name: row.name })"
                            :title="t('stacks.services.actionsFor', { name: row.name })"
                            :disabled="busy"
                            aria-haspopup="menu"
                            :aria-expanded="openMenu === row.name ? 'true' : 'false'"
                            @click.stop="toggleMenu(row.name)"
                        >
                            <MoreIcon :size="16" />
                        </button>
                        <div v-if="openMenu === row.name" class="svc-menu" role="menu" :aria-label="t('stacks.services.actions')">
                            <button
                                v-for="action in menuActions(row)"
                                :key="action.kind"
                                type="button"
                                role="menuitem"
                                class="svc-menu-item"
                                :class="{ 'is-danger': action.kind === 'stop' }"
                                :disabled="busy"
                                @click="runAction(action.kind, row.name)"
                            >
                                <Icon :name="action.icon" :size="14" />
                                <span>{{ $t(action.labelKey) }}</span>
                            </button>
                        </div>
                    </span>
                </div>
            </div>

            <dl class="stack-info">
                <div v-for="cell in infoCells" :key="cell.key" class="si-cell">
                    <dt class="label">{{ cell.label }}</dt>
                    <dd class="v" :title="cell.value">{{ cell.value }}</dd>
                </div>
            </dl>
        </template>
    </div>

    <div v-else class="services-mobile">
        <div v-if="loading && rows.length === 0" class="state-panel">
            <BaseSpinner size="md" :label="$t('stacks.loading')" />
            <p>{{ $t("stacks.loading") }}</p>
        </div>
        <template v-else-if="rows.length === 0">
            <div class="panel empty-panel">
                <BaseEmptyState icon="boxes" :title="$t('stacks.services.empty')" :description="$t('stacks.services.emptyHint')" />
            </div>
        </template>
        <div v-else class="m-svcs">
            <article v-for="row in rows" :key="row.name" class="m-svc">
                <div class="m-svc-top">
                    <span class="svc-ico"><Icon name="boxes" :size="15" /></span>
                    <span class="m-svc-name">{{ row.name }}</span>
                    <BaseBadge v-if="row.state" :tone="row.stateTone" dot>{{ row.stateLabel }}</BaseBadge>
                    <span v-if="canManage" class="svc-actions">
                        <button
                            type="button"
                            class="icon-btn"
                            :aria-label="t('stacks.services.actionsFor', { name: row.name })"
                            :title="t('stacks.services.actionsFor', { name: row.name })"
                            :disabled="busy"
                            aria-haspopup="menu"
                            :aria-expanded="openMenu === row.name ? 'true' : 'false'"
                            @click.stop="toggleMenu(row.name)"
                        >
                            <MoreIcon :size="16" />
                        </button>
                        <div v-if="openMenu === row.name" class="svc-menu is-mobile" role="menu" :aria-label="t('stacks.services.actions')">
                            <button
                                v-for="action in menuActions(row)"
                                :key="action.kind"
                                type="button"
                                role="menuitem"
                                class="svc-menu-item"
                                :class="{ 'is-danger': action.kind === 'stop' }"
                                :disabled="busy"
                                @click="runAction(action.kind, row.name)"
                            >
                                <Icon :name="action.icon" :size="14" />
                                <span>{{ $t(action.labelKey) }}</span>
                            </button>
                        </div>
                    </span>
                </div>
                <p class="m-svc-img mono">{{ row.image || "—" }}</p>
                <dl class="m-facts">
                    <div>
                        <dt>{{ $t("stacks.services.colPort") }}</dt>
                        <dd class="mono">{{ portsText(row) }}</dd>
                    </div>
                    <div>
                        <dt>{{ $t("stacks.services.colCpu") }}</dt>
                        <dd class="mono">{{ row.cpu }}</dd>
                    </div>
                    <div>
                        <dt>{{ $t("stacks.services.colMemory") }}</dt>
                        <dd class="mono">{{ row.memory }}</dd>
                    </div>
                </dl>
            </article>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { parseDockerPort } from "../../../../../common/util-common";
import { useI18n } from "../../lib/i18n";
import { appInfo } from "../../stores/app-info";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import MoreIcon from "./MoreIcon.vue";
import { useMobile } from "./useMobile";
import {
    formatCpuValue,
    formatMemoryValue,
    parseComposeDisplay,
    serviceStateDisplay,
} from "./stackWorkspace";
import type { BadgeTone } from "./stackWorkspace";
import type { DockerStatsEntry, ServiceStatusMap, StackInfo } from "../../lib/types";

const props = withDefaults(defineProps<{
    stack: StackInfo;
    services?: ServiceStatusMap;
    dockerStats?: Record<string, DockerStatsEntry>;
    busy?: boolean;
    loading?: boolean;
}>(), {
    services: () => ({}),
    dockerStats: () => ({}),
    busy: false,
    loading: false,
});

const emit = defineEmits<{
    (e: "start-service", service: string): void;
    (e: "stop-service", service: string): void;
    (e: "restart-service", service: string): void;
}>();

type ServiceActionKind = "start" | "stop" | "restart";

interface PortLink {
    text: string;
    url: string;
}

interface ServiceRow {
    name: string;
    container: string;
    image: string;
    portLinks: PortLink[];
    state: string;
    stateLabel: string;
    stateTone: BadgeTone;
    cpu: string;
    memory: string;
}

interface MenuAction {
    kind: ServiceActionKind;
    labelKey: string;
    icon: string;
}

interface InfoCell {
    key: string;
    label: string;
    value: string;
}

const { t } = useI18n();
const isMobile = useMobile();
const openMenu = ref<string | null>(null);

const displayData = computed(() => parseComposeDisplay(props.stack));

function hostnameForPorts(): string {
    return props.stack.primaryHostname || appInfo.primaryHostname || location.hostname;
}

function portUrl(port: string): string {
    try {
        return parseDockerPort(port, hostnameForPorts()).url;
    } catch {
        return "";
    }
}

const rows = computed<ServiceRow[]>(() => {
    const display = displayData.value;
    const statusMap = props.services;
    const stats = props.dockerStats;
    const specMap = new Map(display.services.map((spec) => [ spec.name, spec ] as const));
    const names = display.services.length > 0 ? display.services.map((spec) => spec.name) : Object.keys(statusMap);
    return names.map((name) => {
        const spec = specMap.get(name);
        const entries = statusMap[name] ?? [];
        const first = entries.length > 0 ? entries[0] : undefined;
        const container = first?.name || spec?.containerName || "";
        const state = first?.status ?? "";
        const stateInfo = serviceStateDisplay(state);
        const stat = container ? stats[container] : undefined;
        return {
            name,
            container,
            image: spec?.image ?? "",
            portLinks: (spec?.ports ?? []).map((port) => ({
                text: port,
                url: portUrl(port),
            })),
            state,
            stateLabel: stateInfo.key ? t(stateInfo.key) : state,
            stateTone: stateInfo.tone,
            cpu: stat ? formatCpuValue(stat.CPUPerc) : "—",
            memory: stat ? formatMemoryValue(stat.MemUsage) : "—",
        };
    });
});

const canManage = computed(() => props.stack.isManagedByDockge && rows.value.length > 1);

const infoCells = computed<InfoCell[]>(() => {
    const display = displayData.value;
    const networks = display.networks.length > 0 ? display.networks.join(", ") : display.projectName + "_default";
    const volumes = display.volumes.length > 0 ? display.volumes.join(", ") : "—";
    return [
        {
            key: "project",
            label: t("stacks.services.project"),
            value: display.projectName,
        },
        {
            key: "compose",
            label: t("stacks.services.composeFile"),
            value: props.stack.composeFileName || "compose.yaml",
        },
        {
            key: "network",
            label: t("stacks.services.network"),
            value: networks,
        },
        {
            key: "volumes",
            label: t("stacks.services.volumes"),
            value: volumes,
        },
        {
            key: "env",
            label: t("stacks.services.envFile"),
            value: display.hasEnv ? ".env" : "—",
        },
    ];
});

function portsText(row: ServiceRow): string {
    if (row.portLinks.length === 0) {
        return "—";
    }
    return row.portLinks.map((port) => port.text).join(", ");
}

function canRestart(state: string): boolean {
    return state === "running" || state === "healthy" || state === "unhealthy";
}

function menuActions(row: ServiceRow): MenuAction[] {
    const actions: MenuAction[] = [];
    if (!canRestart(row.state)) {
        actions.push({
            kind: "start",
            labelKey: "startStack",
            icon: "play",
        });
    } else {
        actions.push({
            kind: "restart",
            labelKey: "restartStack",
            icon: "rotate",
        });
        actions.push({
            kind: "stop",
            labelKey: "stopStack",
            icon: "stop",
        });
    }
    return actions;
}

function toggleMenu(name: string): void {
    openMenu.value = openMenu.value === name ? null : name;
}

function runAction(kind: ServiceActionKind, name: string): void {
    openMenu.value = null;
    if (kind === "start") {
        emit("start-service", name);
    } else if (kind === "stop") {
        emit("stop-service", name);
    } else {
        emit("restart-service", name);
    }
}

function onDocumentClick(): void {
    openMenu.value = null;
}

function onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
        openMenu.value = null;
    }
}

onMounted(() => {
    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
    document.removeEventListener("click", onDocumentClick);
    document.removeEventListener("keydown", onDocumentKeydown);
});
</script>

<style scoped>
.state-panel {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 32px 16px;
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

.empty-panel {
    padding: 8px;
}

.svc-table {
    position: relative;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
}

.svc-head,
.svc-row {
    display: grid;
    align-items: center;
    column-gap: 14px;
    padding: 0 14px;
    grid-template-columns: minmax(168px, 1.15fr) minmax(0, 1.9fr) 92px 96px 64px 78px;
}

.svc-table.has-actions .svc-head,
.svc-table.has-actions .svc-row {
    grid-template-columns: minmax(168px, 1.15fr) minmax(0, 1.9fr) 92px 96px 64px 78px 30px;
}

.svc-head {
    height: 30px;
    background: var(--canvas);
    border-bottom: 1px solid var(--line);
    border-radius: 5px 5px 0 0;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.075em;
    text-transform: uppercase;
}

.svc-head .num {
    text-align: right;
}

.svc-row {
    min-height: 66px;
    border-bottom: 1px solid var(--line-soft);
}

.svc-row:last-child {
    border-bottom: 0;
    border-radius: 0 0 5px 5px;
}

.svc-row:hover {
    background: var(--raised);
}

.svc-name {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

.svc-ico {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--raised);
    color: var(--muted);
}

.svc-id {
    min-width: 0;
    display: block;
}

.svc-id .n {
    display: block;
    color: var(--ink);
    font-size: 13px;
    font-weight: 550;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.svc-id .c {
    display: block;
    margin-top: 1px;
    color: var(--subtle);
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.svc-image {
    min-width: 0;
    color: var(--ink);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.svc-state {
    min-width: 0;
    display: inline-flex;
    align-items: center;
}

.svc-missing {
    color: var(--subtle);
    font-size: 11px;
}

.svc-port {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 2px 8px;
    min-width: 0;
    color: var(--ink);
    font-size: 11px;
    white-space: nowrap;
}

.svc-port-link {
    color: inherit;
    text-decoration: none;
}

.svc-port-link:hover {
    color: var(--accent);
    text-decoration: underline;
}

.svc-num {
    color: var(--ink);
    font-size: 11px;
    text-align: right;
    white-space: nowrap;
}

.svc-actions {
    position: relative;
    display: inline-flex;
    justify-content: flex-end;
}

.svc-actions .icon-btn {
    width: 28px;
    height: 28px;
}

.svc-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 60;
    min-width: 150px;
    padding: 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
}

.svc-menu.is-mobile {
    top: calc(100% + 2px);
    right: -4px;
}

.svc-menu-item {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    height: 30px;
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
    text-align: left;
    white-space: nowrap;
}

.svc-menu-item:hover:not(:disabled) {
    background: var(--raised);
}

.svc-menu-item:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.svc-menu-item.is-danger {
    color: var(--err);
}

.svc-menu-item.is-danger:hover:not(:disabled) {
    background: var(--err-soft);
}

.stack-info {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 1px;
    margin: 12px 0 0;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--line);
    overflow: hidden;
}

.si-cell {
    min-width: 0;
    padding: 8px 12px 9px;
    background: var(--surface);
}

.si-cell .label {
    display: block;
    font-size: 10px;
    letter-spacing: 0.075em;
}

.si-cell .v {
    display: block;
    margin: 3px 0 0;
    color: var(--ink);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.services-mobile {
    min-width: 0;
}

.m-svcs {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.m-svc {
    min-width: 0;
    padding: 11px 11px 9px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
}

.m-svc-top {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
}

.m-svc-top .svc-ico {
    width: 26px;
    height: 26px;
}

.m-svc-name {
    flex: 1;
    min-width: 0;
    color: var(--ink);
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: -0.005em;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.m-svc-img {
    margin: 7px 0 0;
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.m-facts {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
    margin: 10px 0 0;
    padding-top: 9px;
    border-top: 1px solid var(--line-soft);
}

.m-facts dt {
    color: var(--subtle);
    font-size: 9.5px;
    font-weight: 650;
    letter-spacing: 0.075em;
    text-transform: uppercase;
}

.m-facts dd {
    margin: 2px 0 0;
    color: var(--ink);
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

@media (max-width: 1023px) {
    .svc-head,
    .svc-row {
        grid-template-columns: minmax(120px, 1.3fr) 84px 78px 56px 62px;
        column-gap: 8px;
        padding: 0 12px;
    }

    .svc-table.has-actions .svc-head,
    .svc-table.has-actions .svc-row {
        grid-template-columns: minmax(120px, 1.3fr) 84px 78px 56px 62px 30px;
    }

    .svc-head > :nth-child(2),
    .svc-row > :nth-child(2) {
        display: none;
    }

}

@media (max-width: 767px) {
    .svc-menu-item {
        height: 40px;
        font-size: 13px;
    }

    .svc-actions .icon-btn {
        width: 40px;
        height: 40px;
    }
}
</style>
