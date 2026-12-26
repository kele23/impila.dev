<template>
    <div class="field">
        <label class="field-label" :for="id || undefined">
            {{ label }}
            <span v-if="required" class="field-required" aria-hidden="true">*</span>
        </label>
        <slot />
        <p v-if="error" class="field-error" role="alert">{{ error }}</p>
        <p v-else-if="hint" class="field-hint">{{ hint }}</p>
    </div>
</template>

<script setup lang="ts">
withDefaults(
    defineProps<{
        label: string;
        id?: string;
        hint?: string;
        error?: string;
        required?: boolean;
    }>(),
    {
        id: "",
        hint: "",
        error: "",
        required: false,
    },
);
</script>

<style scoped>
.field {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.field-required {
    margin-left: 2px;
    color: var(--err);
}
</style>
