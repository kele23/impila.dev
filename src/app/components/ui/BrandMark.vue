<template>
    <svg
        class="brand-mark"
        xmlns="http://www.w3.org/2000/svg"
        :width="size"
        :height="size"
        viewBox="0 0 48 48"
        aria-hidden="true"
        focusable="false"
    >
        <defs>
            <mask :id="`${uid}-c1`">
                <rect width="48" height="48" fill="#fff" />
                <rect x="10.5" y="17" width="27" height="14" rx="4" fill="#000" stroke="#000" stroke-width="4.8" />
                <rect x="16.5" y="27" width="27" height="14" rx="4" fill="#000" stroke="#000" stroke-width="4.8" />
            </mask>
            <mask :id="`${uid}-c2`">
                <rect width="48" height="48" fill="#fff" />
                <rect x="16.5" y="27" width="27" height="14" rx="4" fill="#000" stroke="#000" stroke-width="4.8" />
            </mask>
        </defs>
        <rect class="pane" x="4.5" y="7" width="27" height="14" rx="4" :mask="`url(#${uid}-c1)`" />
        <rect class="pane" x="10.5" y="17" width="27" height="14" rx="4" :mask="`url(#${uid}-c2)`" />
        <rect class="pane pane-accent" x="16.5" y="27" width="27" height="14" rx="4" />
    </svg>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), {
    size: 22,
});

// Unique per instance so multiple marks on one page cannot share mask ids.
const uid = `impila-mark-${Math.random().toString(36).slice(2, 9)}`;
</script>

<style scoped>
.brand-mark {
    display: block;
    flex: none;
}

.pane {
    fill: var(--ink);
}

.pane-accent {
    fill: var(--accent);
}
</style>
