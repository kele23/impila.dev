<template>
    <Teleport to="body">
        <div v-if="open" class="modal-backdrop" :style="{ zIndex }" @mousedown.self="close">
            <div
                ref="panel"
                class="modal-panel card"
                :class="['modal-' + size, { 'modal-foot-sticky': footerSticky }]"
                role="dialog"
                aria-modal="true"
                :aria-labelledby="title ? titleId : undefined"
                tabindex="-1"
            >
                <header v-if="title || $slots.header" class="modal-head">
                    <slot name="header">
                        <h2 :id="titleId" class="modal-title">{{ title }}</h2>
                    </slot>
                    <button v-if="closable" type="button" class="icon-btn modal-close" :aria-label="$t('close')" @click="close">
                        <Icon name="x" :size="16" />
                    </button>
                </header>
                <div class="modal-body">
                    <slot />
                </div>
                <footer v-if="$slots.footer" class="modal-foot">
                    <slot name="footer" />
                </footer>
            </div>
        </div>
    </Teleport>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import Icon from "./Icon.vue";

const props = withDefaults(
    defineProps<{
        open: boolean;
        title?: string;
        size?: "sm" | "md" | "lg";
        closable?: boolean;
        zIndex?: number;
        footerSticky?: boolean;
    }>(),
    {
        title: "",
        size: "md",
        closable: true,
        zIndex: 200,
        footerSticky: false,
    },
);

const emit = defineEmits<{ (e: "close"): void }>();
const panel = ref<HTMLElement | null>(null);
const titleId = useId();

function close(): void {
    if (props.closable) {
        emit("close");
    }
}

function onKeydown(event: KeyboardEvent): void {
    if (props.open && event.key === "Escape") {
        close();
    }
}

watch(
    () => props.open,
    async (open) => {
        if (open) {
            await nextTick();
            panel.value?.focus();
        }
    },
);

onMounted(() => {
    document.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
    document.removeEventListener("keydown", onKeydown);
});
</script>

<style scoped>
.modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 200;
    display: grid;
    place-items: center;
    padding: 16px;
    overflow-y: auto;
    background: var(--backdrop);
}

.modal-panel {
    width: 100%;
    max-height: calc(100vh - 32px);
    overflow-y: auto;
    outline: none;
    box-shadow: var(--shadow-dropdown);
}

.modal-sm {
    max-width: 380px;
}

.modal-md {
    max-width: 520px;
}

.modal-lg {
    max-width: 760px;
}

.modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px 0;
}

.modal-title {
    font-size: 14px;
    font-weight: 600;
}

.modal-close {
    margin-right: -4px;
}

.modal-body {
    padding: 10px 14px 14px;
}

.modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    padding: 0 14px 14px;
}

.modal-foot-sticky .modal-foot {
    position: sticky;
    bottom: 0;
    z-index: 1;
    padding: 10px 14px 12px;
    border-top: 1px solid var(--line);
    border-radius: 0 0 var(--radius-panel) var(--radius-panel);
    background: var(--surface);
}

@media (max-width: 767px) {
    .modal-foot {
        flex-direction: column-reverse;
    }

    .modal-foot :deep(.btn) {
        width: 100%;
    }
}
</style>
