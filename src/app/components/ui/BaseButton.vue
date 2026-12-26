<template>
    <button
        class="btn"
        :class="[variantClass, sizeClass, { 'btn-block': block }]"
        :type="type"
        :disabled="disabled || loading"
        :aria-busy="loading ? 'true' : undefined"
    >
        <BaseSpinner v-if="loading" size="sm" />
        <Icon v-else-if="icon" :name="icon" :size="iconSize" />
        <span v-if="$slots.default" class="btn-label"><slot /></span>
    </button>
</template>

<script setup lang="ts">
import { computed } from "vue";
import Icon from "./Icon.vue";
import BaseSpinner from "./BaseSpinner.vue";

const props = withDefaults(
    defineProps<{
        variant?: "primary" | "secondary" | "ghost" | "danger";
        size?: "sm" | "md" | "lg";
        type?: "button" | "submit" | "reset";
        disabled?: boolean;
        loading?: boolean;
        block?: boolean;
        icon?: string;
    }>(),
    {
        variant: "secondary",
        size: "md",
        type: "button",
        disabled: false,
        loading: false,
        block: false,
        icon: "",
    },
);

const variantClass = computed(() => "btn-" + props.variant);
const sizeClass = computed(() => (props.size === "md" ? "" : "btn-" + props.size));
const iconSize = computed(() => (props.size === "sm" ? 15 : 17));
</script>
