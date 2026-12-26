<template>
    <span class="chip" :class="['chip-' + tone, { 'chip-mono': mono }]">
        <span v-if="dot" class="chip-dot" aria-hidden="true"></span>
        <slot />
    </span>
</template>

<script setup lang="ts">
withDefaults(
    defineProps<{
        tone?: "neutral" | "ok" | "warn" | "err" | "accent";
        dot?: boolean;
        mono?: boolean;
    }>(),
    {
        tone: "neutral",
        dot: false,
        mono: false,
    },
);
</script>

<style scoped>
.chip-dot {
    width: 6px;
    height: 6px;
    flex: none;
    border-radius: 50%;
    background: currentColor;
}

.chip-mono {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
}
</style>
