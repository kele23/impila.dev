<template>
    <div
        class="fixed inset-0 z-[1055] flex items-center justify-center"
        style="background: rgb(0 0 0 / 0.65)"
        @keydown.esc="$emit('cancel')"
    >
        <div class="flex max-h-[88vh] w-[min(68.75rem,94vw)] flex-col overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-line)] bg-[var(--color-surface)]">
            <div class="flex items-baseline justify-between border-b border-[var(--color-line)] px-4 py-3">
                <h5 class="m-0 text-[0.9375rem] font-semibold text-[var(--color-ink)]">
                    {{ $t("composeDiff.title") }}
                </h5>
                <span class="text-xs text-[var(--color-ink-muted)]">
                    {{ $t("composeDiff.hint") }}
                </span>
            </div>

            <div
                ref="diffMount"
                class="min-h-0 flex-1 px-2 py-1"
            />

            <div class="flex justify-end gap-2 border-t border-[var(--color-line)] px-4 py-3">
                <button
                    class="btn action-btn"
                    @click="$emit('cancel')"
                >
                    {{ $t("cancel") }}
                </button>
                <button
                    class="btn action-btn is-primary"
                    @click="$emit('confirm')"
                >
                    {{ $t("composeDiff.deploy") }}
                </button>
            </div>
        </div>
    </div>
</template>

<script>
import { monaco } from "../monaco-setup";

/**
 * Read-only side-by-side diff between the deployed compose file (original) and
 * the pending editor content, shown before a deploy (P3 step 4). Monaco's
 * native diff editor; dockge-dark is applied globally by monaco-setup.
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
        this.models = [];
        this.diff = monaco.editor.createDiffEditor(this.$refs.diffMount, {
            renderSideBySide: true,
            readOnly: true,
            originalEditable: false,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            renderOverviewRuler: false,
            fontSize: 14,
            fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
        });

        this.models.push(monaco.editor.createModel(this.original, "yaml"));
        this.models.push(monaco.editor.createModel(this.modified, "yaml"));
        this.diff.setModel({
            original: this.models[0],
            modified: this.models[1],
        });
    },
    beforeUnmount() {
        for (const model of this.models) {
            model.dispose();
        }
        this.diff?.dispose();
    },
};
</script>
