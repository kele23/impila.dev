<template>
    <header class="topbar">
        <div class="tb-left">
            <button
                type="button"
                class="menu-btn"
                :aria-label="$t('appShell.sidebar.open')"
                :aria-expanded="navOpen ? 'true' : 'false'"
                aria-controls="app-sidebar"
                @click="emit('open-nav')"
            >
                <Icon name="menu" :size="18" />
            </button>
            <RouterLink to="/" class="brand" :aria-label="$t('appShell.brandHome')">
                <BrandLockup :size="22" />
            </RouterLink>
            <nav v-if="crumbs.length > 0" class="crumbs" :aria-label="$t('appShell.breadcrumb.label')">
                <template v-for="(crumb, index) in crumbs" :key="crumb.label">
                    <span v-if="index > 0" class="crumb-sep" aria-hidden="true">/</span>
                    <RouterLink v-if="crumb.to" :to="crumb.to" class="crumb">{{ crumb.label }}</RouterLink>
                    <span v-else class="crumb cur" aria-current="page">{{ crumb.label }}</span>
                </template>
            </nav>
        </div>
        <div class="tb-right">
            <div ref="nodeRoot" class="node-menu-root">
                <button
                    type="button"
                    class="tb-pill node-trigger"
                    :aria-label="$t('appShell.nodes.select') + ': ' + pillLabel"
                    :aria-expanded="nodeMenuOpen ? 'true' : 'false'"
                    aria-haspopup="menu"
                    @click="nodeMenuOpen = !nodeMenuOpen"
                >
                    <span class="status-dot" :class="'status-' + currentChoice.status"></span>
                    <span class="node-pill-label">{{ pillLabel }}</span>
                    <Icon name="chevron-down" :size="12" class="node-caret" />
                </button>
                <div v-if="nodeMenuOpen" class="popover node-menu" role="menu">
                    <p class="popover-title">{{ $t("appShell.nodes.select") }}</p>
                    <button
                        v-for="choice in nodeChoices"
                        :key="choice.endpoint"
                        type="button"
                        class="menu-item node-option"
                        :class="{ 'is-active': choice.endpoint === nodes.currentEndpoint }"
                        role="menuitemradio"
                        :aria-checked="choice.endpoint === nodes.currentEndpoint ? 'true' : 'false'"
                        @click="chooseNode(choice.endpoint)"
                    >
                        <span class="status-dot" :class="'status-' + choice.status"></span>
                        <span class="node-option-label">{{ choice.label }}</span>
                        <span class="node-option-status">{{ choice.statusLabel }}</span>
                        <Icon v-if="choice.endpoint === nodes.currentEndpoint" name="check" :size="14" class="menu-check" />
                    </button>
                </div>
            </div>
            <div ref="themeRoot" class="theme-root">
                <button
                    type="button"
                    class="tb-icon theme-trigger"
                    :aria-label="t('appShell.theme.label')"
                    :title="t('appShell.theme.label')"
                    :aria-expanded="themeMenuOpen ? 'true' : 'false'"
                    aria-haspopup="menu"
                    @click="themeMenuOpen = !themeMenuOpen"
                >
                    <Icon :name="themeIcon" :size="16" />
                </button>
                <div v-if="themeMenuOpen" class="popover theme-menu" role="menu" :aria-label="t('appShell.theme.label')">
                    <p class="popover-title">{{ t("appShell.theme.label") }}</p>
                    <button
                        v-for="option in themeOptions"
                        :key="option.mode"
                        type="button"
                        class="menu-item theme-option"
                        :class="{ 'is-active': theme.mode === option.mode }"
                        role="menuitemradio"
                        :aria-checked="theme.mode === option.mode ? 'true' : 'false'"
                        @click="chooseTheme(option.mode)"
                    >
                        <Icon :name="option.icon" :size="15" />
                        <span class="theme-option-label">{{ t(option.labelKey) }}</span>
                        <Icon v-if="theme.mode === option.mode" name="check" :size="14" class="menu-check" />
                    </button>
                </div>
            </div>
            <a
                v-if="hasNewVersion"
                class="tb-pill update-pill"
                :href="releasesUrl"
                target="_blank"
                rel="noopener noreferrer"
                :title="t('appShell.update.label', { version: appInfo.latestVersion || '' })"
                :aria-label="t('appShell.update.label', { version: appInfo.latestVersion || '' })"
            >
                <Icon name="arrow-up" :size="12" />
                <span class="update-text">{{ t("appShell.update.available", { version: appInfo.latestVersion || "" }) }}</span>
            </a>
        </div>
    </header>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink, useRoute } from "vue-router";
