<template>
    <div class="flex h-full min-h-0 flex-col bg-canvas text-ink">
        <div class="flex shrink-0 items-end justify-between gap-3 border-b border-line bg-surface pr-3">
            <div class="flex min-w-0 flex-1 overflow-x-auto">
                <div
                    v-for="tab in tabs"
                    :key="tab.relPath"
                    class="flex h-[2.1875rem] shrink-0 cursor-pointer items-center gap-2 border-r border-line py-2 pl-3 pr-2 text-xs"
                    :class="tab.relPath === activeRelPath ? 'border-b-2 border-b-accent bg-canvas text-ink' : 'border-b-2 border-b-line bg-surface text-ink-muted hover:bg-raised hover:text-ink'"
                    :title="tab.relPath"
                    @click="activate(tab.relPath)"
                >
                    <span v-if="isDirty(tab)" class="h-1.5 w-1.5 shrink-0 rounded-pill bg-warn" :title="$t('explorer.unsaved')" />
                    <span class="max-w-48 truncate">{{ baseName(tab.relPath) }}</span>
                    <button type="button" class="ghost-btn shrink-0 rounded-control px-1 leading-none text-ink-muted hover:bg-raised hover:text-ink" :title="$t('explorer.closeTab', { name: baseName(tab.relPath) })" @click.stop="closeFile(tab.relPath)">×</button>
                </div>
            </div>
            <button type="button" class="ghost-btn shrink-0 self-center rounded-control border border-line bg-transparent px-3 py-1 text-xs text-ink-muted hover:border-accent hover:text-accent disabled:opacity-40" :disabled="!canSave" :title="$t('explorer.saveHint')" @click="save()">{{ $t("explorer.save") }}</button>
        </div>

        <!-- One monaco surface for all tabs: v-show (not v-if) keeps the host
             element mounted so the editor is created exactly once. -->
        <div v-show="activeTab" class="min-h-0 flex-1 overflow-hidden">
            <div ref="editorHost" class="h-full w-full" />
        </div>
        <p v-if="!activeTab" class="flex flex-1 items-center justify-center p-6 text-sm text-ink-muted">{{ $t("explorer.noFile") }}</p>
    </div>
</template>

<script>
import { monaco } from "../../monaco-setup";
import { attachComposeDiagnostics, formatComposeModel } from "../../compose/monaco-providers";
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

/** Monaco language id by file name: compose files are yaml, .env/.py share python. */
function languageFor(relPath) {
    const name = relPath.split("/").pop().toLowerCase();
    if (name.endsWith(".yaml") || name.endsWith(".yml")) {
        return "yaml";
    }
    if (name.endsWith(".py") || name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) {
        return "python";
    }
    return "plaintext";
}

/** Stable per-file model URI: the identity that lets a tab model outlive switching. */
function modelUri(stackName, relPath) {
    return monaco.Uri.parse("inmemory://dockge/" + stackName + "/" + relPath);
}

/**
 * Tabbed editor over a stack folder: ONE monaco editor whose model is swapped
 * per tab. Each open file owns a model (text plus native undo history) keyed
 * by an inmemory://dockge URI, so switching tabs or re-opening a closed one
 * never loses history; per-tab bookkeeping is just { relPath, baseline, mtimeMs }.
 */
