<template>
    <ComposeEditor :stack="stack" :read-only="readOnly" />
</template>

<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import EditorLoading from "../editor/EditorLoading.vue";
import type { StackInfo } from "../../lib/types";

withDefaults(defineProps<{ stack: StackInfo; readOnly?: boolean }>(), {
    readOnly: false,
});

const ComposeEditor = defineAsyncComponent({
    loader: () => import("../editor/ComposeEditor.vue"),
    loadingComponent: EditorLoading,
    delay: 0,
});
</script>
