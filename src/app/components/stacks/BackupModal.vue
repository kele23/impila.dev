<template>
    <BaseModal :open="open" :title="t('stacks.backup.title')" size="lg" :closable="!busy" @close="requestClose">
        <div class="backup-modal">
            <p class="backup-intro">{{ t("stacks.backup.description", { name: stackName }) }}</p>

            <BaseField id="backup-target" :label="t('stacks.backup.targetLabel')" :hint="t('stacks.backup.targetHint')">
                <BaseSelect
                    id="backup-target"
                    v-model="selectedTarget"
                    :options="targetOptions"
                    :disabled="busy || targetsLoading || !hasSelectableTarget"
                    data-cy="backup-target"
                />
            </BaseField>
            <p v-if="targetsLoading" class="backup-state" role="status" data-cy="backup-targets-loading">
                <BaseSpinner size="sm" />
                <span>{{ t("stacks.backup.loadingTargets") }}</span>
            </p>
            <p v-else-if="!targetsError && !hasSelectableTarget" class="backup-error" role="alert">{{ t("stacks.backup.noTargets") }}</p>
            <p v-if="targetsError" class="backup-error" role="alert" data-cy="backup-targets-error">{{ targetsError }}</p>
            <p v-if="targetLocationText" class="backup-target-location" data-cy="backup-target-location">
                <Icon name="database" :size="14" />
                <span>{{ targetLocationText }}</span>
            </p>

            <div class="backup-note" role="note">
                <Icon name="alert" :size="15" />
                <div class="backup-note-text">
                    <p>{{ t("stacks.backup.noteStop") }}</p>
                    <p>{{ t("stacks.backup.noteRestore") }}</p>
                </div>
            </div>

            <section class="backup-snapshots" :aria-label="t('stacks.backup.snapshotsTitle')">
                <h3 class="backup-section-title">{{ t("stacks.backup.snapshotsTitle") }}</h3>
                <p v-if="snapshotsLoading" class="backup-state" role="status" data-cy="backup-snapshots-loading">
                    <BaseSpinner size="sm" />
                    <span>{{ t("stacks.backup.loadingSnapshots") }}</span>
                </p>
                <p v-else-if="snapshotsError" class="backup-error" role="alert" data-cy="backup-snapshots-error">{{ snapshotsError }}</p>
                <BaseEmptyState
                    v-else-if="!orderedSnapshots.length"
                    icon="database"
                    :title="t('stacks.backup.empty')"
                    :description="t('stacks.backup.emptyBody', { name: stackName })"
                />
                <ul v-else class="backup-list">
                    <li v-for="snapshot in orderedSnapshots" :key="snapshot.snapshotId" class="backup-row" data-cy="backup-snapshot">
                        <div class="backup-row-top">
                            <div class="backup-row-main">
                                <div class="backup-row-head">
                                    <span class="backup-row-id mono">{{ snapshot.snapshotId }}</span>
                                    <BaseBadge tone="neutral" :title="volumesTitle(snapshot)">{{
                                        volumeCountLabel(snapshot.volumes.length)
                                    }}</BaseBadge>
                                    <BaseBadge v-if="snapshot.warnings.length > 0" tone="warn" :title="warningsTitle(snapshot)">
                                        {{ warningCountLabel(snapshot.warnings.length) }}
                                    </BaseBadge>
                                </div>
                                <div class="backup-row-meta">
                                    <span>{{ createdLabel(snapshot.createdAt) }}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{{ formatBytes(snapshot.sizeBytes) }}</span>
                                </div>
                            </div>
                            <div class="backup-row-actions">
                                <BaseButton
                                    size="sm"
                                    variant="secondary"
                                    :disabled="busy"
                                    data-cy="backup-restore"
                                    @click="openRestore(snapshot)"
                                >
                                    {{ t("stacks.backup.restore") }}
                                </BaseButton>
                                <BaseButton
                                    size="sm"
                                    variant="ghost"
                                    class="backup-delete"
                                    :disabled="busy"
                                    data-cy="backup-delete"
                                    @click="removeSnapshot(snapshot)"
                                >
                                    {{ t("stacks.backup.delete") }}
                                </BaseButton>
                            </div>
                        </div>
                        <div v-if="snapshot.warnings.length" class="backup-warnings" role="note" data-cy="backup-warnings">
                            <p class="backup-warnings-title">
                                <Icon name="alert" :size="14" />
                                <span>{{ t("stacks.backup.warningsTitle") }}</span>
                            </p>
                            <p class="backup-warnings-note">{{ t("stacks.backup.warningsNote") }}</p>
                            <ul class="backup-warnings-list">
                                <li v-for="(warning, index) in snapshot.warnings" :key="index">{{ warning }}</li>
                            </ul>
                        </div>
                        <div v-if="restoreId === snapshot.snapshotId" class="backup-restore">
                            <p class="backup-restore-intro">
                                {{ t("stacks.backup.restoreDescription", { snapshot: snapshot.snapshotId }) }}
                            </p>
                            <BaseField
                                id="backup-restore-name"
                                :label="t('stacks.backup.restoreNameLabel')"
                                :hint="t('stacks.backup.restoreNameHint')"
                                :error="restoreNameError"
                            >
                                <BaseInput
                                    id="backup-restore-name"
                                    v-model="restoreName"
                                    mono
                                    :disabled="busy"
                                    :invalid="!!restoreNameError"
                                    data-cy="backup-restore-name"
                                />
                            </BaseField>
                            <label class="backup-check">
                                <input v-model="restoreStart" type="checkbox" :disabled="busy" data-cy="backup-restore-start" />
                                <span class="backup-check-text">
                                    <span class="backup-check-label">{{ t("stacks.backup.restoreStartLabel") }}</span>
                                    <span class="backup-check-hint">{{ t("stacks.backup.restoreStartHint") }}</span>
                                </span>
                            </label>
                            <div class="backup-restore-actions">
                                <BaseButton
                                    size="sm"
                                    variant="secondary"
                                    :disabled="busy"
                                    data-cy="backup-restore-cancel"
                                    @click="cancelRestore"
                                >
                                    {{ t("cancel") }}
                                </BaseButton>
                                <BaseButton
                                    size="sm"
                                    variant="primary"
                                    :loading="busyKind === 'restore'"
                                    :disabled="busy || !!restoreNameError || !restoreName"
                                    data-cy="backup-restore-confirm"
                                    @click="restoreSnapshot(snapshot)"
                                >
                                    {{ t("stacks.backup.restoreConfirm") }}
                                </BaseButton>
                            </div>
                        </div>
                    </li>
                </ul>
            </section>

            <BackupScheduleSection
                :endpoint="endpoint"
                :stack-name="stackName"
                :targets="targets"
                :targets-loading="targetsLoading"
                :disabled="busy"
                @saved="onScheduleChanged"
                @deleted="onScheduleChanged"
            />

            <BackupRunsSection :endpoint="endpoint" :stack-name="stackName" :refresh-token="runsRefreshToken" :targets="targets" />

            <p v-if="busy" class="backup-busy" role="status" data-cy="backup-busy">
                <BaseSpinner size="sm" />
                <span>{{ busyLabel }}</span>
            </p>
            <p v-if="liveJob && !busy" class="backup-busy" role="status" data-cy="backup-job-progress">
                <BaseSpinner size="sm" />
                <span>{{ jobLabel(liveJob) }}</span>
            </p>
            <p v-if="busyKind === 'create' || busyKind === 'restore'" class="backup-busy-hint">{{ t("stacks.backup.busyHint") }}</p>
            <p v-if="actionError" class="backup-error" role="alert" data-cy="backup-error">{{ actionError }}</p>
        </div>
        <template #footer>
            <BaseButton variant="secondary" :disabled="busy" data-cy="backup-close" @click="requestClose">
                {{ t("close") }}
            </BaseButton>
            <BaseButton
                variant="primary"
                icon="database"
                :loading="busyKind === 'create'"
                :disabled="busy || targetsLoading || !canCreate"
                data-cy="backup-create"
                @click="createBackup"
            >
                {{ t("stacks.backup.create") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import BackupRunsSection from "./BackupRunsSection.vue";
import BackupScheduleSection from "./BackupScheduleSection.vue";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import { confirm } from "../../stores/confirm";
import { formatBytes, formatDateTime } from "../../lib/format";
import { translate, translateMessage, useI18n } from "../../lib/i18n";
import { onAgentEvent } from "../../lib/socket";
import {
    SNAPSHOT_JOB_EVENT,
    backupTargetOptions,
    createStackSnapshot,
    defaultBackupTarget,
    defaultRestoreStackName,
    deleteStackSnapshot,
    isValidRestoreStackName,
    isSnapshotJobForStack,
    listBackupTargets,
    listStackSnapshots,
    restoreStackSnapshot,
    upsertSnapshotSummary,
} from "../../lib/stack-backup";
import type { SnapshotJobEvent, SnapshotJobPayload, SnapshotSummary, SnapshotTargetInfo } from "../../lib/stack-backup";
import { getStackEntry, refreshBackupStatuses, requestStackList } from "../../stores/stacks";
import { toastSuccess } from "../../stores/toasts";

const props = defineProps<{ open: boolean; stackName: string; endpoint: string }>();
const emit = defineEmits<{ (e: "close"): void; (e: "updated"): void }>();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();

type BusyKind = "" | "create" | "restore" | "delete";

const busyKind = ref<BusyKind>("");
const busy = computed(() => busyKind.value !== "");
const actionError = ref("");
const runsRefreshToken = ref(0);
const activeJob = ref<SnapshotJobEvent | null>(null);

const targets = ref<SnapshotTargetInfo[]>([]);
const targetsLoading = ref(false);
const targetsError = ref("");
const selectedTarget = ref("");

const snapshots = ref<SnapshotSummary[]>([]);
const snapshotsLoading = ref(false);
const snapshotsError = ref("");

const restoreId = ref("");
const restoreName = ref("");
const restoreStart = ref(false);

let targetRequest = 0;
let snapshotRequest = 0;

const targetOptions = computed(() => backupTargetOptions(targets.value, t("stacks.backup.thisNode"), t("stacks.backup.offline")));
const hasSelectableTarget = computed(() => targetOptions.value.some((option) => !option.disabled));
const canCreate = computed(() => targetOptions.value.some((option) => !option.disabled && option.value === selectedTarget.value));

const selectedTargetInfo = computed(() => targets.value.find((item) => item.id === selectedTarget.value) ?? null);
const targetLocationText = computed(() => {
    const info = selectedTargetInfo.value;
    if (!info) {
        return "";
    }
    if (info.location) {
        return t("stacks.backup.targetLocation", { path: info.location });
    }
    return t("stacks.backup.targetLocationPeer", { target: info.label });
});

const orderedSnapshots = computed(() =>
    [...snapshots.value].sort((a, b) => {
        const left = Date.parse(a.createdAt);
        const right = Date.parse(b.createdAt);
        if (Number.isNaN(left) || Number.isNaN(right) || left === right) {
            return b.snapshotId.localeCompare(a.snapshotId);
        }
        return right - left;
    }),
);

const busyLabel = computed(() => {
    switch (busyKind.value) {
        case "create":
            return t("stacks.backup.creating");
        case "restore":
            return t("stacks.backup.restoring");
        case "delete":
            return t("stacks.backup.deleting");
        default:
            return "";
    }
});

const liveJob = computed(() => {
    const job = activeJob.value;
    if (!job || job.status !== "running") {
        return null;
    }
    return job;
});

const restoreNameError = computed(() => {
    if (!restoreId.value) {
        return "";
    }
    const value = restoreName.value.trim();
    if (!value) {
        return t("stacks.backup.restoreNameRequired");
    }
    if (!isValidRestoreStackName(value)) {
        return t("stacks.backup.restoreNameInvalid");
    }
    if (value === props.stackName) {
        return t("stacks.backup.restoreNameSame");
    }
    if (getStackEntry(value, props.endpoint)) {
        return t("stacks.backup.restoreNameExists");
    }
    return "";
});

function errorText(res: { msg?: string; msgi18n?: boolean }, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || translate(fallbackKey);
}

function createdLabel(createdAt: string): string {
    return formatDateTime(createdAt, locale.value);
}

function volumeCountLabel(count: number): string {
    return t("stacks.backup.volumeCount", count);
}

function warningCountLabel(count: number): string {
    return t("stacks.backup.warningCount", count);
}

function volumesTitle(snapshot: SnapshotSummary): string {
    if (!snapshot.volumes.length) {
        return "";
    }
    return t("stacks.backup.volumesTooltip", { volumes: snapshot.volumes.join(", ") });
}

function warningsTitle(snapshot: SnapshotSummary): string {
    return snapshot.warnings.join("\n");
}

function resetRestore(): void {
    restoreId.value = "";
    restoreName.value = "";
    restoreStart.value = false;
}

function resetState(): void {
    targetRequest += 1;
    snapshotRequest += 1;
    runsRefreshToken.value += 1;
    activeJob.value = null;
    actionError.value = "";
    targets.value = [];
    targetsLoading.value = false;
    targetsError.value = "";
    selectedTarget.value = "";
    snapshots.value = [];
    snapshotsLoading.value = false;
    snapshotsError.value = "";
    resetRestore();
}

async function loadSnapshots(): Promise<void> {
    const request = ++snapshotRequest;
    const target = selectedTarget.value;
    if (!target) {
        snapshots.value = [];
        snapshotsLoading.value = false;
        snapshotsError.value = "";
        return;
    }
    snapshotsLoading.value = true;
    snapshotsError.value = "";
    const res = await listStackSnapshots(props.endpoint, props.stackName, target);
    if (request !== snapshotRequest) {
        return;
    }
    snapshotsLoading.value = false;
    if (!res.ok) {
        snapshots.value = [];
        snapshotsError.value = errorText(res, "stacks.backup.errors.snapshots");
        return;
    }
    snapshots.value = res.snapshots ?? [];
}

async function loadTargets(): Promise<void> {
    const request = ++targetRequest;
    targetsLoading.value = true;
    targetsError.value = "";
    const res = await listBackupTargets(props.endpoint, props.stackName);
    if (request !== targetRequest) {
        return;
    }
    targetsLoading.value = false;
    if (!res.ok) {
        targets.value = [];
        targetsError.value = errorText(res, "stacks.backup.errors.targets");
        return;
    }
    targets.value = res.targets ?? [];
    const next = defaultBackupTarget(targets.value) ?? "";
    if (next !== selectedTarget.value) {
        selectedTarget.value = next;
    } else if (next) {
        void loadSnapshots();
    }
}

async function createBackup(): Promise<void> {
    if (busy.value || !canCreate.value) {
        return;
    }
    const target = selectedTarget.value;
    busyKind.value = "create";
    actionError.value = "";
    const res = await createStackSnapshot(props.endpoint, props.stackName, target);
    busyKind.value = "";
    if (!res.ok) {
        actionError.value = errorText(res, "stacks.backup.errors.create");
        return;
    }
    const created = res.snapshot;
    toastSuccess(translate("stacks.backup.created"));
    runsRefreshToken.value += 1;
    void refreshBackupStatuses(props.endpoint, { silent: true });
    emit("updated");
    if (selectedTarget.value === target) {
        if (created) {
            snapshots.value = upsertSnapshotSummary(snapshots.value, created);
        }
        await loadSnapshots();
        if (created && selectedTarget.value === target && !snapshots.value.some((item) => item.snapshotId === created.snapshotId)) {
            snapshots.value = upsertSnapshotSummary(snapshots.value, created);
        }
    }
}

function openRestore(snapshot: SnapshotSummary): void {
    if (busy.value) {
        return;
    }
    actionError.value = "";
    restoreId.value = snapshot.snapshotId;
    restoreName.value = defaultRestoreStackName(props.stackName);
    restoreStart.value = false;
}

function cancelRestore(): void {
    if (busy.value) {
        return;
    }
    resetRestore();
}

async function restoreSnapshot(snapshot: SnapshotSummary): Promise<void> {
    if (busy.value) {
        return;
    }
    if (restoreNameError.value) {
        actionError.value = restoreNameError.value;
        return;
    }
    const targetStackName = restoreName.value.trim();
    const target = selectedTarget.value;
    const ok = await confirm({
        title: t("stacks.backup.restoreConfirmTitle"),
        message: t("stacks.backup.restoreConfirmBody", {
            name: targetStackName,
            snapshot: snapshot.snapshotId,
            stack: props.stackName,
        }),
        confirmLabel: t("stacks.backup.restoreConfirm"),
        cancelLabel: t("cancel"),
    });
    if (!ok || busy.value) {
        return;
    }
    const start = restoreStart.value;
    busyKind.value = "restore";
    actionError.value = "";
    const res = await restoreStackSnapshot(props.endpoint, props.stackName, snapshot.snapshotId, targetStackName, target, start);
    busyKind.value = "";
    if (!res.ok) {
        actionError.value = errorText(res, "stacks.backup.errors.restore");
        return;
    }
    const restoredName = res.stackName || targetStackName;
    toastSuccess(translate("stacks.backup.restored", { name: restoredName }));
    resetRestore();
    runsRefreshToken.value += 1;
    void refreshBackupStatuses(props.endpoint, { silent: true });
    emit("updated");
    await requestStackList(props.endpoint, { silent: true });
    emit("close");
    if (route.name === "stack-detail") {
        await router.push({ name: "stack-detail", params: { name: restoredName } });
    } else {
        await router.push("/stacks/" + restoredName);
    }
}

async function removeSnapshot(snapshot: SnapshotSummary): Promise<void> {
    if (busy.value) {
        return;
    }
    const ok = await confirm({
        title: t("stacks.backup.deleteConfirmTitle"),
        message: t("stacks.backup.deleteConfirmBody", {
            snapshot: snapshot.snapshotId,
            stack: props.stackName,
        }),
        confirmLabel: t("stacks.backup.delete"),
        cancelLabel: t("cancel"),
        danger: true,
    });
    if (!ok || busy.value) {
        return;
    }
    const target = selectedTarget.value;
    busyKind.value = "delete";
    actionError.value = "";
    const res = await deleteStackSnapshot(props.endpoint, props.stackName, snapshot.snapshotId, target);
    busyKind.value = "";
    if (!res.ok) {
        actionError.value = errorText(res, "stacks.backup.errors.delete");
        return;
    }
    toastSuccess(translate("stacks.backup.deleted", { snapshot: snapshot.snapshotId }));
    if (restoreId.value === snapshot.snapshotId) {
        resetRestore();
    }
    runsRefreshToken.value += 1;
    void refreshBackupStatuses(props.endpoint, { silent: true });
    emit("updated");
    if (selectedTarget.value === target) {
        await loadSnapshots();
    }
}

function onScheduleChanged(): void {
    void refreshBackupStatuses(props.endpoint, { silent: true });
    emit("updated");
}

function phaseLabel(phase: string): string {
    const key = `stacks.backup.job.phases.${phase}`;
    const translated = translate(key);
    return translated === key ? phase : translated;
}

function jobLabel(job: SnapshotJobEvent): string {
    const parts = [t("stacks.backup.job.running")];
    parts.push(job.message ? job.message : phaseLabel(job.phase));
    if (typeof job.processedBytes === "number" && typeof job.totalBytes === "number" && job.totalBytes > 0) {
        parts.push(`${formatBytes(job.processedBytes)} / ${formatBytes(job.totalBytes)}`);
    }
    return parts.join(" · ");
}

let offSnapshotJob: (() => void) | undefined;

function subscribeSnapshotJob(): void {
    if (offSnapshotJob) {
        return;
    }
    offSnapshotJob = onAgentEvent(SNAPSHOT_JOB_EVENT, onSnapshotJob);
}

function unsubscribeSnapshotJob(): void {
    offSnapshotJob?.();
    offSnapshotJob = undefined;
}

function onSnapshotJob(raw: unknown): void {
    if (!raw || typeof raw !== "object") {
        return;
    }
    const payload = raw as SnapshotJobPayload;
    if (!isSnapshotJobForStack(payload, props.stackName, props.endpoint)) {
        return;
    }
    const job = payload.job;
    if (!job) {
        return;
    }
    activeJob.value = job;
    if (job.status === "running") {
        return;
    }
    activeJob.value = null;
    runsRefreshToken.value += 1;
    void refreshBackupStatuses(props.endpoint, { silent: true });
    if (job.status === "success") {
        void loadSnapshots();
    }
    emit("updated");
}

function requestClose(): void {
    if (busy.value) {
        return;
    }
    actionError.value = "";
    emit("close");
}

watch(
    () => [props.open, props.stackName, props.endpoint] as const,
    ([open]) => {
        if (open) {
            resetState();
            void loadTargets();
        } else if (!busy.value) {
            resetState();
        }
    },
    { immediate: true },
);

watch(selectedTarget, (target, previous) => {
    if (!props.open || target === previous) {
        return;
    }
    resetRestore();
    actionError.value = "";
    void loadSnapshots();
});

watch(
    () => props.open,
    (open) => {
        if (open) {
            subscribeSnapshotJob();
        } else {
            unsubscribeSnapshotJob();
            activeJob.value = null;
        }
    },
    { immediate: true },
);

onBeforeUnmount(() => {
    unsubscribeSnapshotJob();
});
</script>

<style scoped>
.backup-modal {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.backup-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
}

.backup-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.backup-note :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.backup-note-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.backup-note-text p {
    margin: 0;
}

.backup-target-location {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.backup-target-location :deep(.icon) {
    flex: none;
    margin-top: 1px;
}

.backup-snapshots {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
}

.backup-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
}

.backup-state {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
    color: var(--muted);
    font-size: 12px;
}

.backup-error {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-control);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

.backup-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.backup-row {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--raised);
}

.backup-row-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
}