export default {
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
            saving: false,
            // Monaco models are plain objects Vue never tracks: the content
            // listener bumps this counter so dirty dots and canSave recompute.
            revision: 0,
        };
    },
    emits: [ "active" ],
    computed: {
        activeTab() {
            return this.tabs.find((tab) => tab.relPath === this.activeRelPath) ?? null;
        },
        canSave() {
            const tab = this.activeTab;
            return Boolean(tab) && !tab.loading && !this.saving && this.isDirty(tab);
        },
    },
    watch: {
        activeRelPath(next) {
            this.$emit("active", next);
        },
    },
    mounted() {
        window.addEventListener("keydown", this.onKeydown);
        this.blankModel = monaco.editor.createModel("", "plaintext");
        this.editor = monaco.editor.create(this.$refs.editorHost, {
            model: this.blankModel,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: "on",
            fontSize: 14,
            fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
            padding: {
                top: 8,
                bottom: 8,
            },
        });
        // The content listener must always sit on the CURRENT model, so it is
        // re-attached every time setModel switches tabs.
        this.modelListener = this.editor.onDidChangeModel(() => {
            this.attachContentListener();
            this.attachDiagnosticsForCurrentModel();
        });
        this.attachContentListener();

        // Same compose affordances as the add-flow editor: prettier format via
        // keyboard + context menu (yaml models only).
        this.diagnosticsAttached = new Set();
        this.editor.addAction({
            id: "dockge.explorerFormat",
            label: this.$t("composeDiff.format"),
            keybindings: [ monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF ],
            contextMenuGroupId: "1_modification",
            contextMenuOrder: 1.2,
            run: (editor) => {
                if (editor.getModel() && editor.getModel().getLanguageId() === "yaml") {
                    formatComposeModel(editor);
                }
            },
        });
    },
    beforeUnmount() {
        window.removeEventListener("keydown", this.onKeydown);
        this.modelListener?.dispose();
        this.contentListener?.dispose();
        for (const tab of this.tabs) {
            this.modelFor(tab.relPath)?.dispose();
        }
        this.blankModel?.dispose();
        this.editor?.dispose();
    },
    methods: {
        baseName(relPath) {
            return relPath.split("/").pop();
        },
        errorText(code) {
            return this.$t(ERROR_KEYS[code] ?? "explorer.errors.generic");
        },
        /** The monaco model owning this tab's text, or null while still loading. */
        modelFor(relPath) {
            if (!relPath) {
                return null;
            }
            return monaco.editor.getModel(modelUri(this.stackName, relPath));
        },
        attachContentListener() {
            this.contentListener?.dispose();
            const model = this.editor.getModel();
            this.contentListener = model ? model.onDidChangeContent(() => {
                this.revision++;
            }) : null;
        },
        /** Inline compose diagnostics per yaml model, attached once each. */
        attachDiagnosticsForCurrentModel() {
            const model = this.editor.getModel();
            if (!model || model.getLanguageId() !== "yaml") {
                return;
            }
            const key = model.uri.toString();
            if (this.diagnosticsAttached.has(key)) {
                return;
            }
            this.diagnosticsAttached.add(key);
            attachComposeDiagnostics(model);
        },
        /** dirty is derived from the model value against the on-disk baseline. */
        isDirty(tab) {
            if (!tab) {
                return false;
            }
            const model = this.modelFor(tab.relPath);
            // Reading `revision` is what re-registers the dependency the
            // content listener invalidates; models themselves are not reactive.
            return Boolean(model) && this.revision >= 0 && model.getValue() !== tab.baseline;
        },
        /** Point the single editor surface at relPath's model (blank when none). */
        showModel(relPath) {
            const model = this.modelFor(relPath) ?? this.blankModel;
            if (model !== this.editor.getModel()) {
                this.editor.setModel(model);
            }
        },
        activate(relPath) {
            if (relPath === this.activeRelPath) {
                return;
            }
            this.activeRelPath = relPath;
            this.showModel(relPath);
        },
        /** readStackFile; a refusal (binary, too large, ...) never opens a tab. */
        openFile(relPath) {
            if (this.tabs.some((tab) => tab.relPath === relPath)) {
                this.activate(relPath);
                return;
            }
            this.tabs.push({ relPath,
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
                // A model that survives (closed earlier in this page lifetime)
                // keeps its text and undo stack; baseline always resets to the
                // fresh disk read, so any drift shows up as dirty.
                const uri = modelUri(this.stackName, relPath);
                if (!monaco.editor.getModel(uri)) {
                    monaco.editor.createModel(res.content, languageFor(relPath), uri);
                }
                tab.baseline = res.content;
                tab.mtimeMs = res.mtimeMs;
                tab.loading = false;
                if (this.activeRelPath === relPath) {
                    this.showModel(relPath);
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
                this.showModel(this.activeRelPath);
            }
            // Closing a tab must dispose its model: monaco keeps it otherwise.
            this.modelFor(relPath)?.dispose();
        },
        closeFile(relPath) {
            const tab = this.tabs.find((open) => open.relPath === relPath);
            if (!tab) {
                return;
            }
            if (this.isDirty(tab) && !window.confirm(this.$t("explorer.closeDirtyConfirm", { name: relPath }))) {
                return;
            }
            this.dropTab(relPath);
        },
        /** writeStackFile, sending the model mtime so the backend can flag conflicts. Resolves true when the file landed. */
        save(relPath) {
            const tab = relPath ? this.tabs.find((open) => open.relPath === relPath) : this.activeTab;
            if (!tab || tab.loading) {
                return Promise.resolve(false);
            }
            const model = this.modelFor(tab.relPath);
            if (!model || !this.isDirty(tab)) {
                return Promise.resolve(false);
            }
            this.saving = true;

            return new Promise((resolve) => {
                this.$root.getSocket().emit("writeStackFile", this.stackName, tab.relPath, model.getValue(), tab.mtimeMs, (res) => {
                    this.saving = false;
                    const current = this.tabs.find((open) => open.relPath === tab.relPath);
                    if (!current) {
                        resolve(false);
                        return;
                    }
                    if (res && res.ok === true) {
                        const saved = this.modelFor(current.relPath);
                        current.mtimeMs = res.mtimeMs;
                        current.baseline = saved ? saved.getValue() : current.baseline;
                        toast.info(this.$t("explorer.saved", { name: current.relPath }));
                        resolve(true);
                    } else if (res?.code === "conflict") {
                        toast.warning(this.$t("explorer.conflictOnDisk", { name: current.relPath }));
                        resolve(false);
                    } else {
                        toast.error(this.$t("explorer.saveFailed", {
                            name: current.relPath,
                            reason: this.errorText(res?.code ?? "error"),
                        }));
                        resolve(false);
                    }
                });
            });
        },
        /** Tabs whose buffer differs from the on-disk baseline. */
        dirtyTabs() {
            return this.tabs.filter((tab) => this.isDirty(tab));
        },
        /** Persist every dirty tab in order; stops at the first failure. */
        async saveAll() {
            for (const tab of this.dirtyTabs()) {
                if (!await this.save(tab.relPath)) {
                    return false;
                }
            }
            return true;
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
