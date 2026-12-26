<template>
    <div class="toast-host" aria-live="polite" aria-atomic="false">
        <TransitionGroup name="toast">
            <div
                v-for="toast in toasts"
                :key="toast.id"
                class="toast"
                :class="'toast-' + toast.kind"
                :role="toast.kind === 'error' ? 'alert' : 'status'"
            >
                <Icon :name="icons[toast.kind]" :size="15" class="toast-icon" />
                <p class="toast-message">{{ toast.message }}</p>
                <button
                    type="button"
                    class="toast-close"
                    :aria-label="t('appShell.toast.dismiss')"
                    @click="dismissToast(toast.id)"
                >
                    <Icon name="x" :size="13" />
                </button>
            </div>
        </TransitionGroup>
    </div>
</template>

<script setup lang="ts">
import { useI18n } from "../../lib/i18n";
import { dismissToast, toasts } from "../../stores/toasts";
import type { ToastKind } from "../../stores/toasts";
import Icon from "./Icon.vue";

const { t } = useI18n();

const icons: Record<ToastKind, string> = {
    success: "check",
    error: "alert",
    warning: "alert",
    info: "info",
};
</script>

<style scoped>
.toast-host {
    position: fixed;
    bottom: 18px;
    left: 50%;
    z-index: 300;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: min(420px, calc(100vw - 24px));
    transform: translateX(-50%);
    pointer-events: none;
}

.toast {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    max-width: 100%;
    padding: 8px 8px 8px 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--raised);
    color: var(--ink);
    pointer-events: auto;
}

.toast-icon {
    margin-top: 1px;
    color: var(--accent);
}

.toast-message {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.toast-close {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    margin: -1px -1px 0 0;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
}

.toast-close:hover {
    color: var(--ink);
    background: var(--raised-2);
}

.toast-success .toast-icon {
    color: var(--ok);
}

.toast-error .toast-icon {
    color: var(--err);
}

.toast-warning .toast-icon {
    color: var(--warn);
}

.toast-enter-active,
.toast-leave-active {
    transition: opacity 0.15s ease, transform 0.15s ease;
}

.toast-enter-from,
.toast-leave-to {
    opacity: 0;
    transform: translateY(8px);
}

.toast-move {
    transition: transform 0.15s ease;
}

@media (max-width: 767px) {
    .toast-host {
        bottom: 14px;
        width: calc(100vw - 24px);
    }
}
</style>
