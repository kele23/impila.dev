<template>
    <Teleport to="body">
        <div v-if="visible" class="fixed inset-0 z-[1055] flex items-center justify-center p-4">
            <div class="absolute inset-0 bg-black/60" @click="onBackdrop"></div>
            <div
                class="relative flex max-h-[85vh] flex-col overflow-hidden rounded-card border border-line bg-surface shadow-2xl"
                :class="wide ? 'w-[min(56rem,94vw)]' : 'w-[min(32rem,94vw)]'"
            >
                <div class="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2.5">
                    <h5 class="m-0 text-[0.9375rem] font-semibold text-ink">
                        <slot name="title">{{ title }}</slot>
                    </h5>
                    <button
                        type="button"
                        class="ghost-btn shrink-0 rounded-control p-1 text-ink-muted hover:bg-raised hover:text-ink"
                        :aria-label="$t('close')"
                        @click="hide"
                    >
                        <svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                            <path d="M4 4l8 8M12 4l-8 8" />
                        </svg>
                    </button>
                </div>
                <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[0.875rem] text-ink">
                    <slot />
                </div>
                <div v-if="$slots.footer" class="flex shrink-0 items-center justify-end gap-2 border-t border-line px-4 py-3">
                    <slot name="footer" />
                </div>
            </div>
        </div>
    </Teleport>
</template>

<script>
/**
 * Bootstrap-free modal (p6): overlay + Esc + scroll lock, imperative
 * show()/hide() so existing ref-based call sites keep working.
 */
export default {
    props: {
        /** Optional v-model; imperative show()/hide() still work. */
        modelValue: {
            type: Boolean,
            default: null,
        },
        title: {
            type: String,
            default: "",
        },
        wide: {
            type: Boolean,
            default: false,
        },
        /** Backdrop click dismisses; set false for blocking dialogs. */
        dismissible: {
            type: Boolean,
            default: true,
        },
    },
    emits: [ "shown", "hidden", "update:modelValue" ],
    data() {
        return {
            visible: false,
        };
    },
    watch: {
        modelValue(value) {
            if (value !== null) {
                this.visible = Boolean(value);
            }
        },
        visible(value) {
            if (this.modelValue !== null && this.modelValue !== value) {
                this.$emit("update:modelValue", value);
            }
            document.documentElement.classList.toggle("modal-open", value);
            if (value) {
                document.addEventListener("keydown", this.onKeydown);
                this.$emit("shown");
            } else {
                document.removeEventListener("keydown", this.onKeydown);
                this.$emit("hidden");
            }
        },
    },
    beforeUnmount() {
        document.documentElement.classList.remove("modal-open");
        document.removeEventListener("keydown", this.onKeydown);
    },
    methods: {
        show() {
            this.visible = true;
        },
        hide() {
            this.visible = false;
        },
        onKeydown(event) {
            if (event.key === "Escape") {
                this.hide();
            }
        },
        onBackdrop() {
            if (this.dismissible) {
                this.hide();
            }
        },
    },
};
</script>
