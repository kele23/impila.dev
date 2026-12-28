<template>
    <div class="nodes-page">
        <header class="page-head">
            <div>
                <h1>{{ $t("nodes.title") }}</h1>
                <p class="page-sub">{{ $t("nodes.subtitle") }}</p>
            </div>
            <div class="page-actions">
                <BaseButton
                    variant="secondary"
                    icon="rotate"
                    :loading="refreshing"
                    :disabled="!online || refreshing"
                    @click="refreshPeers()"
                >
                    {{ $t("nodes.refresh") }}
                </BaseButton>
            </div>
        </header>

        <div v-if="!online" class="offline-banner" role="status">
            <Icon name="alert" :size="14" />
            <span>{{ $t("nodes.errors.offline") }}</span>
        </div>

        <div v-if="!isAdmin" class="offline-banner read-only-banner" role="status">
            <Icon name="shield" :size="14" />
            <span>{{ $t("nodes.adminOnly") }}</span>
        </div>

        <section v-if="sasBanner" class="sas-banner" role="status" aria-live="polite">
            <Icon name="link" :size="18" class="sas-icon" />
            <div class="sas-body">
                <p class="sas-title">{{ $t("nodes.sas.title") }}</p>
                <p class="sas-text">{{ $t("nodes.sas.verify") }} <span class="mono sas-code">{{ sasBanner.code }}</span></p>
                <p v-if="sasBanner.peerName" class="sas-peer">{{ sasBanner.peerName }}</p>
            </div>
            <BaseButton size="sm" variant="secondary" @click="dismissSas">{{ $t("nodes.sas.dismiss") }}</BaseButton>
        </section>

        <BaseCard class="local-card">
            <div class="card-head">
                <h2 class="section-label card-title">
                    <Icon name="nodes" :size="14" />
                    <span>{{ $t("nodes.local.title") }}</span>
                </h2>
                <div class="local-card-actions">
                    <BaseBadge :tone="statusTone(localStatus)" dot>{{ statusLabel(localStatus) }}</BaseBadge>
                    <RouterLink
                        v-if="isAdmin && local"
                        :to="{ path: '/ops', query: { tab: 'ports', node: local.nodeId } }"
                        class="btn btn-secondary btn-sm"
                        :aria-label="$t('nodes.portsActionFor', { name: local.name || local.nodeId })"
                        data-cy="local-ports-link"
                    >
                        <Icon name="list" :size="15" />
                        <span>{{ $t("nodes.portsAction") }}</span>
                    </RouterLink>
                    <BaseButton
                        v-if="isAdmin"
                        size="sm"
                        variant="secondary"
                        icon="arrow-right"
                        :disabled="!online"
                        data-cy="drain-open"
                        @click="drainOpen = true"
                    >
                        {{ $t("nodes.drain.action") }}
                    </BaseButton>
                </div>
            </div>

            <div v-if="!local" class="nodes-loading" role="status">
                <BaseSpinner size="sm" />
                <span>{{ $t("nodes.loading") }}</span>
            </div>
            <template v-else>
                <div class="local-name">
                    <div v-if="!editingLocalName" class="local-name-view">
                        <span class="local-name-value">{{ local.name }}</span>
                        <BaseButton v-if="isAdmin" size="sm" variant="ghost" icon="edit" :disabled="!online" @click="startEditLocal">
                            {{ $t("nodes.local.editName") }}
                        </BaseButton>
                    </div>
                    <form v-else-if="isAdmin" class="local-name-edit" @submit.prevent="saveLocalName">
                        <BaseInput
                            v-model="localNameDraft"
                            :aria-label="$t('nodes.local.name')"
                            :placeholder="$t('nodes.local.namePlaceholder')"
                            :invalid="Boolean(localNameError)"
                            :disabled="savingLocalName"
                        />
                        <BaseButton
                            type="submit"
                            size="sm"
                            variant="primary"
                            icon="check"
                            :loading="savingLocalName"
                            :disabled="!online || savingLocalName"
                        >
                            {{ $t("nodes.local.saveName") }}
                        </BaseButton>
                        <BaseButton size="sm" variant="ghost" :disabled="savingLocalName" @click="cancelEditLocal">
                            {{ $t("nodes.local.cancel") }}
                        </BaseButton>
                    </form>
                    <p v-if="localNameError" class="field-error" role="alert">{{ localNameError }}</p>
                </div>

                <dl class="facts">
                    <div class="fact">
                        <dt>{{ $t("nodes.local.nodeId") }}</dt>
                        <dd class="mono wrap">{{ local.nodeId }}</dd>
                    </div>
                    <div class="fact">
                        <dt>{{ $t("nodes.local.version") }}</dt>
                        <dd class="mono">{{ localVersionLabel }}</dd>
                    </div>
                    <div class="fact fact-wide">
                        <dt>{{ $t("nodes.local.fingerprint") }}</dt>
                        <dd class="mono wrap">{{ local.fingerprint }}</dd>
                    </div>
                    <div class="fact fact-wide">
                        <dt>{{ $t("nodes.local.url") }}</dt>
                        <dd>
                            <span v-if="local.url" class="mono wrap">{{ local.url }}</span>
                            <span v-else class="muted">{{ $t("nodes.local.urlMissing") }}</span>
                            <p v-if="local.url" class="fact-hint">{{ $t("nodes.local.urlHint") }}</p>
                        </dd>
                    </div>
                </dl>
            </template>
        </BaseCard>

        <div v-if="isAdmin" class="pair-grid">
            <BaseCard class="invite-card">
                <div class="card-head">
                    <h2 class="section-label card-title">
                        <Icon name="link" :size="14" />
                        <span>{{ $t("nodes.invite.title") }}</span>
                    </h2>
                </div>
                <p class="card-desc">{{ $t("nodes.invite.description") }}</p>
                <BaseField
                    :label="$t('nodes.invite.scopes')"
                    :hint="$t('nodes.scopeHint')"
                    :error="inviteScopes.length === 0 ? $t('nodes.errors.scopesRequired') : ''"
                >
                    <ScopeChecklist v-model="inviteScopes" :disabled="!online || creatingInvite" :aria-label="$t('nodes.invite.scopes')" />
                </BaseField>
                <div class="card-actions">
                    <BaseButton
                        variant="primary"
                        :icon="invite ? 'rotate' : 'link'"
                        :loading="creatingInvite"
                        :disabled="!online || creatingInvite || inviteScopes.length === 0"
                        @click="createInvite"
                    >
                        {{ invite ? $t("nodes.invite.regenerate") : $t("nodes.invite.create") }}
                    </BaseButton>
                </div>
                <section v-if="invite" class="invite-result" aria-live="polite">
                    <BaseField id="invite-link" :label="$t('nodes.invite.link')">
                        <div class="copy-row">
                            <input
                                id="invite-link"
                                class="field-input mono"
                                :value="invite.url"
                                type="text"
                                readonly
                                spellcheck="false"
                                autocomplete="off"
                                @focus="selectInput"
                                @click="selectInput"
                            />
                            <BaseButton size="sm" variant="secondary" icon="copy" @click="copyInviteLink">
                                {{ $t("nodes.invite.copyLink") }}
                            </BaseButton>
                        </div>
                    </BaseField>
                    <BaseField id="invite-code" :label="$t('nodes.invite.code')">
                        <div class="copy-row">
                            <input
                                id="invite-code"
                                class="field-input mono"
                                :value="invite.code"
                                type="text"
                                readonly
                                spellcheck="false"
                                autocomplete="off"
                                @focus="selectInput"
                                @click="selectInput"
                            />
                            <BaseButton size="sm" variant="secondary" icon="copy" @click="copyInviteCode">
                                {{ $t("nodes.invite.copyCode") }}
                            </BaseButton>
                        </div>
                    </BaseField>
                    <div class="invite-qr-block">
                        <div class="invite-qr" role="img" :aria-label="$t('nodes.invite.qr')" v-html="inviteQrSvg"></div>
                        <div class="invite-qr-copy">
                            <p class="invite-qr-label">{{ $t("nodes.invite.qr") }}</p>
                            <p class="invite-qr-hint">{{ $t("nodes.invite.qrHint") }}</p>
                        </div>
                    </div>
                    <p class="invite-expiry" :class="{ 'is-expired': inviteExpired }">
                        <Icon name="clock" :size="13" />
                        <span>{{
                            inviteExpired ? $t("nodes.invite.expired") : $t("nodes.invite.expiresIn", { time: inviteCountdown })
                        }}</span>
                    </p>
                    <p class="invite-hint">{{ $t("nodes.invite.hint") }}</p>
                </section>
            </BaseCard>

            <BaseCard class="pair-card">
                <div class="card-head">
                    <h2 class="section-label card-title">
                        <Icon name="plus" :size="14" />
                        <span>{{ $t("nodes.pair.title") }}</span>
                    </h2>
                </div>
                <p class="card-desc">{{ $t("nodes.pair.description") }}</p>
                <BaseField id="pair-link" :label="$t('nodes.pair.linkLabel')">
                    <BaseInput
                        id="pair-link"
                        v-model="pairLink"
                        mono
                        :placeholder="$t('nodes.pair.linkPlaceholder')"
                        :disabled="pairing"
                        autocomplete="off"
                    />
                </BaseField>
                <p class="pair-or" aria-hidden="true">{{ $t("nodes.pair.or") }}</p>
                <div class="pair-manual">
                    <BaseField id="pair-url" :label="$t('nodes.pair.urlLabel')">
                        <BaseInput
                            id="pair-url"
                            v-model="pairUrl"
                            mono
                            :placeholder="$t('nodes.pair.urlPlaceholder')"
                            :disabled="pairing"
                            autocomplete="off"
                        />
                    </BaseField>
                    <BaseField id="pair-code" :label="$t('nodes.pair.codeLabel')">
                        <BaseInput
                            id="pair-code"
                            v-model="pairCode"
                            mono
                            :placeholder="$t('nodes.pair.codePlaceholder')"
                            :disabled="pairing"
                            autocomplete="off"
                        />
                    </BaseField>
                </div>
                <div class="card-actions">
                    <BaseButton variant="primary" icon="link" :loading="pairing" :disabled="!online || pairing" @click="pairNode">
                        {{ $t("nodes.pair.submit") }}
                    </BaseButton>
                </div>
            </BaseCard>
        </div>

        <section v-if="isAdmin" class="nearby-section" :aria-label="$t('nodes.nearby.title')">
            <div class="peers-head">
                <h2 class="peers-title">
                    <Icon name="search" :size="14" />
                    <span>{{ $t("nodes.nearby.title") }}</span>
                </h2>
                <BaseBadge tone="neutral">{{ discovered.length }}</BaseBadge>
            </div>
            <p class="nearby-desc">{{ $t("nodes.nearby.description") }}</p>
            <BaseCard v-if="discovered.length === 0" padding="lg">
                <BaseEmptyState icon="search" :title="$t('nodes.nearby.emptyTitle')" :description="$t('nodes.nearby.emptyDescription')" />
            </BaseCard>
            <div v-else class="peer-list">
                <BaseCard v-for="node in discovered" :key="node.nodeId" class="peer-card nearby-card">
                    <div class="peer-head">
                        <div class="peer-title">
                            <Icon name="server" :size="15" class="nearby-icon" />
                            <h3 class="peer-name">{{ node.name || node.nodeId }}</h3>
                        </div>
                        <div v-if="isAdmin" class="peer-actions">
                            <span class="nearby-use-hint">{{ $t("nodes.nearby.useHint") }}</span>
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                icon="plus"
                                :disabled="!online || pairing"
                                :aria-label="$t('nodes.nearby.useFor', { name: node.name || node.nodeId })"
                                @click="useDiscoveredNode(node)"
                            >
                                {{ $t("nodes.nearby.use") }}
                            </BaseButton>
                        </div>
                    </div>
                    <dl class="facts peer-facts">
                        <div class="fact">
                            <dt>{{ $t("nodes.nearby.version") }}</dt>
                            <dd class="mono">{{ peerVersionLabel(node) }}</dd>
                        </div>
                        <div class="fact">
                            <dt>{{ $t("nodes.nearby.url") }}</dt>
                            <dd class="mono wrap">{{ node.url || "—" }}</dd>
                        </div>
                        <div class="fact">
                            <dt>{{ $t("nodes.nearby.lastSeen") }}</dt>
                            <dd>{{ lastSeenLabel(node) }}</dd>
                        </div>
                        <div class="fact fact-wide">
                            <dt>{{ $t("nodes.nearby.fingerprint") }}</dt>
                            <dd class="mono wrap">{{ node.fingerprint }}</dd>
                        </div>
                    </dl>
                </BaseCard>
            </div>
        </section>

        <section class="peers-section" :aria-label="$t('nodes.peers.title')">
            <div class="peers-head">
                <h2 class="peers-title">{{ $t("nodes.peers.title") }}</h2>
                <BaseBadge tone="neutral">{{ peers.length }}</BaseBadge>
            </div>
            <BaseCard v-if="peers.length === 0" padding="lg">
                <BaseEmptyState icon="nodes" :title="$t('nodes.peers.emptyTitle')" :description="$t('nodes.peers.emptyDescription')" />
            </BaseCard>
            <div v-else class="peer-list">
                <BaseCard v-for="peer in peers" :key="peer.nodeId" class="peer-card">
                    <div class="peer-head">
                        <div class="peer-title">
                            <span class="status-dot" :class="'status-' + peer.status" aria-hidden="true"></span>
                            <h3 class="peer-name">{{ peer.name || peer.nodeId }}</h3>
                            <BaseBadge :tone="statusTone(peer.status)">{{ statusLabel(peer.status) }}</BaseBadge>
                        </div>
                        <div v-if="isAdmin" class="peer-actions">
                            <RouterLink
                                v-if="isAdmin"
                                :to="{ path: '/ops', query: { tab: 'ports', node: peer.nodeId } }"
                                class="btn btn-secondary btn-sm"
                                :aria-label="$t('nodes.portsActionFor', { name: peer.name || peer.nodeId })"
                                data-cy="peer-ports-link"
                            >
                                <Icon name="list" :size="15" />
                                <span>{{ $t("nodes.portsAction") }}</span>
                            </RouterLink>
                            <template v-if="isAdmin">
                                <span v-if="pingLatency[peer.nodeId] !== undefined" class="ping-latency mono" role="status">
                                    {{ $t("nodes.peers.latency", { ms: pingLatency[peer.nodeId] }) }}
                                </span>
                                <BaseButton
                                    size="sm"
                                    variant="secondary"
                                    icon="activity"
                                    :loading="pingingId === peer.nodeId"
                                    :disabled="!online || pingingId !== null || peer.status !== 'online'"
                                    @click="ping(peer)"
                                >
                                    {{ $t("nodes.peers.ping") }}
                                </BaseButton>
                                <BaseButton size="sm" variant="secondary" icon="edit" :disabled="!online" @click="openEdit(peer)">
                                    {{ $t("nodes.peers.edit") }}
                                </BaseButton>
                                <BaseButton
                                    size="sm"
                                    variant="danger"
                                    icon="trash"
                                    :loading="revokingId === peer.nodeId"
                                    :disabled="!online || revokingId !== null"
                                    @click="revoke(peer)"
                                >
                                    {{ $t("nodes.peers.revoke") }}
                                </BaseButton>
                            </template>
                        </div>
                    </div>
                    <dl class="facts peer-facts">
                        <div class="fact">
                            <dt>{{ $t("nodes.peers.nodeId") }}</dt>
                            <dd class="mono wrap">{{ peer.nodeId }}</dd>
                        </div>
                        <div class="fact">
                            <dt>{{ $t("nodes.peers.version") }}</dt>
                            <dd class="mono">{{ peerVersionLabel(peer) }}</dd>
                        </div>
                        <div class="fact">
                            <dt>{{ $t("nodes.peers.url") }}</dt>
                            <dd class="mono wrap">{{ peer.url || "—" }}</dd>
                        </div>
                        <div class="fact">
                            <dt>{{ $t("nodes.peers.lastSeen") }}</dt>
                            <dd>{{ lastSeenLabel(peer) }}</dd>
                        </div>
                        <div class="fact fact-wide">
                            <dt>{{ $t("nodes.peers.fingerprint") }}</dt>
                            <dd class="mono wrap">{{ peer.fingerprint }}</dd>
                        </div>
                    </dl>
                    <div class="peer-scopes">
                        <span class="fact-label">{{ $t("nodes.peers.scopes") }}</span>
                        <div class="scope-chips">
                            <BaseBadge v-for="scope in peer.scopes" :key="scope" tone="neutral" mono>{{ scopeLabel(scope) }}</BaseBadge>
                            <span v-if="peer.scopes.length === 0" class="muted">{{ $t("nodes.peers.noScopes") }}</span>
                        </div>
                    </div>
                </BaseCard>
            </div>
        </section>

        <BaseModal :open="editOpen" :title="$t('nodes.edit.title')" size="md" :closable="!savingEdit" @close="closeEdit">
            <form class="edit-form" @submit.prevent="saveEdit">
                <BaseField id="edit-peer-name" :label="$t('nodes.edit.name')" :error="editNameError" required>
                    <BaseInput
                        id="edit-peer-name"
                        v-model="editName"
                        :placeholder="$t('nodes.edit.namePlaceholder')"
                        :disabled="savingEdit"
                        :invalid="Boolean(editNameError)"
                        autocomplete="off"
                        @keydown.enter.prevent="saveEdit"
                    />
                </BaseField>
                <BaseField :label="$t('nodes.edit.scopes')" :hint="$t('nodes.scopeHint')">
                    <ScopeChecklist v-model="editScopes" :disabled="savingEdit || !online" :aria-label="$t('nodes.edit.scopes')" />
                </BaseField>
            </form>
            <template #footer>
                <BaseButton variant="secondary" :disabled="savingEdit" @click="closeEdit">{{ $t("nodes.edit.cancel") }}</BaseButton>
                <BaseButton variant="primary" icon="check" :loading="savingEdit" :disabled="!online || savingEdit" @click="saveEdit">
                    {{ $t("nodes.edit.save") }}
                </BaseButton>
            </template>
        </BaseModal>
        <NodeDrainModal :open="drainOpen" @close="drainOpen = false" />
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { renderSVG } from "uqr";
import { RouterLink } from "vue-router";
import NodeDrainModal from "../components/nodes/NodeDrainModal.vue";
import ScopeChecklist from "../components/nodes/ScopeChecklist.vue";
import { copyText } from "../components/terminal/clipboard";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseCard from "../components/ui/BaseCard.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BaseModal from "../components/ui/BaseModal.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import { formatDateTime } from "../lib/format";
import { translateMessage, useI18n } from "../lib/i18n";
import {
    consumePeerInvite,
    createPeerInvite,
    credentialKind,
    formatCountdown,
    isPairingDeepLink,
    listDiscoveredNodes,
    listPeers,
    normalizeNodeUrl,
    normalizePeerName,
    parsePairingLink,
    pingPeer,
    revokePeer,
    updateLocalNode,
    updatePeer,
    validatePeerName,
} from "../lib/peers";
import { connection } from "../lib/socket";
import type { ApiTokenScope, BaseRes, DiscoveredNodeInfo, PairCredentialKind, PeerInfo, PeerInvite, PeerStatus } from "../lib/types";
import { appInfo } from "../stores/app-info";
import { confirm } from "../stores/confirm";
import { applyDiscoveredNodes, applyPeerList, nodes } from "../stores/nodes";
import { session } from "../stores/session";
import { toastError, toastSuccess } from "../stores/toasts";

