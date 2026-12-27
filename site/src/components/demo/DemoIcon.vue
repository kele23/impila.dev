<script setup lang="ts">
defineProps<{ name: string }>();
</script>

<template>
  <svg class="d-icon" aria-hidden="true"><use :href="`/icons.svg#${name}`"></use></svg>
</template>

<style scoped>
.d-icon {
  width: 1em;
  height: 1em;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
  vertical-align: -0.14em;
}
</style>
