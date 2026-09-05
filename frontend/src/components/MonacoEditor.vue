<template>
    <div ref="host" class="monaco-host" />
</template>

<script>
import { monaco } from "../monaco-setup";
import { registerComposeMonaco } from "../compose/monaco-providers";

// Idempotent: the compose completion provider is global to monaco, the
// diagnostics are attached per model by the host page when it wants them.
registerComposeMonaco();

/**
 * Minimal v-model wrapper around a monaco text editor (P7). Hosts size it
 * through CSS; automaticLayout keeps it correct on resize.
 */
export default {
    name: "MonacoEditor",
    props: {
        modelValue: {
            type: String,
            default: "",
        },
        language: {
            type: String,
            default: "yaml",
        },
        disabled: {
            type: Boolean,
            default: false,
        },
    },
    emits: [ "update:modelValue", "focus", "ready" ],
    watch: {
        modelValue(next) {
            if (this.editor && next !== this.editor.getValue()) {
                const position = this.editor.getPosition();
                this.editor.__internalEdit = true;
                this.editor.setValue(next ?? "");
                if (position) {
                    this.editor.setPosition(position);
                }
                this.editor.__internalEdit = false;
            }
        },
        language(next) {
            const model = this.editor && this.editor.getModel();
            if (model) {
                monaco.editor.setModelLanguage(model, next);
            }
        },
        disabled(next) {
            this.editor && this.editor.updateOptions({ readOnly: next });
        },
    },
    mounted() {
        this.editor = monaco.editor.create(this.$refs.host, {
            value: this.modelValue,
            language: this.language,
            readOnly: this.disabled,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: "on",
            wrappingIndent: "same",
            renderLineHighlight: "all",
            smoothScrolling: true,
            fontSize: 14,
            fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
            padding: { top: 8,
                bottom: 8 },
            overviewRulerBorder: false,
            // Suggest/find widgets must escape scrollable card containers.
            fixedOverflowWidgets: true,
        });

        this.editor.onDidChangeModelContent(() => {
            if (!this.editor.__internalEdit) {
                this.$emit("update:modelValue", this.editor.getValue());
            }
        });
        this.editor.onDidFocusEditorWidget(() => this.$emit("focus", true));
        this.editor.onDidBlurEditorWidget(() => this.$emit("focus", false));

        this.$emit("ready", this.editor);
    },
    beforeUnmount() {
        this.editor && this.editor.dispose();
    },
};
</script>

<style scoped>
.monaco-host {
    width: 100%;
    height: 100%;
    overflow: hidden;
}
</style>
