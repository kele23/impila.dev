<template>
    <div class="tabs" role="tablist" :aria-label="label || undefined">
        <button
            v-for="tab in tabs"
            :key="tab.key"
            type="button"
            role="tab"
            class="tab"
            :class="{ 'is-active': tab.key === modelValue }"
            :aria-selected="tab.key === modelValue ? 'true' : 'false'"
            @click="selectTab(tab.key)"
        >
            <Icon v-if="tab.icon" :name="tab.icon" :size="15" />
            <span>{{ tab.label }}</span>
            <span v-if="tab.count !== undefined" class="tab-count">{{ tab.count }}</span>
        </button>
    </div>
</template>

<script setup lang="ts">
import Icon from "./Icon.vue";
import type { TabItem } from "../../lib/types";

withDefaults(
    defineProps<{
        modelValue?: string;
        tabs: TabItem[];
        label?: string;
    }>(),
    {
        modelValue: "",
        label: "",
    },
);

const emit = defineEmits<{ (e: "update:modelValue", value: string): void }>();

function selectTab(key: string): void {
    emit("update:modelValue", key);
}
</script>
