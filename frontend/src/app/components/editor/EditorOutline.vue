<template>
    <div class="ol" role="list" :aria-label="t('editor.outline.title')">
        <button
            v-for="entry in entries"
            :key="entry.id"
            type="button"
            class="ol-row"
            :class="{ 'is-active': entry.id === activeId }"
            role="listitem"
            :title="entry.kind === 'service' ? entry.name : ''"
            @click="$emit('select', entry)"
        >
            <Icon class="ol-icon" :name="iconFor(entry)" :size="13" />
            <span class="ol-name">{{ labelFor(entry) }}</span>
            <span v-if="entry.count !== undefined" class="ol-count mono">{{ entry.count }}</span>
        </button>
    </div>
</template>

<script setup lang="ts">
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import type { OutlineEntry } from "./editor-outline";

defineProps<{
    entries: readonly OutlineEntry[];
    activeId: string;
}>();

defineEmits<{
    (e: "select", entry: OutlineEntry): void;
}>();

const { t } = useI18n();

function iconFor(entry: OutlineEntry): string {
    if (entry.kind === "volumes") {
        return "database";
    }
    if (entry.kind === "networks") {
        return "link";
    }
    return "boxes";
}

function labelFor(entry: OutlineEntry): string {
    if (entry.kind === "volumes") {
        return t("editor.outline.volumes");
    }
    if (entry.kind === "networks") {
        return t("editor.outline.networks");
    }
    return entry.name;
}
</script>

<style scoped>
.ol {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 2px 6px 8px;
}

.ol-row {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    height: 27px;
    min-width: 0;
    padding: 0 8px 0 14px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
}

.ol-row:hover {
    background: var(--raised);
    color: var(--ink);
}

.ol-row.is-active {
    background: var(--sel);
    color: var(--ink);
    box-shadow: inset 2px 0 0 var(--accent);
}

.ol-icon {
    flex: none;
    color: var(--subtle);
}

.ol-row.is-active .ol-icon {
    color: var(--accent);
}

.ol-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ol-count {
    flex: none;
    color: var(--subtle);
    font-size: 10px;
}

@media (max-width: 767px) {
    .ol-row {
        height: 40px;
        font-size: 13px;
    }
}
</style>
