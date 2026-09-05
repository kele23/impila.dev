<template>
    <div
        class="fixed inset-0 z-[1055] flex items-center justify-center"
        style="background: rgb(0 0 0 / 0.65)"
        @keydown.esc="$emit('cancel')"
    >
        <div class="flex max-h-[88vh] w-[min(1100px,94vw)] flex-col overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-line)] bg-[var(--color-surface)]">
            <div class="flex items-baseline justify-between border-b border-[var(--color-line)] px-4 py-3">
                <h5 class="m-0 text-[15px] font-semibold text-[var(--color-ink)]">
                    {{ $t("composeDiff.title") }}
                </h5>
                <span class="text-[12px] text-[var(--color-ink-muted)]">
                    {{ $t("composeDiff.hint") }}
                </span>
            </div>

            <div
                ref="diffMount"
                class="min-h-0 flex-1 px-2 py-1"
            />

            <div class="flex justify-end gap-2 border-t border-[var(--color-line)] px-4 py-3">
                <button
                    class="btn btn-normal"
                    @click="$emit('cancel')"
                >
                    {{ $t("cancel") }}
                </button>
                <button
                    class="btn btn-primary"
                    @click="$emit('confirm')"
                >
                    {{ $t("composeDiff.deploy") }}
                </button>
            </div>
        </div>
    </div>
</template>

<script>
import { EditorView } from "@codemirror/view";
import { yaml } from "@codemirror/lang-yaml";
import { unifiedMergeView } from "@codemirror/merge";
import { dracula as editorTheme } from "thememirror";

/**
 * Read-only unified diff between the deployed compose file (original) and
 * the pending editor content, shown before a deploy (P3 step 4).
 */
export default {
    name: "ComposeDiffModal",
    props: {
        original: {
            type: String,
            required: true,
        },
        modified: {
            type: String,
            required: true,
        },
    },
    emits: [ "cancel", "confirm" ],
    mounted() {
        this.view = new EditorView({
            doc: this.modified,
            extensions: [
                editorTheme,
                EditorView.editable.of(false),
                EditorView.lineWrapping,
                yaml(),
                unifiedMergeView({
                    original: this.original,
                    highlightChanges: true,
                    gutter: true,
                    mergeControls: false,
                    collapseUnchanged: {
                        margin: 3,
                        minSize: 8,
                    },
                }),
            ],
            parent: this.$refs.diffMount,
        });
    },
    unmounted() {
        this.view?.destroy();
    },
};
</script>
