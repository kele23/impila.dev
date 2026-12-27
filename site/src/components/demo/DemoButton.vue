<script setup lang="ts">
import DemoIcon from "./DemoIcon.vue";

withDefaults(
  defineProps<{
    icon: string;
    label: string;
    busyLabel?: string;
    busy?: boolean;
    disabled?: boolean;
    variant?: "ghost" | "accent" | "danger";
  }>(),
  { busy: false, disabled: false, variant: "ghost" },
);

const emit = defineEmits<{ click: [] }>();
</script>

<template>
  <button
    class="d-btn"
    :class="`d-btn--${variant}`"
    type="button"
    :disabled="disabled || busy"
    :aria-busy="busy || undefined"
    @click="emit('click')"
  >
    <span v-if="busy" class="d-spinner" aria-hidden="true"></span>
    <DemoIcon v-else :name="icon" />
    <span>{{ busy ? busyLabel ?? label : label }}</span>
  </button>
</template>
