<template>
    <span class="brand-lockup" :style="lockupStyle">
        <BrandMark :size="size" />
        <BrandWordmark class="brand-wordmark" :style="wordmarkStyle" />
    </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import BrandMark from "./BrandMark.vue";
import BrandWordmark from "./BrandWordmark.vue";

// Mark and wordmark proportions follow the kit lockup: wordmark is 36/38 of the
// mark size and the gap is 10/38 of it. The wordmark is outlined vector paths
// (lowercase impil 500 + a 700, tracking -0.035em) with no font dependency.
const props = withDefaults(defineProps<{ size?: number }>(), {
    size: 22,
});

const wordmarkSize = computed(() => Math.round(props.size * 0.95 * 10) / 10);
const lockupStyle = computed(() => ({
    gap: `${Math.round(props.size * 0.27 * 10) / 10}px`,
}));
const wordmarkStyle = computed(() => ({
    fontSize: `${wordmarkSize.value}px`,
}));
</script>

<style scoped>
.brand-lockup {
    display: inline-flex;
    align-items: center;
    flex: none;
    min-width: 0;
}

.brand-wordmark {
    color: var(--ink);
}
</style>