import BrandLockup from "../ui/BrandLockup.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import { useDismiss } from "../../lib/dom";
import { getMyAccess } from "../../lib/access";
import { endpoints, nodes, setCurrentEndpoint } from "../../stores/nodes";
import { appInfo, hasNewVersion } from "../../stores/app-info";
import { session } from "../../stores/session";
import { setMode, theme } from "../../stores/theme";
import type { ThemeMode } from "../../stores/theme";
import type { PeerStatus } from "../../lib/types";

interface NodeChoice {
    endpoint: string;
    label: string;
    status: PeerStatus;
    statusLabel: string;
}

interface Crumb {
    label: string;
    to?: string;
}

withDefaults(defineProps<{ navOpen?: boolean }>(), {
    navOpen: false,
});
const emit = defineEmits<{ (e: "open-nav"): void }>();

const { t } = useI18n();
const route = useRoute();
const releasesUrl = "https://github.com/kele23/impila.dev/releases";

const nodeMenuOpen = ref(false);
const nodeRoot = ref<HTMLElement | null>(null);
const themeMenuOpen = ref(false);
const themeRoot = ref<HTMLElement | null>(null);
/** Granted instance endpoints for non-admins; null means every node is visible. */
const allowedInstances = ref<string[] | null>(null);

async function refreshAllowedInstances(): Promise<void> {
    if (!session.loggedIn || session.role === "admin") {
        allowedInstances.value = null;
        return;
    }
    const res = await getMyAccess();
    allowedInstances.value = res.ok ? (res.instances ?? []).map((item) => item.endpoint) : [];
}

watch(
    () => [session.loggedIn, session.role, session.username],
    () => {
        void refreshAllowedInstances();
    },
    { immediate: true },
);

watch(allowedInstances, (list) => {
    if (list && !list.includes(nodes.currentEndpoint)) {
        setCurrentEndpoint(list[0] ?? "");
    }
});

useDismiss(nodeRoot, () => {
    nodeMenuOpen.value = false;
});

useDismiss(themeRoot, () => {
    themeMenuOpen.value = false;
});

const themeOptions: { mode: ThemeMode; icon: string; labelKey: string }[] = [
    { mode: "light", icon: "sun", labelKey: "appShell.theme.light" },
    { mode: "dark", icon: "moon", labelKey: "appShell.theme.dark" },
    { mode: "system", icon: "monitor", labelKey: "appShell.theme.system" },
];

const themeIcon = computed(() => {
    if (theme.mode === "light") {
        return "sun";
    }
    if (theme.mode === "system") {
        return "monitor";
    }
    return "moon";
});

function chooseTheme(mode: ThemeMode): void {
    setMode(mode);
    themeMenuOpen.value = false;
}

const crumbs = computed<Crumb[]>(() => {
    if (route.path === "/" || route.path === "") {
        return [{ label: t("appShell.nav.dashboard") }];
    }
    if (route.path === "/stacks" || route.path === "/stacks/") {
        return [{ label: t("appShell.nav.stacks") }];
    }
    if (route.path === "/nodes" || route.path === "/nodes/") {
        return [{ label: t("appShell.nav.nodes") }];
    }
    if (route.path === "/users") {
        return [{ label: t("appShell.nav.users") }];
    }
    if (route.path === "/ops" || route.path === "/ops/") {
        return [{ label: t("appShell.nav.ops") }];
    }
    if (route.path === "/gateway" || route.path === "/gateway/") {
        return [{ label: t("gateway.menu") }];
    }
    if (route.path === "/console" || route.path === "/console/") {
        return [{ label: t("appShell.nav.console") }];
    }
    if (route.path.startsWith("/stacks/")) {
        const name = typeof route.params.name === "string" ? route.params.name : "";
        const result: Crumb[] = [
            {
                label: t("appShell.nav.stacks"),
                to: "/stacks",
            },
        ];
        if (name) {
            result.push({ label: name });
        }
        return result;
    }
    return [{ label: t("appShell.nav.dashboard") }];
});

function statusLabel(status: PeerStatus): string {
    if (status === "online") {
        return t("nodes.status.online");
    }
    if (status === "offline") {
        return t("nodes.status.offline");
    }
    return t("nodes.status.connecting");
}

