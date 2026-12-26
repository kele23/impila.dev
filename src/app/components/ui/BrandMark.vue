<template>
    <svg
        class="brand-mark"
        xmlns="http://www.w3.org/2000/svg"
        :width="size"
        :height="size"
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
    >
        <rect x="1" y="1" width="22" height="22" rx="5" fill="var(--accent)" />
        <path d="M12 5.1 17.5 8.2v6.3L12 17.6l-5.5-3.1V8.2L12 5.1Z" fill="none" stroke="var(--on-accent)" stroke-width="1.7" stroke-linejoin="round" />
        <path d="M6.5 8.2 12 11.3l5.5-3.1M12 11.3v6.3" fill="none" stroke="var(--on-accent)" stroke-width="1.7" stroke-linejoin="round" />
    </svg>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), {
    size: 22,
});
</script>
