<template>
    <div class="flex h-full min-h-0 flex-col bg-canvas text-ink">
        <div class="flex shrink-0 items-end justify-between gap-3 border-b border-line bg-surface pr-3">
            <div class="flex min-w-0 flex-1 overflow-x-auto">
                <div
                    v-for="tab in tabs"
                    :key="tab.relPath"
                    class="flex shrink-0 cursor-pointer items-center gap-2 border-b-2 py-2 pl-2 pr-2 text-xs"
                    :class="tab.relPath === activeRelPath ? 'border-accent text-ink' : 'border-line text-ink-muted hover:text-ink'"
                    :title="tab.relPath"
                    @click="activate(tab.relPath)"
                >
                    <span v-if="isDirty(tab)" class="h-1.5 w-1.5 shrink-0 rounded-pill bg-warn" :title="$t('explorer.unsaved')" />
                    <span class="max-w-48 truncate font-mono">{{ baseName(tab.relPath) }}</span>
                    <button type="button" class="shrink-0 rounded-control px-1 leading-none text-ink-muted hover:bg-raised hover:text-ink" :title="$t('explorer.closeTab', { name: baseName(tab.relPath) })" @click.stop="closeFile(tab.relPath)">×</button>
                </div>
            </div>
            <button type="button" class="shrink-0 rounded-control border border-line px-3 py-1 text-xs hover:border-accent disabled:opacity-50" :disabled="!canSave" :title="$t('explorer.saveHint')" @click="save">{{ $t("explorer.save") }}</button>
        </div>

        <div v-if="activeTab" class="min-h-0 flex-1 overflow-hidden">
            <code-mirror :model-value="editorText" :extensions="extensions" minimal wrap dark tab @update:model-value="onInput" />
        </div>
        <p v-else class="flex flex-1 items-center justify-center p-6 text-sm text-ink-muted">{{ $t("explorer.noFile") }}</p>
    </div>
</template>

<script>
import CodeMirror from "vue-codemirror6";
import { EditorView, lineNumbers } from "@codemirror/view";
import { yaml } from "@codemirror/lang-yaml";
import { python } from "@codemirror/lang-python";
import { useToast } from "vue-toastification";

const toast = useToast();

/** i18n key per machine-readable readStackFile / writeStackFile failure code. */
const ERROR_KEYS = {
    invalidStackName: "explorer.errors.invalidStackName",
    traversal: "explorer.errors.traversal",
    absolutePath: "explorer.errors.absolutePath",
    notDirectory: "explorer.errors.notDirectory",
    notFile: "explorer.errors.notFile",
    binary: "explorer.errors.binary",
    tooLarge: "explorer.errors.tooLarge",
    error: "explorer.errors.notFound",
};

/** Dark-first look built on the @theme tokens (see style.css). */
const editorTheme = EditorView.theme({
    "&": {
        height: "100%",
        fontSize: "13px",
        fontFamily: "var(--font-mono)",
        backgroundColor: "var(--color-canvas)",
        color: "var(--color-ink)",
    },
    ".cm-gutters": {
        backgroundColor: "var(--color-surface)",
        color: "var(--color-ink-muted)",
    },
}, { dark: true });

/** Language support by file extension; anything else gets no language. */
function languageFor(relPath) {
    const ext = relPath.includes(".") ? relPath.split(".").pop().toLowerCase() : "";
    if (ext === "yaml" || ext === "yml") {
        return yaml();
    }
    if (ext === "env" || ext === "py") {
        return python();
    }
    return null;
}

/**
 * Tabbed editor over a stack folder: owns the open-file model
 * { relPath, text, baseline, mtimeMs } plus one shared CodeMirror instance,
 * reloaded (history and all) whenever the active tab changes.
 */