const nodeChoices = computed<NodeChoice[]>(() => {
    const allowed = allowedInstances.value;
    const visible = allowed ? endpoints.value.filter((item) => allowed.includes(item.endpoint)) : endpoints.value;
    // Keep the selector usable even when a user has no instance grants yet.
    const list = visible.length > 0 ? visible : endpoints.value.slice(0, 1);
    return list.map((item) => ({
        endpoint: item.endpoint,
        label: item.isLocal ? t("appShell.nodes.local") : item.name,
        status: item.status,
        statusLabel: statusLabel(item.status),
    }));
});

const currentChoice = computed<NodeChoice>(() => {
    const found = nodeChoices.value.find((item) => item.endpoint === nodes.currentEndpoint);
    return found ?? nodeChoices.value[0];
});

const pillLabel = computed<string>(() => {
    const choice = currentChoice.value;
    if (choice.endpoint === "") {
        return choice.label;
    }
    return choice.label + " · " + choice.statusLabel;
});

function chooseNode(endpoint: string): void {
    setCurrentEndpoint(endpoint);
    nodeMenuOpen.value = false;
}
</script>

<style scoped>
.topbar {
    position: sticky;
    top: 0;
    z-index: 60;
    display: flex;
    align-items: center;
    gap: 12px;
    height: var(--topbar-height);
    padding: 0 16px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
}

.tb-left {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 1;
    min-width: 0;
}

.menu-btn {
    display: none;
    place-items: center;
    width: 36px;
    height: 36px;
    flex: none;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--ink);
    cursor: pointer;
}

.menu-btn:hover {
    background: var(--raised);
}

.brand {
    display: inline-flex;
    align-items: center;
    flex: none;
}

.crumbs {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 20px;
    padding-left: 12px;
    border-left: 1px solid var(--line);
    color: var(--muted);
    font-size: 12.5px;
    white-space: nowrap;
    overflow: hidden;
}

.crumb {
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
}

.crumb.cur {
    color: var(--ink);
    font-weight: 500;
}

a.crumb:hover {
    color: var(--ink);
}

.crumb-sep {
    color: var(--subtle);
}

.tb-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
}

.tb-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 26px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--raised);
    color: var(--ink);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
}

.node-menu-root {
    position: relative;
    flex: none;
}

.theme-root {
    position: relative;
    flex: none;
}

.tb-icon {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition:
        background 0.16s ease,
        color 0.16s ease;
}

.tb-icon:hover,
.tb-icon[aria-expanded="true"] {
    background: var(--raised);
    color: var(--ink);
}

.node-trigger {
    cursor: pointer;
    transition:
        border-color 0.16s ease,
        background 0.16s ease;
}

.node-trigger:hover {
    border-color: var(--accent-line);
}

.status-dot {
    width: 6px;
    height: 6px;
    flex: none;
    border-radius: 50%;
    background: var(--subtle);
}

.status-dot.status-online {
    background: var(--ok);
}

.status-dot.status-offline {
    background: var(--subtle);
}

.status-dot.status-connecting {
    background: var(--warn);
}

.node-pill-label {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
}

.node-caret {
    color: var(--muted);
}

.popover {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    z-index: 90;
    width: 250px;
    padding: 8px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
}

.popover-title {
    padding: 4px 8px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}

.theme-menu {
    width: 190px;
}

.theme-option-label {
    flex: 1;
    min-width: 0;
}

.menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 32px;
    padding: 8px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ink);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    transition: background 0.16s ease;
}

.menu-item:hover {
    background: var(--raised);
}

.menu-item.is-active {
    background: var(--accent-soft);
}

.node-option-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    font-weight: 550;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.node-option-status {
    color: var(--muted);
    font-size: 11px;
}

.menu-check {
    color: var(--accent);
}

.update-pill {
    color: var(--warn);
    background: var(--warn-soft);
    border-color: var(--warn-line);
    cursor: pointer;
    transition: filter 0.16s ease;
}

.update-pill:hover {
    filter: brightness(1.08);
}

@media (max-width: 900px) {
    .topbar {
        height: 48px;
        gap: 8px;
        padding: 0 12px;
    }

    .tb-left {
        gap: 8px;
    }

    .menu-btn {
        display: grid;
        width: 40px;
        height: 40px;
    }

    .brand {
        height: 40px;
        gap: 8px;
    }

    .crumbs,
    .update-pill {
        display: none;
    }

    .tb-right {
        gap: 4px;
    }

    .tb-pill {
        height: 26px;
        gap: 8px;
        padding: 0 8px;
        font-size: 11px;
    }

    .tb-icon {
        width: 40px;
        height: 40px;
    }

    .node-pill-label {
        max-width: 110px;
    }

    .node-caret {
        display: none;
    }

    .popover {
        width: 230px;
    }

    .menu-item {
        min-height: 40px;
    }
}
</style>
