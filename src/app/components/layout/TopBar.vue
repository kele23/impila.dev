<template>
    <header class="topbar">
        <div class="tb-left">
            <RouterLink to="/" class="brand" :aria-label="$t('appShell.brandHome')">
                <BrandMark :size="22" />
                <span class="brand-name">Dockge</span>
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
            <div ref="agentRoot" class="agent-menu-root">
                <button
                    type="button"
                    class="tb-pill agent-trigger"
                    :aria-label="$t('appShell.agent.select') + ': ' + pillLabel"
                    :aria-expanded="agentMenuOpen ? 'true' : 'false'"
                    aria-haspopup="menu"
                    @click="agentMenuOpen = !agentMenuOpen"
                >
                    <span class="status-dot" :class="'status-' + currentChoice.status"></span>
                    <span class="agent-pill-label">{{ pillLabel }}</span>
                    <Icon name="chevron-down" :size="12" class="agent-caret" />
                </button>
                <div v-if="agentMenuOpen" class="popover agent-menu" role="menu">
                    <p class="popover-title">{{ $t("appShell.agent.select") }}</p>
                    <button
                        v-for="choice in agentChoices"
                        :key="choice.endpoint"
                        type="button"
                        class="menu-item agent-option"
                        :class="{ 'is-active': choice.endpoint === agents.currentEndpoint }"
                        role="menuitemradio"
                        :aria-checked="choice.endpoint === agents.currentEndpoint ? 'true' : 'false'"
                        @click="chooseAgent(choice.endpoint)"
                    >
                        <span class="status-dot" :class="'status-' + choice.status"></span>
                        <span class="agent-option-label">{{ choice.label }}</span>
                        <span class="agent-option-status">{{ choice.statusLabel }}</span>
                        <Icon v-if="choice.endpoint === agents.currentEndpoint" name="check" :size="14" class="menu-check" />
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
            <ThemeSwitch />
            <UserMenu />
        </div>
    </header>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink, useRoute } from "vue-router";
import BrandMark from "../ui/BrandMark.vue";
import Icon from "../ui/Icon.vue";
import ThemeSwitch from "../ui/ThemeSwitch.vue";
import UserMenu from "./UserMenu.vue";
import { useI18n } from "../../lib/i18n";
import { useDismiss } from "../../lib/dom";
import { agents, endpoints, setCurrentEndpoint } from "../../stores/agents";
import { appInfo, hasNewVersion } from "../../stores/app-info";
import type { AgentStatusKind } from "../../lib/types";

interface AgentChoice {
    endpoint: string;
    label: string;
    status: AgentStatusKind;
    statusLabel: string;
}

interface Crumb {
    label: string;
    to?: string;
}

const { t } = useI18n();
const route = useRoute();
const releasesUrl = "https://github.com/louislam/dockge/releases";

const agentMenuOpen = ref(false);
const agentRoot = ref<HTMLElement | null>(null);

useDismiss(agentRoot, () => {
    agentMenuOpen.value = false;
});

const crumbs = computed<Crumb[]>(() => {
    if (route.path === "/" || route.path === "") {
        return [
            { label: t("appShell.nav.dashboard") },
        ];
    }
    if (route.path === "/stacks" || route.path === "/stacks/") {
        return [
            { label: t("appShell.nav.stacks") },
        ];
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
    return [
        { label: t("appShell.nav.dashboard") },
    ];
});

function statusLabel(status: AgentStatusKind): string {
    if (status === "online") {
        return t("agentOnline");
    }
    if (status === "offline") {
        return t("agentOffline");
    }
    return t("connecting");
}

function pillStatusLabel(status: AgentStatusKind): string {
    if (status === "online") {
        return t("appShell.agent.online");
    }
    if (status === "offline") {
        return t("appShell.agent.offline");
    }
    return t("appShell.agent.connecting");
}

const agentChoices = computed<AgentChoice[]>(() => endpoints.value.map((item) => ({
    endpoint: item.endpoint,
    label: item.isLocal ? t("appShell.agent.local") : item.name,
    status: item.status,
    statusLabel: statusLabel(item.status),
})));

const currentChoice = computed<AgentChoice>(() => {
    const found = agentChoices.value.find((item) => item.endpoint === agents.currentEndpoint);
    return found ?? agentChoices.value[0];
});

const pillLabel = computed<string>(() => {
    const choice = currentChoice.value;
    if (choice.endpoint === "") {
        return pillStatusLabel(choice.status);
    }
    return choice.label + " · " + choice.statusLabel;
});

function chooseAgent(endpoint: string): void {
    setCurrentEndpoint(endpoint);
    agentMenuOpen.value = false;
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
    height: 44px;
    padding: 0 14px;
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

.brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
}

.brand-name {
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -0.005em;
}

.crumbs {
    display: flex;
    align-items: center;
    gap: 7px;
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
    gap: 6px;
    height: 26px;
    padding: 0 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--raised);
    color: var(--ink);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
}

.agent-menu-root {
    position: relative;
    flex: none;
}

.agent-trigger {
    cursor: pointer;
    transition: border-color 0.16s ease, background 0.16s ease;
}

.agent-trigger:hover {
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

.agent-pill-label {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
}

.agent-caret {
    color: var(--muted);
}

.popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 90;
    width: 250px;
    padding: 5px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
}

.popover-title {
    padding: 4px 7px 5px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}

.menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 30px;
    padding: 5px 7px;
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

.agent-option-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    font-weight: 550;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agent-option-status {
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

    .brand {
        height: 40px;
        gap: 7px;
    }

    .brand-name {
        font-size: 15px;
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
        gap: 5px;
        padding: 0 8px;
        font-size: 11px;
    }

    .agent-pill-label {
        max-width: 110px;
    }

    .agent-caret {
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
