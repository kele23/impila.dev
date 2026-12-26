<template>
    <BaseModal
        :open="confirmState.open"
        :title="confirmState.title || $t('confirmTitle')"
        size="sm"
        :z-index="250"
        @close="resolveConfirm(false)"
    >
        <p class="confirm-message">{{ confirmState.message }}</p>
        <template #footer>
            <BaseButton variant="secondary" @click="resolveConfirm(false)">
                {{ confirmState.cancelLabel || $t("cancel") }}
            </BaseButton>
            <BaseButton :variant="confirmState.danger ? 'danger' : 'primary'" @click="resolveConfirm(true)">
                {{ confirmState.confirmLabel || $t("appShell.confirm.confirm") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import BaseModal from "./BaseModal.vue";
import BaseButton from "./BaseButton.vue";
import { confirmState, resolveConfirm } from "../../stores/confirm";
</script>

<style scoped>
.confirm-message {
    white-space: pre-line;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
}
</style>
