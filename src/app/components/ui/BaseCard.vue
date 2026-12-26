<template>
    <div class="card" :class="paddingClass">
        <slot />
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

const props = withDefaults(defineProps<{ padding?: "none" | "sm" | "md" | "lg" }>(), {
    padding: "md",
});

const paddingClass = computed(() => {
    switch (props.padding) {
        case "none":
            return "";
        case "sm":
            return "p-3";
        case "lg":
            return "p-5";
        default:
            return "p-4";
    }
});
</script>
