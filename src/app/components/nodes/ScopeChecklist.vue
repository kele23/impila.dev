<template>
    <div class="scope-list" role="group" :aria-label="ariaLabel || undefined">
        <label
            v-for="option in options"
            :key="option.value"
            class="scope-option"
            :class="{ 'is-checked': isChecked(option.value), 'is-disabled': disabled }"
        >
            <input
                type="checkbox"
                class="scope-input"
                :checked="isChecked(option.value)"
                :disabled="disabled"
                @change="onChange(option.value, $event)"
            />
            <span class="scope-label">{{ t(option.labelKey) }}</span>
        </label>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "../../lib/i18n";
import type { ApiTokenScope } from "../../lib/types";

const SCOPES: ApiTokenScope[] = ["read", "write", "admin"];

const props = withDefaults(
    defineProps<{
        modelValue: ApiTokenScope[];
        disabled?: boolean;
        ariaLabel?: string;
    }>(),
    {
        disabled: false,
        ariaLabel: "",
    },
);

const emit = defineEmits<{ (e: "update:modelValue", value: ApiTokenScope[]): void }>();

const { t } = useI18n();

const options = computed<{ value: ApiTokenScope; labelKey: string }[]>(() =>
    SCOPES.map((value) => ({
        value,
        labelKey: "nodes.scope." + value,
    })),
);

function isChecked(scope: ApiTokenScope): boolean {
    return props.modelValue.includes(scope);
}

function onChange(scope: ApiTokenScope, event: Event): void {
    const target = event.target as HTMLInputElement | null;
    if (!target) {
        return;
    }
    const next = new Set(props.modelValue);
    const rank = SCOPES.indexOf(scope);
    if (target.checked) {
        for (let index = 0; index <= rank; index += 1) {
            const implied = SCOPES[index];
            if (implied) {
                next.add(implied);
            }
        }
    } else {
        for (let index = rank; index < SCOPES.length; index += 1) {
            const implied = SCOPES[index];
            if (implied) {
                next.delete(implied);
            }
        }
    }
    emit(
        "update:modelValue",
        SCOPES.filter((value) => next.has(value)),
    );
}
</script>

<style scoped>
.scope-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.scope-option {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 30px;
    padding: 0 9px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--field);
    color: var(--ink);
    font-size: 12px;
    cursor: pointer;
    transition:
        border-color 0.16s ease,
        background 0.16s ease;
}

.scope-option:hover {
    border-color: var(--accent-line);
}

.scope-option.is-checked {
    border-color: var(--accent-line);
    background: var(--accent-soft);
}

.scope-option.is-disabled {
    opacity: 0.6;
    cursor: not-allowed;
}

.scope-input {
    width: 14px;
    height: 14px;
    margin: 0;
    accent-color: var(--accent);
}

.scope-label {
    line-height: 1;
}

@media (max-width: 767px) {
    .scope-option {
        min-height: 40px;
        padding: 0 11px;
    }
}
</style>