interface SasBanner {
    nodeId: string;
    code: string;
    peerName: string;
}

const SAS_RECENT_WINDOW_MS = 10 * 60 * 1000;

const { t, locale } = useI18n();

const online = computed(() => connection.connected);
const isAdmin = computed(() => session.role === "admin");
const localStatus = computed<PeerStatus>(() => (connection.connected ? "online" : "offline"));
const local = computed(() => nodes.local);
const peers = computed<PeerInfo[]>(() => Object.values(nodes.list).sort((a, b) => (a.name || a.nodeId).localeCompare(b.name || b.nodeId)));
const discovered = computed<DiscoveredNodeInfo[]>(() =>
    Object.values(nodes.discovered).sort((a, b) => (a.name || a.nodeId).localeCompare(b.name || b.nodeId)),
);
const localVersionLabel = computed(() => (appInfo.version ? "v" + appInfo.version : "—"));

const refreshing = ref(false);
const sasBanner = ref<SasBanner | null>(null);
const dismissedSas = new Set<string>();
const seenSas = new Map<string, string | null>();
let firstSasScan = true;

const editingLocalName = ref(false);
const localNameDraft = ref("");
const localNameError = ref("");
const savingLocalName = ref(false);
const drainOpen = ref(false);

const inviteScopes = ref<ApiTokenScope[]>(["read", "write", "admin"]);
const invite = ref<PeerInvite | null>(null);
const creatingInvite = ref(false);
const now = ref(Date.now());
let inviteClock: ReturnType<typeof setInterval> | null = null;

