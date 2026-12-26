<template>
    <DashboardPanel>
        <template #title>{{ $t("dashboard.node.title") }}</template>
        <template #actions>
            <BaseBadge :tone="statusTone" dot>{{ statusLabel }}</BaseBadge>
        </template>

        <dl class="kv">
            <template v-if="current.isLocal">
                <div>
                    <dt>{{ $t("dashboard.node.host") }}</dt>
                    <dd><span :class="{ mono: hostIsMono }">{{ hostLabel }}</span></dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.user") }}</dt>
                    <dd>{{ username || "—" }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.version") }}</dt>
                    <dd class="mono">{{ versionLabel }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.connection") }}</dt>
                    <dd class="mono">{{ connectionLabel }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.docker") }}</dt>
                    <dd>
                        <BaseBadge :tone="dockerModeTone" dot>{{ dockerModeLabel }}</BaseBadge>
                    </dd>
                </div>
            </template>
            <template v-else>
                <div>
                    <dt>{{ $t("dashboard.node.name") }}</dt>
                    <dd class="wrap">{{ current.name || current.endpoint }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.url") }}</dt>
                    <dd class="mono wrap">{{ current.url || "—" }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.version") }}</dt>
                    <dd class="mono">{{ versionLabel }}</dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.scopes") }}</dt>
                    <dd class="scopes-cell">
                        <span v-if="peerScopes.length > 0" class="scopes">
                            <BaseBadge v-for="scope in peerScopes" :key="scope" tone="neutral" mono>{{ scopeLabel(scope) }}</BaseBadge>
                        </span>
                        <span v-else>—</span>
                    </dd>
                </div>
                <div>
                    <dt>{{ $t("dashboard.node.lastSeen") }}</dt>
                    <dd class="wrap">{{ lastSeenLabel }}</dd>
                </div>
            </template>
        </dl>

        <div v-if="current.isLocal && appInfo.dockerMode === 'rootful'" class="docker-box">
            <div class="ub-top">
                <Icon name="alert" :size="14" />
                <span class="ub-title">{{ $t("dashboard.node.dockerRootfulWarning") }}</span>
            </div>
            <p class="ub-text">{{ $t("dashboard.node.dockerRootfulHint") }}</p>
            <div class="ub-actions">
                <a class="btn btn-accent btn-sm" :href="rootlessDocsUrl" target="_blank" rel="noopener noreferrer">
                    <Icon name="external" :size="13" />
                    <span>{{ $t("dashboard.node.dockerSetup") }}</span>
                </a>
            </div>
        </div>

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
import { formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { connection } from "../../lib/socket";
import type { ApiTokenScope } from "../../lib/types";
import { appInfo, hasNewVersion } from "../../stores/app-info";
import { currentNode, nodes } from "../../stores/nodes";
import { session } from "../../stores/session";
import BaseBadge from "../ui/BaseBadge.vue";
import Icon from "../ui/Icon.vue";
import DashboardPanel from "./DashboardPanel.vue";

const { t, locale } = useI18n();
const releasesUrl = "https://github.com/kele23/impila.dev/releases";
const rootlessDocsUrl = "https://github.com/kele23/impila.dev#rootless-docker-recommended";

const current = computed(() => currentNode.value);
const peer = computed(() => (current.value.isLocal ? null : (nodes.list[current.value.endpoint] ?? null)));

const statusTone = computed<"ok" | "warn" | "neutral">(() => {
    if (current.value.status === "online") {
        return "ok";
    }
    if (current.value.status === "connecting") {
        return "warn";
    }
    return "neutral";
});

const statusLabel = computed<string>(() => {
    if (current.value.status === "online") {
        return t("nodes.status.online");
    }
    if (current.value.status === "offline") {
        return t("nodes.status.offline");
    }
    return t("nodes.status.connecting");
});

const hostLabel = computed<string>(() => {
    if (current.value.isLocal) {
        return appInfo.primaryHostname || nodes.local?.name || t("appShell.nodes.local");
    }
    return current.value.name || current.value.endpoint;
});

const hostIsMono = computed<boolean>(() => (current.value.isLocal ? Boolean(appInfo.primaryHostname) : false));

const username = computed<string>(() => session.username ?? "");

const connectionLabel = computed<string>(() => {
    if (connection.connected) {
        return t("dashboard.node.connected");
    }
    if (connection.connecting) {
        return t("dashboard.node.connecting");
    }
    return t("dashboard.node.disconnected");
});

const versionLabel = computed<string>(() => {
    if (current.value.isLocal) {
        return appInfo.version ? "v" + appInfo.version : "—";
    }
    const version = peer.value?.version ?? "";
    return version ? "v" + version : "—";
});

const dockerModeLabel = computed<string>(() => {
    switch (appInfo.dockerMode) {
        case "rootless":
            return t("dashboard.node.dockerRootless");
        case "rootful":
            return t("dashboard.node.dockerRootful");
        case "unavailable":
            return t("dashboard.node.dockerUnavailable");
        default:
            return t("dashboard.node.dockerUnknown");
    }
});

const dockerModeTone = computed<"neutral" | "ok" | "warn" | "err" | "accent">(() => {
    if (appInfo.dockerMode === "rootless") {
        return "ok";
    }
    if (appInfo.dockerMode === "rootful") {
        return "warn";
    }
    return "neutral";
});

const peerScopes = computed<ApiTokenScope[]>(() => peer.value?.scopes ?? []);

function scopeLabel(scope: ApiTokenScope): string {
    return t("nodes.scope." + scope);
}

const lastSeenLabel = computed<string>(() => {
    const value = peer.value?.lastSeenAt;
    if (!value) {
        return t("nodes.peers.neverSeen");
    }
    return formatDateTime(value, locale.value) || t("nodes.peers.neverSeen");
});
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

.kv dd.wrap {
    white-space: normal;
    overflow-wrap: anywhere;
}

.kv dd.scopes-cell {
    white-space: normal;
    overflow: visible;
}

.scopes {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
}

.update-box,
.docker-box {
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
