<template>
    <span
        class="spinner"
        :class="'spinner-' + size"
        :role="label ? 'status' : undefined"
        :aria-label="label || undefined"
        :aria-hidden="label ? undefined : 'true'"
    ></span>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ size?: "sm" | "md" | "lg"; label?: string }>(), {
    size: "md",
    label: "",
});
</script>

<style scoped>
.spinner {
    display: inline-block;
    flex: none;
    border: 2px solid var(--line);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spinner-rotate 0.7s linear infinite;
}

.spinner-sm {
    width: 14px;
    height: 14px;
}

.spinner-md {
    width: 20px;
    height: 20px;
}

.spinner-lg {
    width: 28px;
    height: 28px;
    border-width: 3px;
}

@keyframes spinner-rotate {
    to {
        transform: rotate(360deg);
    }
}

@media (prefers-reduced-motion: reduce) {
    .spinner {
        animation-duration: 1.6s;
    }
}
</style>