const pairLink = ref("");
const pairUrl = ref("");
const pairCode = ref("");
const pairing = ref(false);

const pingingId = ref<string | null>(null);
const pingLatency = reactive<Record<string, number>>({});
const revokingId = ref<string | null>(null);

const editOpen = ref(false);
const editNodeId = ref("");
const editName = ref("");
const editScopes = ref<ApiTokenScope[]>([]);
const editNameError = ref("");
const savingEdit = ref(false);

function statusTone(status: PeerStatus): "ok" | "warn" | "neutral" {
    if (status === "online") {
        return "ok";
    }
    if (status === "connecting") {
        return "warn";
    }
    return "neutral";
}

function statusLabel(status: PeerStatus): string {
    if (status === "online") {
        return t("nodes.status.online");
    }
    if (status === "offline") {
        return t("nodes.status.offline");
    }
    return t("nodes.status.connecting");
}

function scopeLabel(scope: ApiTokenScope): string {
    return t("nodes.scope." + scope);
}

function timestampOf(value: string | null | undefined): number {
    if (!value) {
        return 0;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function peerVersionLabel(node: { version: string | null }): string {
    return node.version ? "v" + node.version : "—";
}

function lastSeenLabel(node: { lastSeenAt: string | null }): string {
    if (!node.lastSeenAt) {
        return t("nodes.peers.neverSeen");
    }
    return formatDateTime(node.lastSeenAt, locale.value) || t("nodes.peers.neverSeen");
}

function ackErrorMessage(res: BaseRes | undefined, fallbackKey: string): string {
    if (res?.msg) {
        return translateMessage(res.msg, res.msgi18n === true);
    }
    return t(fallbackKey);
}

function nameErrorFor(name: string): string {
    const problem = validatePeerName(name);
    if (problem === "required") {
        return t("nodes.errors.nameRequired");
    }
    if (problem === "tooLong") {
        return t("nodes.errors.nameTooLong");
    }
    return "";
}

async function refreshPeers(options: { silent?: boolean } = {}): Promise<void> {
    if (!connection.connected) {
        return;
    }
    if (!options.silent) {
        refreshing.value = true;
    }
    try {
        const [res, discoveredRes] = await Promise.all([listPeers(), isAdmin.value ? listDiscoveredNodes() : null]);
        if (res.ok) {
            applyPeerList(res);
        } else if (!options.silent) {
            toastError(ackErrorMessage(res, "nodes.errors.generic"));
        }
        if (discoveredRes) {
            if (discoveredRes.ok) {
                applyDiscoveredNodes(discoveredRes);
            } else if (!options.silent) {
                toastError(ackErrorMessage(discoveredRes, "nodes.errors.discovered"));
            }
        }
    } finally {
        if (!options.silent) {
            refreshing.value = false;
        }
    }
}

function startEditLocal(): void {
    localNameDraft.value = nodes.local?.name ?? "";
    localNameError.value = "";
    editingLocalName.value = true;
}

function cancelEditLocal(): void {
    editingLocalName.value = false;
    localNameError.value = "";
}

async function saveLocalName(): Promise<void> {
    if (savingLocalName.value) {
        return;
    }
    const name = normalizePeerName(localNameDraft.value);
    const error = nameErrorFor(name);
    localNameError.value = error;
    if (error) {
        return;
    }
    savingLocalName.value = true;
    try {
        const res = await updateLocalNode(name);
        if (res.ok) {
            if (res.local) {
                nodes.local = res.local;
            }
            editingLocalName.value = false;
            localNameError.value = "";
            toastSuccess(t("nodes.local.saved"));
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.updateLocal"));
        }
    } finally {
        savingLocalName.value = false;
    }
}

const inviteRemainingMs = computed(() => {
    const value = invite.value;
    if (!value) {
        return 0;
    }
    const expiresAt = Date.parse(value.expiresAt);
    if (!Number.isFinite(expiresAt)) {
        return 0;
    }
    return expiresAt - now.value;
});
const inviteExpired = computed(() => invite.value !== null && inviteRemainingMs.value <= 0);
const inviteCountdown = computed(() => formatCountdown(inviteRemainingMs.value));
const inviteQrSvg = computed(() => {
    const value = invite.value;
    if (!value) {
        return "";
    }
    return renderSVG(value.url, {
        ecc: "M",
        border: 2,
        pixelSize: 5,
        whiteColor: "#ffffff",
        blackColor: "#000000",
    });
});

function startInviteClock(): void {
    if (inviteClock !== null) {
        return;
    }
    inviteClock = setInterval(() => {
        now.value = Date.now();
    }, 1000);
}

function stopInviteClock(): void {
    if (inviteClock !== null) {
        clearInterval(inviteClock);
        inviteClock = null;
    }
}

watch(invite, (value) => {
    if (value) {
        now.value = Date.now();
        startInviteClock();
    } else {
        stopInviteClock();
    }
});

async function createInvite(): Promise<void> {
    if (creatingInvite.value) {
        return;
    }
    if (inviteScopes.value.length === 0) {
        toastError(t("nodes.errors.scopesRequired"));
        return;
    }
    creatingInvite.value = true;
    try {
        const res = await createPeerInvite({
            baseUrl: window.location.origin,
            scopes: [...inviteScopes.value],
        });
        if (res.ok && res.invite) {
            invite.value = res.invite;
            toastSuccess(t("nodes.invite.created"));
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.createInvite"));
        }
    } finally {
        creatingInvite.value = false;
    }
}

function selectInput(event: Event): void {
    const target = event.target;
    if (target instanceof HTMLInputElement) {
        target.select();
    }
}

async function copyValue(text: string, successKey: string): Promise<void> {
    const copied = await copyText(text);
    if (copied) {
        toastSuccess(t(successKey));
    } else {
        toastError(t("nodes.errors.copy"));
    }
}

function copyInviteLink(): void {
    if (invite.value) {
        void copyValue(invite.value.url, "nodes.invite.copiedLink");
    }
}

function copyInviteCode(): void {
    if (invite.value) {
        void copyValue(invite.value.code, "nodes.invite.copiedCode");
    }
}

function resolvePairInput(): { url: string; kind: PairCredentialKind; credential: string } | { errorKey: string } {
    const link = pairLink.value.trim();
    const rawUrl = pairUrl.value.trim();
    const rawCredential = pairCode.value.trim();
    if (link) {
        const parsed = parsePairingLink(link);
        if (parsed) {
            return parsed;
        }
        if (!rawUrl || !rawCredential) {
            return { errorKey: "nodes.errors.pairInvalidLink" };
        }
    }
    if (!rawUrl || !rawCredential) {
        return { errorKey: "nodes.errors.pairMissing" };
    }
    const url = normalizeNodeUrl(rawUrl);
    if (!url) {
        return { errorKey: "nodes.errors.pairInvalidUrl" };
    }
    return {
        url,
        kind: credentialKind(rawCredential),
        credential: rawCredential,
    };
}

async function pairNode(): Promise<void> {
    if (pairing.value) {
        return;
    }
    const resolved = resolvePairInput();
    if ("errorKey" in resolved) {
        toastError(t(resolved.errorKey));
        return;
    }
    pairing.value = true;
    try {
        const res = await consumePeerInvite({
            url: resolved.url,
            kind: resolved.kind,
            credential: resolved.credential,
            myUrl: window.location.origin,
        });
        if (res.ok && res.peer) {
            nodes.list[res.peer.nodeId] = res.peer;
            if (res.sas) {
                showSas(res.peer.nodeId, res.sas, res.peer.name || res.peer.nodeId);
            }
            pairLink.value = "";
            pairUrl.value = "";
            pairCode.value = "";
            toastSuccess(t("nodes.pair.success"));
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.pairFailed"));
        }
    } finally {
        pairing.value = false;
    }
}

function useDiscoveredNode(node: DiscoveredNodeInfo): void {
    pairLink.value = "";
    pairCode.value = "";
    pairUrl.value = node.url;
    void nextTick(() => {
        const input = document.getElementById("pair-code");
        if (input instanceof HTMLInputElement) {
            input.focus();
            input.scrollIntoView({ block: "center", behavior: "smooth" });
        }
    });
}

function prefillPairingDeepLink(): void {
    const href = window.location.href;
    if (!isPairingDeepLink(href) || !parsePairingLink(href)) {
        return;
    }
    pairLink.value = href;
}

function isRecentPeer(peer: PeerInfo): boolean {
    const created = timestampOf(peer.createdAt);
    return created > 0 && Date.now() - created <= SAS_RECENT_WINDOW_MS;
}

function showSas(nodeId: string, code: string, peerName: string): void {
    if (sasBanner.value?.code === code) {
        return;
    }
    dismissedSas.delete(nodeId);
    sasBanner.value = {
        nodeId,
        code,
        peerName,
    };
}

function scanPeerSas(initial: boolean): void {
    const present = new Set<string>();
    const fresh: PeerInfo[] = [];
    for (const peer of Object.values(nodes.list)) {
        present.add(peer.nodeId);
        const previous = seenSas.get(peer.nodeId);
        seenSas.set(peer.nodeId, peer.pairingSas);
        if (previous === peer.pairingSas) {
            continue;
        }
        if (!peer.pairingSas || dismissedSas.has(peer.nodeId)) {
            continue;
        }
        if (initial && !isRecentPeer(peer)) {
            continue;
        }
        fresh.push(peer);
    }
    for (const nodeId of Array.from(seenSas.keys())) {
        if (!present.has(nodeId)) {
            seenSas.delete(nodeId);
            dismissedSas.delete(nodeId);
        }
    }
    if (fresh.length === 0) {
        return;
    }
    fresh.sort((a, b) => timestampOf(b.createdAt) - timestampOf(a.createdAt));
    const chosen = fresh[0];
    if (!chosen?.pairingSas) {
        return;
    }
    showSas(chosen.nodeId, chosen.pairingSas, chosen.name || chosen.nodeId);
}

const sasSignature = computed(() =>
    Object.values(nodes.list)
        .map((peer) => peer.nodeId + ":" + (peer.pairingSas ?? ""))
        .sort()
        .join("|"),
);

watch(sasSignature, () => {
    const initial = firstSasScan;
    firstSasScan = false;
    scanPeerSas(initial);
});

function dismissSas(): void {
    if (sasBanner.value?.nodeId) {
        dismissedSas.add(sasBanner.value.nodeId);
    }
    sasBanner.value = null;
}

async function ping(peer: PeerInfo): Promise<void> {
    if (pingingId.value !== null) {
        return;
    }
    pingingId.value = peer.nodeId;
    try {
        const res = await pingPeer(peer.nodeId);
        if (res.ok && typeof res.latencyMs === "number") {
            pingLatency[peer.nodeId] = Math.round(res.latencyMs);
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.ping"));
        }
    } finally {
        pingingId.value = null;
    }
}

function openEdit(peer: PeerInfo): void {
    editNodeId.value = peer.nodeId;
    editName.value = peer.name;
    editScopes.value = [...peer.scopes];
    editNameError.value = "";
    editOpen.value = true;
}

function closeEdit(): void {
    if (savingEdit.value) {
        return;
    }
    editOpen.value = false;
}

async function saveEdit(): Promise<void> {
    if (savingEdit.value) {
        return;
    }
    const name = normalizePeerName(editName.value);
    const error = nameErrorFor(name);
    editNameError.value = error;
    if (error) {
        return;
    }
    if (editScopes.value.length === 0) {
        toastError(t("nodes.errors.scopesRequired"));
        return;
    }
    savingEdit.value = true;
    try {
        const res = await updatePeer({
            nodeId: editNodeId.value,
            name,
            scopes: [...editScopes.value],
        });
        if (res.ok) {
            if (res.peer) {
                nodes.list[res.peer.nodeId] = res.peer;
            }
            editOpen.value = false;
            toastSuccess(t("nodes.edit.saved"));
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.updatePeer"));
        }
    } finally {
        savingEdit.value = false;
    }
}

async function revoke(peer: PeerInfo): Promise<void> {
    const confirmed = await confirm({
        title: t("nodes.revoke.title"),
        message: t("nodes.revoke.confirm", { name: peer.name || peer.nodeId }),
        confirmLabel: t("nodes.revoke.action"),
        danger: true,
    });
    if (!confirmed || revokingId.value !== null) {
        return;
    }
    revokingId.value = peer.nodeId;
    try {
        const res = await revokePeer(peer.nodeId);
        if (res.ok) {
            delete pingLatency[peer.nodeId];
            toastSuccess(t("nodes.revoke.success"));
        } else {
            toastError(ackErrorMessage(res, "nodes.errors.revoke"));
        }
    } finally {
        revokingId.value = null;
    }
}

onMounted(() => {
    prefillPairingDeepLink();
    if (nodes.local !== null || Object.keys(nodes.list).length > 0) {
        firstSasScan = false;
        scanPeerSas(true);
    }
    if (connection.connected && (!nodes.local || isAdmin.value)) {
        void refreshPeers({ silent: true });
    }
});

onBeforeUnmount(() => {
    stopInviteClock();
});
</script>

<style scoped>
.nodes-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1100px;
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
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.page-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}

.offline-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
}

