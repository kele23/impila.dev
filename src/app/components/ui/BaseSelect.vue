<template>
    <select
        :id="id || undefined"
        class="field-input"
        :value="modelValue"
        :disabled="disabled"
        :aria-invalid="invalid ? 'true' : undefined"
        @change="onChange"
    >
        <option
            v-for="option in options"
            :key="option.value"
            :value="option.value"
            :disabled="option.disabled"
        >
            {{ option.label }}
        </option>
    </select>
</template>

<script setup lang="ts">
import type { SelectOption } from "../../lib/types";

withDefaults(defineProps<{
    modelValue?: string;
    id?: string;
    options: SelectOption[];
    disabled?: boolean;
    invalid?: boolean;
}>(), {
    modelValue: "",
    id: "",
    disabled: false,
    invalid: false,
});

const emit = defineEmits<{ (e: "update:modelValue", value: string): void }>();

function onChange(event: Event): void {
    const target = event.target as HTMLSelectElement;
    emit("update:modelValue", target.value);
}
</script>
