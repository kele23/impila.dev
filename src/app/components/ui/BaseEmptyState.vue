<template>
    <div class="empty-state">
        <span class="empty-icon">
            <Icon :name="icon" :size="20" />
        </span>
        <p class="empty-title">{{ title }}</p>
        <p v-if="description" class="empty-description">{{ description }}</p>
        <div v-if="$slots.action" class="empty-action">
            <slot name="action" />
        </div>
    </div>
</template>

<script setup lang="ts">
import Icon from "./Icon.vue";

withDefaults(
    defineProps<{
        title: string;
        description?: string;
        icon?: string;
    }>(),
    {
        description: "",
        icon: "layers",
    },
);
</script>

<style scoped>
.empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    text-align: center;
}

.empty-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    margin-bottom: 12px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--raised);
    color: var(--muted);
}

.empty-title {
    color: var(--ink);
    font-size: 13px;
    font-weight: 600;
}

.empty-description {
    max-width: 42ch;
    margin-top: 4px;
    color: var(--muted);
    font-size: 12px;
}

.empty-action {
    margin-top: 12px;
}
</style>
