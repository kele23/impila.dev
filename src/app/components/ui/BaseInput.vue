<template>
    <input
        :id="id || undefined"
        class="field-input"
        :class="{ 'field-input-mono': mono }"
        :value="modelValue"
        :type="type"
        :placeholder="placeholder || undefined"
        :disabled="disabled"
        :required="required"
        :autocomplete="autocomplete || undefined"
        :aria-invalid="invalid ? 'true' : undefined"
        @input="onInput"
    />
</template>

<script setup lang="ts">
withDefaults(
    defineProps<{
        modelValue?: string;
        id?: string;
        type?: string;
        placeholder?: string;
        disabled?: boolean;
        required?: boolean;
        autocomplete?: string;
        invalid?: boolean;
        mono?: boolean;
    }>(),
    {
        modelValue: "",
        id: "",
        type: "text",
        placeholder: "",
        disabled: false,
        required: false,
        autocomplete: "",
        invalid: false,
        mono: false,
    },
);

const emit = defineEmits<{ (e: "update:modelValue", value: string): void }>();

function onInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    emit("update:modelValue", target.value);
}
</script>

<style scoped>
.field-input-mono {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
}
</style>
