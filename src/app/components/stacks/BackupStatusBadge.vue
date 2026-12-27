<template>
    <BaseBadge :tone="view.tone" :dot="view.state !== 'none'" :title="title" :mono="false">
        {{ label }}
    </BaseBadge>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { formatBytes, formatDateTime, formatDuration } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { deriveBackupStatus } from "../../lib/stack-backup";
import type { SnapshotStackStatus } from "../../lib/stack-backup";
import BaseBadge from "../ui/BaseBadge.vue";

const props = defineProps<{
    status?: SnapshotStackStatus | null;
}>();

const { t, locale } = useI18n();
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
    timer = setInterval(() => {
        now.value = Date.now();
    }, 60_000);
});

onBeforeUnmount(() => {
    if (timer !== undefined) {
        clearInterval(timer);
    }
});

const view = computed(() => deriveBackupStatus(props.status));

function ageFor(run: { startedAt: string; finishedAt: string | null } | null): string {
    if (!run) {
        return "";
    }
    const stamp = run.finishedAt || run.startedAt;
    const parsed = Date.parse(stamp);
    if (Number.isNaN(parsed)) {
        return "";
    }
    return formatDuration(Math.max(0, now.value - parsed));
}

const label = computed(() => {
    switch (view.value.state) {
        case "running":
            return t("stacks.backup.status.running");
        case "failed":
            return t("stacks.backup.status.failed");
        case "success": {
            const age = ageFor(view.value.lastSuccess);
            const size = view.value.lastSuccess?.sizeBytes;
            if (age && typeof size === "number" && size >= 0) {
                return t("stacks.backup.status.lastSuccess", { age, size: formatBytes(size) });
            }
            if (age) {
                return t("stacks.backup.status.lastSuccessNoSize", { age });
            }
            return t("stacks.backup.status.success");
        }
        default:
            return t("stacks.backup.status.never");
    }
});

const title = computed(() => {
    if (view.value.state === "failed") {
        const parts: string[] = [];
        if (view.value.lastRun?.error) {
            parts.push(view.value.lastRun.error);
        }
        const success = view.value.lastSuccess;
        if (success) {
            const age = ageFor(success);
            if (age) {
                parts.push(t("stacks.backup.status.lastSuccessFailed", { age }));
            }
        }
        return parts.join("\n");
    }
    if (view.value.state === "success" && view.value.lastSuccess) {
        const run = view.value.lastSuccess;
        const stamp = run.finishedAt || run.startedAt;
        return t("stacks.backup.status.lastSuccessTitle", {
            when: formatDateTime(stamp, locale.value),
        });
    }
    return label.value;
});
</script>
