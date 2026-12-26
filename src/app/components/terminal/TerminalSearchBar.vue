<template>
    <div class="term-search" role="search">
        <input
            ref="inputRef"
            v-model="term"
            type="text"
            class="field-input term-search-input"
            :placeholder="t('search.placeholder')"
            :aria-label="t('search.placeholder')"
            @keydown.enter.prevent="find($event.shiftKey ? false : true)"
            @keydown.esc.prevent="emit('close')"
        />
        <BaseIconButton icon="arrow-up" :label="t('search.previous')" @click="find(false)" />
        <BaseIconButton icon="arrow-down" :label="t('search.next')" @click="find(true)" />
        <BaseIconButton icon="x" :label="t('search.close')" @click="emit('close')" />
    </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import { useI18n } from "../../lib/i18n";
import type { SearchPayload } from "./terminal-types";

const { t } = useI18n();
const emit = defineEmits<{
    (e: "find", payload: SearchPayload): void;
    (e: "close"): void;
}>();

const term = ref("");
const inputRef = ref<HTMLInputElement | null>(null);

onMounted(() => {
    void nextTick(() => {
        inputRef.value?.focus();
    });
});

function find(forward: boolean): void {
    emit("find", {
        term: term.value,
        forward,
    });
}
</script>

<style scoped>
.term-search {
    position: absolute;
    top: 8px;
    right: 10px;
    z-index: 6;
    display: flex;
    align-items: center;
    gap: 3px;
    max-width: calc(100% - 20px);
    padding: 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
}

.term-search-input {
    width: 190px;
    height: 28px;
    padding: 0 8px;
    font-size: 12px;
}

@media (max-width: 767px) {
    .term-search-input {
        width: min(140px, 38vw);
        height: 40px;
        font-size: 13px;
    }
}
</style>