export default {
    components: {
        CodeMirror,
    },
    props: {
        /** Stack whose files are edited */
        stackName: {
            type: String,
            required: true,
        },
    },
    data() {
        return {
            tabs: [],
            activeRelPath: "",
            editorText: "",
            saving: false,
        };
    },
    computed: {
        activeTab() {
            return this.tabs.find((tab) => tab.relPath === this.activeRelPath) ?? null;
        },
        extensions() {
            const language = languageFor(this.activeTab ? this.activeTab.relPath : "");
            const extensions = [ editorTheme, lineNumbers() ];
            if (language) {
                extensions.push(language);
            }
            return extensions;
        },
        canSave() {
            const tab = this.activeTab;
            return Boolean(tab) && !tab.loading && !this.saving && this.isDirty(tab);
        },
    },
    mounted() {
        window.addEventListener("keydown", this.onKeydown);
    },
    beforeUnmount() {
        window.removeEventListener("keydown", this.onKeydown);
    },
    methods: {
        baseName(relPath) {
            return relPath.split("/").pop();
        },
        errorText(code) {
            return this.$t(ERROR_KEYS[code] ?? "explorer.errors.generic");
        },
        /** dirty is derived from text !== baseline; the active tab lives in editorText. */
        isDirty(tab) {
            if (!tab) {
                return false;
            }
            return (tab.relPath === this.activeRelPath ? this.editorText : tab.text) !== tab.baseline;
        },
        /** Write the editor buffer back into the model of the outgoing tab. */
        flush() {
            const tab = this.activeTab;
            if (tab) {
                tab.text = this.editorText;
            }
        },
        onInput(value) {
            this.editorText = value;
            const tab = this.activeTab;
            if (tab && !tab.loading) {
                tab.text = value;
            }
        },
        activate(relPath) {
            if (relPath === this.activeRelPath) {
                return;
            }
            this.flush();
            this.activeRelPath = relPath;
            const tab = this.activeTab;
            this.editorText = tab ? tab.text : "";
        },
        /** readStackFile; a refusal (binary, too large, ...) never opens a tab. */
        openFile(relPath) {
            if (this.tabs.some((tab) => tab.relPath === relPath)) {
                this.activate(relPath);
                return;
            }
            this.tabs.push({ relPath,
                text: "",
                baseline: "",
                mtimeMs: null,
                loading: true });
            this.activate(relPath);

            this.$root.getSocket().emit("readStackFile", this.stackName, relPath, (res) => {
                // Look the tab up again so every mutation lands on the reactive proxy.
                const tab = this.tabs.find((open) => open.relPath === relPath);
                if (!tab) {
                    return;
                }
                if (!res || res.ok !== true) {
                    this.dropTab(relPath);
                    toast.error(this.$t("explorer.openFailed", {
                        name: this.baseName(relPath),
                        reason: this.errorText(res?.code ?? "error"),
                    }));
                    return;
                }
                tab.text = res.content;
                tab.baseline = res.content;
                tab.mtimeMs = res.mtimeMs;
                tab.loading = false;
                if (this.activeRelPath === relPath) {
                    this.editorText = res.content;
                }
            });
        },
        dropTab(relPath) {
            const index = this.tabs.findIndex((tab) => tab.relPath === relPath);
            if (index === -1) {
                return;
            }
            this.tabs.splice(index, 1);
            if (this.activeRelPath === relPath) {
                const next = this.tabs[index] ?? this.tabs[index - 1] ?? null;
                this.activeRelPath = next ? next.relPath : "";
                this.editorText = next ? next.text : "";
            }
        },
        closeFile(relPath) {
            const tab = this.tabs.find((open) => open.relPath === relPath);
            if (!tab) {
                return;
            }
            if (relPath === this.activeRelPath) {
                this.flush();
            }
            if (this.isDirty(tab) && !window.confirm(this.$t("explorer.closeDirtyConfirm", { name: relPath }))) {
                return;
            }
            this.dropTab(relPath);
        },
        /** writeStackFile, sending the model mtime so the backend can flag conflicts. */
        save() {
            const tab = this.activeTab;
            if (!tab || tab.loading) {
                return;
            }
            tab.text = this.editorText;
            if (!this.isDirty(tab)) {
                return;
            }
            this.saving = true;

            this.$root.getSocket().emit("writeStackFile", this.stackName, tab.relPath, tab.text, tab.mtimeMs, (res) => {
                this.saving = false;
                const current = this.tabs.find((open) => open.relPath === tab.relPath);
                if (!current) {
                    return;
                }
                if (res && res.ok === true) {
                    current.mtimeMs = res.mtimeMs;
                    current.baseline = current.text;
                    toast.info(this.$t("explorer.saved", { name: current.relPath }));
                } else if (res?.code === "conflict") {
                    toast.warning(this.$t("explorer.conflictOnDisk", { name: current.relPath }));
                } else {
                    toast.error(this.$t("explorer.saveFailed", {
                        name: current.relPath,
                        reason: this.errorText(res?.code ?? "error"),
                    }));
                }
            });
        },
        onKeydown(event) {
            if (this.activeTab && (event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "s") {
                event.preventDefault();
                this.save();
            }
        },
    },
};
</script>

<style scoped>
/* vue-codemirror6 mounts the editor into an unsized div: give it the pane's
   height so .cm-editor's 100% (see editorTheme) scrolls internally. */
:deep(.vue-codemirror) {
    height: 100%;
}
</style>
