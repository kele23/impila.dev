<template>
    <DModal ref="modal" :title="title || $t('confirmTitle')">
        <slot />
        <template #footer>
            <button type="button" class="btn action-btn" :class="btnStyle" @click="yes">
                {{ yesText }}
            </button>
            <button type="button" class="btn action-btn" @click="no">
                {{ noText }}
            </button>
        </template>
    </DModal>
</template>

<script>
import DModal from "./DModal.vue";

/**
 * Yes/No confirmation dialog. Imperative show() kept from the bootstrap
 * era so every call site (refs) stays untouched; p6 moved the skin onto
 * DModal + action-btn.
 */
export default {
    components: {
        DModal,
    },
    props: {
        /** action-btn variant applied to the yes button, e.g. "is-danger" */
        btnStyle: {
            type: String,
            default: "is-primary",
        },
        yesText: {
            type: String,
            default: "Yes",
        },
        noText: {
            type: String,
            default: "No",
        },
        title: {
            type: String,
            default: null,
        },
    },
    emits: [ "yes", "no" ],
    methods: {
        show() {
            this.$refs.modal.show();
        },
        hide() {
            this.$refs.modal.hide();
        },
        yes() {
            this.$refs.modal.hide();
            this.$emit("yes");
        },
        no() {
            this.$refs.modal.hide();
            this.$emit("no");
        },
    },
};
</script>
