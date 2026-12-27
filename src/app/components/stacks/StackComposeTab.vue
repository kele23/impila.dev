<template>
    <ComposeEditor :stack="stack" />
</template>

<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import EditorLoading from "../editor/EditorLoading.vue";
import type { StackInfo } from "../../lib/types";

defineProps<{ stack: StackInfo }>();

const ComposeEditor = defineAsyncComponent({
    loader: () => import("../editor/ComposeEditor.vue"),
    loadingComponent: EditorLoading,
    delay: 0,
});
</script>
