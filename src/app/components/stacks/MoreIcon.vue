<template>
    <svg
        class="icon"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="currentColor"
        :width="dimension"
        :height="dimension"
        aria-hidden="true"
        focusable="false"
    >
        <circle cx="5" cy="12" r="1.5" />
        <circle cx="12" cy="12" r="1.5" />
        <circle cx="19" cy="12" r="1.5" />
    </svg>
</template>

<script setup lang="ts">
import { computed } from "vue";

const props = withDefaults(defineProps<{ size?: number | string }>(), {
    size: 18,
});

const dimension = computed(() => (typeof props.size === "number" ? props.size + "px" : props.size));
</script>
