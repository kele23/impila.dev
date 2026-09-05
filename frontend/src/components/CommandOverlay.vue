<template>
    <div v-if="open" class="fixed inset-0 z-[1080] flex items-start justify-center bg-black/60 pt-[12vh]" @click.self="close">
        <div class="w-[min(36rem,92vw)] overflow-hidden rounded-card border border-line bg-surface shadow-xl">
            <div class="flex items-center gap-2 border-b border-line px-3">
                <font-awesome-icon icon="search" class="shrink-0 text-subtle" />
                <input
                    ref="input"
                    v-model="query"
                    type="text"
                    class="h-10 w-full border-0 bg-transparent text-sm text-ink outline-none placeholder:text-subtle"
                    :placeholder="placeholder"
                    autocomplete="off"
                    @keydown="onKeydown"
                >
            </div>
            <ul class="max-h-[50vh] overflow-y-auto py-1">
                <li v-for="(item, i) in shown" :key="item.id">
                    <button
                        type="button"
                        class="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[0.8125rem]"
                        :class="i === index ? 'bg-raised text-ink' : 'text-ink-muted'"
                        @mouseenter="index = i"
                        @click="pick(item)"
                    >
                        <span class="truncate">{{ item.label }}</span>
                        <span v-if="item.meta" class="shrink-0 font-mono text-[0.6875rem] text-subtle">{{ item.meta }}</span>
                    </button>
                </li>
                <li v-if="shown.length === 0" class="px-3 py-2 text-sm text-subtle">{{ $t("overlay.empty") }}</li>
            </ul>
        </div>
    </div>
</template>

<script>
import { fuzzyFilter } from "../util-fuzzy";

/**
 * Generic fuzzy overlay (VS Code quick-open shape): items are
 * { id, label, meta } and selection is emitted, never handled here —
 * the parent decides what an id means (open a file, run a command).
 */
export default {
    props: {
        open: {
            type: Boolean,
            default: false,
        },
        items: {
            type: Array,
            default: () => [],
        },
        placeholder: {
            type: String,
            default: "",
        },
    },
    emits: [ "select", "close" ],
    data() {
        return {
            query: "",
            index: 0,
        };
    },
    computed: {
        shown() {
            return fuzzyFilter(this.query, this.items).slice(0, 60);
        },
    },
    watch: {
        open(value) {
            if (value) {
                this.query = "";
                this.index = 0;
                this.$nextTick(() => this.$refs.input?.focus());
            }
        },
        shown() {
            this.index = 0;
        },
    },
    methods: {
        onKeydown(event) {
            if (event.key === "ArrowDown") {
                event.preventDefault();
                this.index = Math.min(this.index + 1, this.shown.length - 1);
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                this.index = Math.max(this.index - 1, 0);
            } else if (event.key === "Enter") {
                event.preventDefault();
                const item = this.shown[this.index];
                if (item) {
                    this.pick(item);
                }
            } else if (event.key === "Escape") {
                event.preventDefault();
                this.close();
            }
        },
        pick(item) {
            this.$emit("select", item);
        },
        close() {
            this.$emit("close");
        },
    },
};
</script>