.backup-warnings {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-control);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.backup-warnings-title {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    font-weight: 600;
}

.backup-warnings-title :deep(.icon) {
    flex: none;
}

.backup-warnings-note {
    margin: 0;
}

.backup-warnings-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding-left: 18px;
    list-style: disc;
}

.backup-warnings-list li {
    overflow-wrap: anywhere;
}

.backup-row-main {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.backup-row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.backup-row-id {
    color: var(--ink);
    font-size: 12.5px;
    overflow-wrap: anywhere;
}

.backup-row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 11.5px;
}

.backup-row-actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 4px;
}

.backup-delete {
    color: var(--err);
}

.backup-delete:hover:not(:disabled) {
    background: var(--err-soft);
}

.backup-restore {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--line);
}

.backup-restore-intro {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.backup-restore-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
}

.backup-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    user-select: none;
}

.backup-check input {
    flex: none;
    margin-top: 2px;
    cursor: pointer;
}

.backup-check input:disabled {
    cursor: default;
}

.backup-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.backup-check-label {
    color: var(--ink);
    font-size: 12.5px;
}

.backup-check-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.backup-busy {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--ink);
    font-size: 12px;
}

.backup-busy-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

@media (max-width: 480px) {
    .backup-row-top {
        flex-direction: column;
    }

    .backup-row-actions {
        align-self: flex-start;
    }
}
</style>
