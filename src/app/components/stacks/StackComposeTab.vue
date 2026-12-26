<template>
    <div v-if="isRemote" class="compose-remote panel">
        <BaseEmptyState
            icon="server"
            :title="t('editor.remoteUnavailable.title')"
            :description="t('editor.remoteUnavailable.description')"
        />
    </div>
    <ComposeEditor v-else :stack="stack" />
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import EditorLoading from "../editor/EditorLoading.vue";
import { useI18n } from "../../lib/i18n";
import type { StackInfo } from "../../lib/types";

const props = defineProps<{ stack: StackInfo }>();
const { t } = useI18n();

const ComposeEditor = defineAsyncComponent({
    loader: () => import("../editor/ComposeEditor.vue"),
    loadingComponent: EditorLoading,
    delay: 0,
});
const isRemote = computed(() => Boolean(props.stack.endpoint));
</script>

<style scoped>
.compose-remote {
    display: flex;
    min-height: 260px;
    align-items: center;
    justify-content: center;
    padding: 24px 12px;
}
</style>
