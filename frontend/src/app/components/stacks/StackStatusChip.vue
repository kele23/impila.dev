<template>
    <BaseBadge :tone="info.tone" dot>
        {{ $t(info.key) }}
    </BaseBadge>
</template>

<script setup lang="ts">
import { computed } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import { stackStatusDisplay } from "./stackWorkspace";

const props = defineProps<{ status: number }>();

const info = computed(() => stackStatusDisplay(props.status));
</script>
