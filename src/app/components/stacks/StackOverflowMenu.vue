<template>
    <div ref="root" class="ov-root">
        <button
            type="button"
            class="icon-btn"
            :aria-label="t('stacks.header.more')"
            :title="t('stacks.header.more')"
            :disabled="disabled"
            aria-haspopup="menu"
            :aria-expanded="open ? 'true' : 'false'"
            @click="toggle"
        >
            <MoreIcon :size="18" />
        </button>
        <div v-if="open" class="ov-menu" role="menu" :aria-label="t('stacks.header.more')">
            <button type="button" role="menuitem" class="ov-item" :disabled="disabled" @click="run('deploy-build')">
                {{ t("deployStackBuild") }}
            </button>
            <button type="button" role="menuitem" class="ov-item" :disabled="disabled" @click="run('update')">
                {{ t("updateStack") }}
            </button>
            <button type="button" role="menuitem" class="ov-item" :disabled="disabled" data-cy="stack-move" @click="run('move')">
                {{ t("stacks.move.action") }}
            </button>
            <button type="button" role="menuitem" class="ov-item" :disabled="disabled" data-cy="stack-backup" @click="run('backup')">
                {{ t("stacks.backup.action") }}
            </button>
            <button type="button" role="menuitem" class="ov-item" :disabled="disabled" @click="run('down')">
                {{ t("downStack") }}
            </button>
            <div class="ov-sep" role="separator"></div>
            <button type="button" role="menuitem" class="ov-item is-danger" :disabled="disabled" @click="run('delete')">
                {{ t("deleteStack") }}
            </button>
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import MoreIcon from "./MoreIcon.vue";
import { useDismiss } from "../../lib/dom";
import { useI18n } from "../../lib/i18n";

type MenuAction = "deploy-build" | "update" | "move" | "backup" | "down" | "delete";

const props = withDefaults(defineProps<{ disabled?: boolean }>(), {
    disabled: false,
});

const emit = defineEmits<{
    (e: "deploy-build"): void;
    (e: "update"): void;
    (e: "move"): void;
    (e: "backup"): void;
    (e: "down"): void;
    (e: "delete"): void;
}>();

const { t } = useI18n();
const root = ref<HTMLElement | null>(null);
const open = ref(false);

useDismiss(root, () => {
    open.value = false;
});

function toggle(): void {
    if (props.disabled) {
        return;
    }
    open.value = !open.value;
}

function run(action: MenuAction): void {
    open.value = false;
    if (props.disabled) {
        return;
    }
    switch (action) {
        case "deploy-build":
            emit("deploy-build");
            break;
        case "update":
            emit("update");
            break;
        case "move":
            emit("move");
            break;
        case "backup":
            emit("backup");
            break;
        case "down":
            emit("down");
            break;
        case "delete":
            emit("delete");
            break;
    }
}
</script>

<style scoped>
.ov-root {
    position: relative;
    display: inline-flex;
    flex: none;
}

.ov-menu {
    position: absolute;
    top: calc(100% + 5px);
    right: 0;
    z-index: 80;
    min-width: 190px;
    padding: 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
}

.ov-item {
    display: flex;
    align-items: center;
    width: 100%;
    height: 30px;
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
    text-align: left;
    white-space: nowrap;
}

.ov-item:hover:not(:disabled) {
    background: var(--raised);
}

.ov-item:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.ov-item.is-danger {
    color: var(--err);
}

.ov-item.is-danger:hover:not(:disabled) {
    background: var(--err-soft);
}

.ov-sep {
    height: 1px;
    margin: 4px 8px;
    background: var(--line);
}

@media (max-width: 767px) {
    .ov-item {
        height: 40px;
        font-size: 13px;
    }
}
</style>
