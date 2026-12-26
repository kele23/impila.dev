<template>
    <button
        class="icon-btn"
        type="button"
        :aria-label="label"
        :title="label"
        :disabled="disabled"
        :aria-pressed="pressed === undefined ? undefined : pressed ? 'true' : 'false'"
    >
        <Icon :name="icon" :size="size" />
    </button>
</template>

<script setup lang="ts">
import Icon from "./Icon.vue";

withDefaults(
    defineProps<{
        icon: string;
        label: string;
        size?: number;
        disabled?: boolean;
        pressed?: boolean;
    }>(),
    {
        size: 18,
        disabled: false,
        pressed: undefined,
    },
);
</script>