.sas-banner {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
}

.sas-icon {
    margin-top: 2px;
    color: var(--warn);
}

.sas-body {
    flex: 1;
    min-width: 0;
}

.sas-title {
    margin: 0;
    color: var(--warn);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.085em;
    text-transform: uppercase;
}

.sas-text {
    margin: 3px 0 0;
    color: var(--ink);
    font-size: 13px;
    line-height: 1.5;
    overflow-wrap: anywhere;
}

.sas-code {
    display: inline-block;
    margin-left: 2px;
    padding: 1px 5px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--surface);
    color: var(--ink);
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
}

.sas-peer {
    margin: 2px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 24px;
    margin-bottom: 10px;
}

.local-card-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
}

.card-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 0;
}

.card-desc {
    margin: 0 0 10px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.card-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
}

.local-card,
.invite-card,
.pair-card,
.peer-card {
    min-width: 0;
}

.local-name {
    margin-bottom: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--line);
}

.local-name-view {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.local-name-value {
    min-width: 0;
    color: var(--ink);
    font-size: 15px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.local-name-edit {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.local-name-edit .field-input {
    flex: 1;
    min-width: 180px;
}

.nodes-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 0;
    color: var(--muted);
    font-size: 12px;
}

.facts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px 18px;
    margin: 0;
}

.fact {
    min-width: 0;
}

.fact-wide {
    grid-column: 1 / -1;
}

.fact dt,
.fact-label {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.085em;
    text-transform: uppercase;
}

.fact dd {
    min-width: 0;
    margin: 3px 0 0;
    color: var(--ink);
    font-size: 12.5px;
    line-height: 1.45;
}

.wrap {
    overflow-wrap: anywhere;
}

.muted {
    color: var(--muted);
}

.fact-hint {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11px;
}

.pair-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    align-items: start;
}

