<template>
    <svg
        class="icon"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        :stroke-width="strokeWidth"
        stroke-linecap="round"
        stroke-linejoin="round"
        :width="dimension"
        :height="dimension"
        aria-hidden="true"
        focusable="false"
    >
        <path v-for="(d, index) in paths" :key="index" :d="d" />
    </svg>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { icons } from "./icons";

const props = withDefaults(
    defineProps<{
        name: string;
        size?: number | string;
        strokeWidth?: number;
    }>(),
    {
        size: 18,
        strokeWidth: 1.8,
    },
);

const paths = computed(() => icons[props.name] ?? []);
const dimension = computed(() => (typeof props.size === "number" ? props.size + "px" : props.size));
</script>
