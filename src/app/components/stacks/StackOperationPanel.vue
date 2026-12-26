<template>
    <section class="op-panel" :class="{ 'is-running': running }" :aria-label="$t('stacks.operation.title')">
        <header class="op-head">
            <BaseSpinner v-if="running" size="sm" :label="$t('stacks.operation.running')" />
            <Icon v-else name="check" :size="14" class="op-done" />
            <span class="section-label">{{ $t("stacks.operation.title") }}</span>
            <code v-if="command" class="op-command mono" :title="command">{{ command }}</code>
            <span v-else class="op-state">{{ running ? $t("stacks.operation.running") : $t("stacks.operation.finished") }}</span>
            <span class="op-spacer"></span>
            <BaseButton
                v-if="running && stoppable"
                variant="danger"
                size="sm"
                icon="stop"
                :loading="stopping"
                :disabled="stopping"
                :title="$t('stopOperationHint')"
                @click="$emit('stop')"
            >
                {{ $t("stopOperation") }}
            </BaseButton>
        </header>
        <pre
            v-if="output.trim().length > 0"
            ref="outputEl"
            class="op-output mono"
            tabindex="0"
            role="log"
            :aria-label="$t('stacks.operation.output')"
            >{{ output }}</pre>
        <p v-else-if="running" class="op-waiting">{{ $t("stacks.operation.waiting") }}</p>
    </section>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

const props = withDefaults(
    defineProps<{
        running?: boolean;
        command?: string;
        output?: string;
        stopping?: boolean;
        stoppable?: boolean;
    }>(),
    {
        running: false,
        command: "",
        output: "",
        stopping: false,
        stoppable: true,
    },
);

defineEmits<{ (e: "stop"): void }>();

const outputEl = ref<HTMLElement | null>(null);

watch(
    () => props.output,
    async () => {
        await nextTick();
        if (outputEl.value) {
            outputEl.value.scrollTop = outputEl.value.scrollHeight;
        }
    },
);
</script>

<style scoped>
.op-panel {
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    overflow: hidden;
}

.op-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 34px;
    padding: 4px 8px 4px 12px;
    background: var(--canvas);
    border-bottom: 1px solid var(--line);
    color: var(--muted);
    font-size: 11.5px;
}

.op-done {
    color: var(--ok);
}

.op-command {
    min-width: 0;
    color: var(--ink);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.op-state {
    color: var(--muted);
    font-size: 11.5px;
}

.op-spacer {
    flex: 1 1 auto;
    min-width: 0;
}

.op-output {
    max-height: 170px;
    margin: 0;
    padding: 8px 12px;
    overflow: auto;
    background: var(--field);
    color: var(--ink);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

.op-waiting {
    padding: 7px 12px;
    color: var(--subtle);
    font-size: 11.5px;
}
</style>