.invite-result {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
}

.copy-row {
    display: flex;
    align-items: center;
    gap: 6px;
}

.copy-row .field-input {
    flex: 1;
    min-width: 0;
}

.invite-expiry {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--muted);
    font-size: 12px;
}

.invite-expiry.is-expired {
    color: var(--err);
    font-weight: 550;
}

.invite-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
}

.invite-qr-block {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--surface);
}

.invite-qr {
    flex: none;
    width: 168px;
    max-width: 45%;
    padding: 6px;
    border-radius: var(--radius-control);
    background: #ffffff;
}

.invite-qr :deep(svg) {
    display: block;
    width: 100%;
    height: auto;
}

.invite-qr-copy {
    min-width: 0;
}

.invite-qr-label {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
}

.invite-qr-hint {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.45;
}

.pair-or {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 10px 0;
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.085em;
    text-transform: uppercase;
}

.pair-or::before,
.pair-or::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--line);
}

.pair-manual {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
}

.peers-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.nearby-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.nearby-desc {
    margin: -4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.nearby-icon {
    flex: none;
    color: var(--muted);
}

.nearby-use-hint {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
}

.peers-head {
    display: flex;
    align-items: center;
    gap: 8px;
}

.peers-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -0.01em;
}

.peer-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.peer-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.peer-title {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
}

.peer-name {
    margin: 0;
    color: var(--ink);
    font-size: 13.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.status-dot {
    width: 7px;
    height: 7px;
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

.peer-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.ping-latency {
    color: var(--muted);
    font-size: 11px;
}

.peer-scopes {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--line-soft);
}

.scope-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
}

.edit-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

@media (max-width: 900px) {
    .nodes-page {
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

    .pair-grid {
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
    }

    .sas-banner {
        flex-wrap: wrap;
    }
}

@media (max-width: 600px) {
    .facts {
        grid-template-columns: minmax(0, 1fr);
    }

    .pair-manual {
        grid-template-columns: minmax(0, 1fr);
    }

    .invite-qr-block {
        flex-direction: column;
        align-items: flex-start;
    }

    .invite-qr {
        width: 160px;
        max-width: 100%;
    }

    .peer-actions {
        width: 100%;
    }

    .nearby-use-hint {
        flex: 1;
        min-width: 140px;
    }
}
</style>
