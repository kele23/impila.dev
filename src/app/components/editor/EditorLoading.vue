<template>
    <div class="compose-loading panel">
        <BaseSpinner size="md" :label="$t('explorer.loading')" />
    </div>
</template>

<script setup lang="ts">
import BaseSpinner from "../ui/BaseSpinner.vue";
</script>

<style scoped>
.compose-loading {
    display: flex;
    min-height: 320px;
    align-items: center;
    justify-content: center;
}
</style>
