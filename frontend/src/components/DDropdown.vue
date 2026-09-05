<template>
    <div ref="root" class="relative inline-flex">
        <button
            type="button"
            class="action-btn"
            :class="variantClass"
            :disabled="disabled"
            @click="toggle"
        >
            <slot name="label">
                <font-awesome-icon v-if="icon" :icon="icon" />
                {{ text }}
            </slot>
            <svg class="h-2.5 w-2.5 shrink-0 opacity-70" viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                <path d="M1 1l4 4 4-4" />
            </svg>
        </button>
        <div v-if="open" class="menu-pop top-full mt-1" :class="align === 'right' ? 'right-0' : 'left-0'">
            <slot :close="close" />
        </div>
    </div>
</template>

<script>
/** Bootstrap-free dropdown (p6): toggle button + slotted menu, closes on
 *  outside click; scoped slot hands children a close() for item clicks. */
export default {
    props: {
        text: {
            type: String,
            default: "",
        },
        icon: {
            type: String,
            default: "",
        },
        align: {
            type: String,
            default: "left",
        },
        /** Extra action-btn modifiers, e.g. "is-sm". */
        variant: {
            type: String,
            default: "",
        },
        disabled: {
            type: Boolean,
            default: false,
        },
    },
    data() {
        return {
            open: false,
        };
    },
    computed: {
        variantClass() {
            return this.variant === "" ? [] : this.variant.split(" ");
        },
    },
    watch: {
        open(value) {
            if (value) {
                document.addEventListener("click", this.onDocClick, true);
            } else {
                document.removeEventListener("click", this.onDocClick, true);
            }
        },
    },
    beforeUnmount() {
        document.removeEventListener("click", this.onDocClick, true);
    },
    methods: {
        toggle() {
            this.open = !this.open;
        },
        close() {
            this.open = false;
        },
        onDocClick(event) {
            if (!this.$refs.root.contains(event.target)) {
                this.close();
            }
        },
    },
};
</script>
