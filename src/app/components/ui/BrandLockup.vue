<template>
    <span class="brand-lockup" :style="lockupStyle">
        <BrandMark :size="size" />
        <span class="brand-wordmark" :style="wordmarkStyle"><span>impil</span><span class="wordmark-end">a</span></span>
    </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import BrandMark from "./BrandMark.vue";

// Mark and wordmark proportions follow the kit lockup: wordmark is 36/38 of the
// mark size and the gap is 10/38 of it. The wordmark is always lowercase.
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
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Liberation Sans", Arial, sans-serif;
    font-weight: 500;
    letter-spacing: -0.035em;
    line-height: 1;
    color: var(--ink);
    white-space: nowrap;
}

.wordmark-end {
    font-weight: 700;
}
</style>
