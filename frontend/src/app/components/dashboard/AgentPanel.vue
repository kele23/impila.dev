<template>
    <DashboardPanel>
        <template #title>{{ $t("dashboard.agent.title") }}</template>
        <template #actions>
            <BaseBadge :tone="statusTone" dot>{{ statusLabel }}</BaseBadge>
        </template>

        <dl class="kv">
            <div>
                <dt>{{ $t("dashboard.agent.host") }}</dt>
                <dd><span :class="{ mono: hostIsMono }">{{ hostLabel }}</span></dd>
            </div>
            <div v-if="!current.isLocal">
                <dt>{{ $t("dashboard.agent.endpoint") }}</dt>
                <dd class="mono">{{ current.url || current.endpoint }}</dd>
            </div>
            <div>
                <dt>{{ $t("dashboard.agent.user") }}</dt>
                <dd>{{ username || "—" }}</dd>
            </div>
            <div>
                <dt>{{ $t("dashboard.agent.connection") }}</dt>
                <dd class="mono">{{ connectionLabel }}</dd>
            </div>
            <div>
                <dt>{{ $t("dashboard.agent.version") }}</dt>
                <dd class="mono">{{ versionLabel }}</dd>
            </div>
        </dl>

        <div v-if="hasNewVersion" class="update-box">
            <div class="ub-top">
                <BaseBadge tone="warn" dot>{{ $t("dashboard.update.chip") }}</BaseBadge>
                <span class="ub-title">{{ $t("appShell.update.label", { version: "v" + (appInfo.latestVersion || "") }) }}</span>
            </div>
            <p class="ub-text">{{ $t("dashboard.update.text") }}</p>
            <div class="ub-actions">
                <a class="btn btn-accent btn-sm" :href="releasesUrl" target="_blank" rel="noopener noreferrer">
                    <Icon name="external" :size="13" />
                    <span>{{ $t("dashboard.update.action") }}</span>
                </a>
            </div>
        </div>
    </DashboardPanel>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "../../lib/i18n";
import { connection } from "../../lib/socket";
import { currentAgent } from "../../stores/agents";
import { appInfo, hasNewVersion } from "../../stores/app-info";
import { session } from "../../stores/session";
import BaseBadge from "../ui/BaseBadge.vue";
import Icon from "../ui/Icon.vue";
import DashboardPanel from "./DashboardPanel.vue";

const { t } = useI18n();
const releasesUrl = "https://github.com/louislam/dockge/releases";

const current = computed(() => currentAgent.value);

const statusTone = computed<"ok" | "warn" | "err">(() => {
    if (current.value.status === "online") {
        return "ok";
    }
    if (current.value.status === "connecting") {
        return "warn";
    }
    return "err";
});

const statusLabel = computed<string>(() => {
    if (current.value.status === "online") {
        return t("agentOnline");
    }
    if (current.value.status === "offline") {
        return t("agentOffline");
    }
    return t("connecting");
});

const hostLabel = computed<string>(() => {
    if (current.value.isLocal) {
        return appInfo.primaryHostname || t("appShell.agent.local");
    }
    return current.value.name || current.value.endpoint;
});

const hostIsMono = computed<boolean>(() => (current.value.isLocal ? Boolean(appInfo.primaryHostname) : false));

const username = computed<string>(() => session.username ?? "");

const connectionLabel = computed<string>(() => {
    if (connection.connected) {
        return t("dashboard.agent.connected");
    }
    if (connection.connecting) {
        return t("dashboard.agent.connecting");
    }
    return t("dashboard.agent.disconnected");
});

const versionLabel = computed<string>(() => (appInfo.version ? "v" + appInfo.version : "—"));
</script>

<style scoped>
.kv {
    margin: 0;
    padding: 4px 14px 6px;
}

.kv > div {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-height: 30px;
    padding: 5px 0;
}

.kv dt {
    flex: none;
    width: 72px;
    color: var(--muted);
    font-size: 11px;
}

.kv dd {
    flex: 1;
    min-width: 0;
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.update-box {
    margin: 2px 12px 12px;
    padding: 10px 12px;
    border: 1px solid var(--warn-line);
    border-radius: 5px;
    background: var(--warn-soft);
}

.ub-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
}

.ub-title {
    font-size: 12px;
    font-weight: 550;
    color: var(--ink);
}

.ub-text {
    margin: 5px 0 0;
    color: var(--ink);
    font-size: 11px;
    line-height: 1.45;
    opacity: 0.82;
}

.ub-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 9px;
}

.btn-accent {
    border-color: var(--accent-line);
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
}

.btn-accent:hover {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--on-accent);
}

@media (max-width: 900px) {
    .kv {
        padding: 4px 12px 6px;
    }

    .ub-actions .btn {
        height: 40px;
    }
}
</style>
