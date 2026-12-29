<template>
    <div class="ce" :class="{ 'is-drawer-open': filesOpen }">
        <div class="ce-shell">
            <aside class="ce-side" :class="{ 'is-open': filesOpen }" :aria-label="t('editor.explorer')">
                <div class="ce-side-head">
                    <span class="label">{{ t("editor.explorer") }}</span>
                    <span class="spacer" />
                    <BaseIconButton icon="plus" :label="t('explorer.newFile')" :size="16" @click="treeRef?.openCreate('')" />
                    <BaseIconButton icon="rotate" :label="t('explorer.refreshHint')" :size="16" @click="treeRef?.refresh()" />
                    <BaseIconButton class="ce-drawer-close" icon="x" :label="t('close')" :size="16" @click="filesOpen = false" />
                </div>
                <EditorFileTree
                    ref="treeRef"
                    :stack-name="stackName"
                    :endpoint="endpoint"
                    :active-path="activeRelPath"
                    @open="onTreeOpen"
                    @renamed="onFileRenamed"
                    @deleted="onFileDeleted"
                    @root-loaded="onRootLoaded"
                />
                <template v-if="activeIsYaml">
                    <div class="ce-side-head ce-outline-head">
                        <span class="label">{{ t("editor.outline.title") }}</span>
                        <span class="spacer" />
                        <span class="ce-count mono">{{ outline.length }}</span>
                    </div>
                    <div class="ce-outline">
                        <EditorOutline
                            v-if="outline.length > 0"
                            :entries="outline"
                            :active-id="outlineActiveId"
                            @select="onOutlineSelect"
                        />
                        <p v-else class="ce-outline-empty">{{ t("editor.outline.empty") }}</p>
                    </div>
                </template>
                <div class="ce-side-foot mono" :title="stackName">
                    <span class="ce-foot-dot" aria-hidden="true" />
                    <span class="ce-foot-text">{{ localLabel }} · {{ stackName }}</span>
                </div>
            </aside>
            <button v-if="filesOpen" type="button" class="ce-scrim" :aria-label="t('close')" tabindex="-1" @click="filesOpen = false" />
            <section class="ce-main">
                <div class="ce-tabsbar">
                    <button
                        type="button"
                        class="icon-btn ce-files-toggle"
                        :aria-label="t('explorer.files')"
                        :title="t('explorer.files')"
                        @click="filesOpen = !filesOpen"
                    >
                        <Icon name="folder" :size="16" />
                        <span class="ce-files-label">{{ t("explorer.files") }}</span>
                    </button>
                    <div class="ce-tablist" role="tablist" :aria-label="t('editor.tabs')">
                        <div
                            v-for="tab in tabs"
                            :key="tab.relPath"
                            class="ce-tab"
                            :class="{ 'is-active': tab.relPath === activeRelPath }"
                            role="presentation"
                        >
                            <button
                                type="button"
                                class="ce-tab-main"
                                role="tab"
                                :aria-selected="tab.relPath === activeRelPath ? 'true' : 'false'"
                                :title="tab.relPath"
                                @click="activate(tab.relPath)"
                            >
                                <Icon :name="isYamlFile(tab.relPath) ? 'code' : 'file'" :size="14" />
                                <span class="ce-tab-name">{{ baseName(tab.relPath) }}</span>
                                <span v-if="isDirty(tab)" class="ce-dirty" :title="t('explorer.unsaved')" aria-hidden="true" />
                                <span v-else-if="tab.loading" class="ce-tab-loading" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                class="ce-tab-close"
                                :aria-label="t('explorer.closeTab', { name: baseName(tab.relPath) })"
                                :title="t('close')"
                                @click.stop="closeFile(tab.relPath)"
                            >
                                <Icon name="x" :size="12" />
                            </button>
                        </div>
                    </div>
                    <div class="ce-actions">
                        <span v-if="activeStatus !== 'none'" class="ce-save-state" :class="'is-' + activeStatus">
                            <span class="ce-dot" aria-hidden="true" />
                            {{ saveStateLabel }}
                        </span>
                        <BaseButton
                            size="sm"
                            icon="save"
                            :disabled="readOnly || !canSave"
                            :loading="activeStatus === 'saving'"
                            :title="t('explorer.saveHint')"
                            @click="saveActive()"
                        >
                            {{ t("explorer.save") }}
                        </BaseButton>
                        <BaseButton
                            size="sm"
                            variant="ghost"
                            icon="code"
                            :disabled="readOnly || !activeIsYaml || formatBusy"
                            :title="t('composeDiff.format')"
                            @click="formatActive()"
                        >
                            {{ t("composeDiff.format") }}
                        </BaseButton>
                    </div>
                </div>
                <nav v-if="activeTab" class="ce-crumbs mono" :aria-label="t('editor.breadcrumb')">
                    <template v-for="(part, index) in fileCrumbs" :key="'f' + index">
                        <Icon v-if="index > 0" name="chevron-right" :size="11" class="ce-crumb-sep" />
                        <span class="ce-crumb" :class="{ cur: yamlCrumbs.length === 0 && index === fileCrumbs.length - 1 }">{{
                            part
                        }}</span>
                    </template>
                    <template v-for="(part, index) in yamlCrumbs" :key="'y' + index">
                        <Icon name="chevron-right" :size="11" class="ce-crumb-sep" />
                        <span class="ce-crumb" :class="{ cur: index === yamlCrumbs.length - 1 }">{{ part }}</span>
                    </template>
                </nav>
                <div v-if="problems.length > 0" class="ce-problems" role="region" :aria-label="t('editor.problems')">
                    <button
                        v-for="problem in problems"
                        :key="problem.key"
                        type="button"
                        class="ce-problem"
                        :class="'is-' + problem.severity"
                        :title="problem.message"
                        :aria-label="t('editor.problemJump', { line: problem.line }) + ': ' + problem.message"
                        @click="revealOffset(problem.from)"
                    >
                        <Icon :name="problem.severity === 'error' ? 'alert' : 'info'" :size="13" />
                        <span class="ce-problem-text">{{ problem.message }}</span>
                        <span class="ce-problem-line mono">{{ t("editor.problemLine", { line: problem.line }) }}</span>
                    </button>
                </div>
                <div class="ce-body">
                    <div v-show="activeTab" ref="editorHost" class="ce-editor" />
                    <div v-if="!activeTab" class="ce-empty">
                        <BaseEmptyState icon="code" :title="t('explorer.noFile')" :description="t('editor.emptyHint')">
                            <template #action>
                                <BaseButton class="ce-empty-files" icon="folder" @click="filesOpen = true">
                                    {{ t("explorer.files") }}
                                </BaseButton>
                            </template>
                        </BaseEmptyState>
                    </div>
                    <div v-if="activeTab && activeTab.loading" class="ce-loading">
                        <BaseSpinner size="md" :label="t('explorer.loading')" />
                    </div>
                </div>
            </section>
        </div>
        <footer class="ce-status">
            <span v-if="activeIsYaml" class="ce-si" :class="'is-' + diagTone">
                <span class="ce-dot" aria-hidden="true" />
                {{ diagLabel }}
            </span>
            <span v-if="activeStatus !== 'none'" class="ce-si ce-hide-sm" :class="'is-' + activeStatus">
                {{ saveStateLabel }}
            </span>
            <span class="spacer" />
            <template v-if="activeTab">
                <span v-if="activeIsYaml" class="ce-si ce-hide-sm">{{ t("editor.spaces", { count: 2 }) }}</span>
                <span class="ce-si ce-hide-sm">{{ t("editor.encoding") }}</span>
                <span class="ce-si ce-hide-sm">{{ t("editor.eol") }}</span>
                <span class="ce-si ce-lang">{{ activeLangLabel }}</span>
                <span class="ce-si">{{ lineColumnLabel }}</span>
            </template>
        </footer>
        <BaseModal :open="conflict !== null" :title="t('editor.conflict.title')" size="sm" :closable="!conflictBusy" @close="closeConflict">
            <p class="ce-conflict-text">{{ conflict ? t("editor.conflict.body", { name: conflict.relPath }) : "" }}</p>
            <template #footer>
                <BaseButton variant="secondary" :disabled="conflictBusy" @click="closeConflict">
                    {{ t("editor.conflict.keepEditing") }}
                </BaseButton>
                <BaseButton
                    variant="secondary"
                    icon="rotate"
                    :disabled="conflictBusy"
                    :loading="conflictBusy && conflictAction === 'reload'"
                    @click="reloadConflict()"
                >
                    {{ t("editor.conflict.reload") }}
                </BaseButton>
                <BaseButton
                    variant="danger"
                    icon="save"
                    :disabled="conflictBusy"
                    :loading="conflictBusy && conflictAction === 'overwrite'"
                    @click="overwriteConflict()"
                >
                    {{ t("editor.conflict.overwrite") }}
                </BaseButton>
            </template>
        </BaseModal>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate } from "vue-router";
import BaseButton from "../ui/BaseButton.vue";
import BaseEmptyState from "../ui/BaseEmptyState.vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";
import EditorFileTree from "./EditorFileTree.vue";
import EditorOutline from "./EditorOutline.vue";
import { readStackFile, writeStackFile } from "./editor-api";
import { baseName, fileErrorKey, isYamlFile, languageFor, languageLabel, pickComposeEntry } from "./editor-files";
import {
    analyzeCompose,
    applyComposeEditorTheme,
    applyComposeMarkers,
    formatComposeEditor,
    makeComposeModelUri,
    monaco,
} from "./editor-monaco";
import { buildComposeOutline, yamlPathAtLine } from "./editor-outline";
import type { OutlineEntry } from "./editor-outline";
import type { EditorSeed, EditorTab, StackDirEntry } from "./editor-types";
import type { ComposeDiagnostic } from "../../../compose/diagnostics";
import type { StackInfo } from "../../lib/types";
import { useI18n } from "../../lib/i18n";
import { confirm } from "../../stores/confirm";
import { nodeLabel } from "../../stores/nodes";
import { toastError, toastInfo, toastSuccess } from "../../stores/toasts";
import { theme } from "../../stores/theme";

interface TreeHandle {
    refresh: () => void;
    openCreate: (parentRel?: string) => void;
}

interface ConflictState {
    relPath: string;
}

interface ProblemItem {
    key: number;
    severity: "error" | "warning";
    message: string;
    line: number;
    from: number;
}

interface RenamedPayload {
    from: string;
    to: string;
}

type SaveOutcome = "saved" | "conflict" | "failed" | "skipped";
type StatusKind = "none" | "saved" | "unsaved" | "saving";

const props = withDefaults(defineProps<{ stack: StackInfo; readOnly?: boolean }>(), {
    readOnly: false,
});
const { t } = useI18n();

const tabs = reactive<EditorTab[]>([]);
const activeRelPath = ref("");
const revision = ref(0);
const cursorLine = ref(1);
const cursorColumn = ref(1);
const cursorOffset = ref(0);
const diagnostics = ref<ComposeDiagnostic[]>([]);
const outline = ref<OutlineEntry[]>([]);
const outlineActiveId = ref("");
const breadcrumbKeys = ref<string[]>([]);
const conflict = ref<ConflictState | null>(null);
const conflictBusy = ref(false);
const conflictAction = ref<"" | "reload" | "overwrite">("");
const formatBusy = ref(false);
const filesOpen = ref(false);
const editorHost = ref<HTMLElement | null>(null);
const treeRef = ref<TreeHandle | null>(null);

let editor: monaco.editor.IStandaloneCodeEditor | null = null;
let blankModel: monaco.editor.ITextModel | null = null;
let modelListener: monaco.IDisposable | null = null;
let contentListener: monaco.IDisposable | null = null;
let cursorListener: monaco.IDisposable | null = null;
let analysisTimer: ReturnType<typeof setTimeout> | null = null;
let alive = true;
let autoOpened = false;

const stackName = computed(() => props.stack.name);
const endpoint = computed(() => props.stack.endpoint ?? "");
const activeTab = computed<EditorTab | null>(() => tabs.find((tab) => tab.relPath === activeRelPath.value) ?? null);
const activeIsYaml = computed(() => {
    const tab = activeTab.value;
    return tab !== null && isYamlFile(tab.relPath);
});
const dirtyTabs = computed(() => tabs.filter((tab) => isDirty(tab)));
const canSave = computed(() => {
    const tab = activeTab.value;
    return tab !== null && !tab.loading && !tab.saving && isDirty(tab);
});
const activeStatus = computed<StatusKind>(() => {
    const tab = activeTab.value;
    if (!tab || tab.loading) {
        return "none";
    }
    if (tab.saving) {
        return "saving";
    }
    return isDirty(tab) ? "unsaved" : "saved";
});
const saveStateLabel = computed(() => {
    switch (activeStatus.value) {
        case "saved":
            return t("editor.status.saved");
        case "unsaved":
            return t("editor.status.unsaved");
        case "saving":
            return t("editor.status.saving");
        default:
            return "";
    }
});
const errorCount = computed(() => diagnostics.value.filter((d) => d.severity === "error").length);
const warningCount = computed(() => diagnostics.value.filter((d) => d.severity === "warning").length);
const diagTone = computed(() => {
    if (errorCount.value > 0) {
        return "err";
    }
    return warningCount.value > 0 ? "warn" : "ok";
});
const diagLabel = computed(() => {
    if (errorCount.value > 0) {
        return t(errorCount.value === 1 ? "editor.diagnostics.errorOne" : "editor.diagnostics.errorMany", {
            count: errorCount.value,
        });
    }
    if (warningCount.value > 0) {
        return t(warningCount.value === 1 ? "editor.diagnostics.warningOne" : "editor.diagnostics.warningMany", {
            count: warningCount.value,
        });
    }
    return t("editor.status.valid");
});
const problems = computed<ProblemItem[]>(() => {
    // Read diagnostics before the guard so the computed stays subscribed to it
    // even while no model is loaded yet (early return would skip the dependency).
    const found = diagnostics.value;
    const model = activeModel();
    if (!model || !activeIsYaml.value || found.length === 0) {
        return [];
    }
    const length = model.getValueLength();
    return found.map((diagnostic, index) => {
        const position = model.getPositionAt(Math.min(diagnostic.from, length));
        return {
            key: index,
            severity: diagnostic.severity,
            message: t(diagnostic.messageKey, diagnostic.params),
            line: position.lineNumber,
            from: diagnostic.from,
        };
    });
});
const fileCrumbs = computed<string[]>(() => {
    const rel = activeRelPath.value;
    if (!rel) {
        return [];
    }
    return [stackName.value, ...rel.split("/")];
});
const yamlCrumbs = computed<string[]>(() => (activeIsYaml.value ? breadcrumbKeys.value : []));
const activeLangLabel = computed(() => {
    const tab = activeTab.value;
    return tab ? languageLabel(tab.relPath) : "";
});
const lineColumnLabel = computed(() =>
    t("editor.lineColumn", {
        line: cursorLine.value,
        column: cursorColumn.value,
    }),
);
const localLabel = computed(() => (endpoint.value ? nodeLabel(endpoint.value) : t("appShell.nodes.local")));

function modelFor(relPath: string): monaco.editor.ITextModel | null {
    if (!relPath) {
        return null;
    }
    return monaco.editor.getModel(makeComposeModelUri(stackName.value, relPath));
}

function activeModel(): monaco.editor.ITextModel | null {
    const tab = activeTab.value;
    return tab ? modelFor(tab.relPath) : null;
}

/** Dirty is derived from the model text against the on-disk baseline. */
function isDirty(tab: EditorTab | null): boolean {
    if (!tab) {
        return false;
    }
    const model = modelFor(tab.relPath);
    return model !== null && revision.value >= 0 && model.getValue() !== tab.baseline;
}

function errorMessage(res: { code?: string; message?: string } | null | undefined): string {
    const code = res?.code ?? "error";
    const message = typeof res?.message === "string" ? res.message.trim() : "";
    if (code === "validation" && message) {
        const detail = message.split("\n")[0].trim();
        if (detail) {
            return t("editor.errors.validationDetail", { message: detail });
        }
    }
    if (message && (code === "error" || code === "forbidden" || code === "unavailable")) {
        return message;
    }
    return t(fileErrorKey(code));
}

function updateOutlineActive(): void {
    let active = "";
    for (const entry of outline.value) {
        if (entry.offset <= cursorOffset.value) {
            active = entry.id;
        }
    }
    outlineActiveId.value = active;
}

function updateBreadcrumb(): void {
    const tab = activeTab.value;
    if (!tab || !isYamlFile(tab.relPath)) {
        breadcrumbKeys.value = [];
        return;
    }
    const model = modelFor(tab.relPath);
    if (!model) {
        breadcrumbKeys.value = [];
        return;
    }
    breadcrumbKeys.value = yamlPathAtLine(model.getValue(), cursorLine.value);
}

function updateCursor(force = false): void {
    if (!editor) {
        return;
    }
    const position = editor.getPosition();
    const model = editor.getModel();
    const line = position?.lineNumber ?? 1;
    const column = position?.column ?? 1;
    const offset = position && model ? model.getOffsetAt(position) : 0;
    const lineChanged = force || line !== cursorLine.value;
    cursorLine.value = line;
    cursorColumn.value = column;
    cursorOffset.value = offset;
    if (lineChanged) {
        updateOutlineActive();
        updateBreadcrumb();
    }
}

function refreshAnalysis(): void {
    if (!alive) {
        return;
    }
    const tab = activeTab.value;
    const model = tab ? modelFor(tab.relPath) : null;
    if (!model || model.getLanguageId() !== "yaml") {
        diagnostics.value = [];
        outline.value = [];
        outlineActiveId.value = "";
        breadcrumbKeys.value = [];
        return;
    }
    const text = model.getValue();
    const found = analyzeCompose(text);
    diagnostics.value = found;
    applyComposeMarkers(model, found);
    outline.value = buildComposeOutline(text);
    updateOutlineActive();
    updateBreadcrumb();
}

function scheduleAnalysis(): void {
    if (analysisTimer) {
        clearTimeout(analysisTimer);
    }
    analysisTimer = setTimeout(() => {
        analysisTimer = null;
        refreshAnalysis();
    }, 250);
}

function attachContentListener(): void {
    contentListener?.dispose();
    contentListener = null;
    const model = editor?.getModel();
    if (!model) {
        return;
    }
    contentListener = model.onDidChangeContent(() => {
        revision.value += 1;
        scheduleAnalysis();
    });
}

function handleModelChange(): void {
    attachContentListener();
    updateCursor(true);
    if (analysisTimer) {
        clearTimeout(analysisTimer);
        analysisTimer = null;
    }
    refreshAnalysis();
}

/** Point the single editor surface at relPath's model (blank when none). */
function showModel(relPath: string): void {
    if (!editor) {
        return;
    }
    const model = (relPath ? modelFor(relPath) : null) ?? blankModel;
    if (!model) {
        return;
    }
    if (editor.getModel() !== model) {
        editor.setModel(model);
    } else {
        handleModelChange();
    }
    editor.updateOptions({ ariaLabel: t("editor.editorAria", { name: relPath || stackName.value }) });
}

function activate(relPath: string): void {
    if (!relPath || activeRelPath.value === relPath) {
        return;
    }
    activeRelPath.value = relPath;
    showModel(relPath);
}

function dropTab(relPath: string): void {
    const index = tabs.findIndex((tab) => tab.relPath === relPath);
    if (index === -1) {
        return;
    }
    const wasActive = activeRelPath.value === relPath;
    tabs.splice(index, 1);
    if (wasActive) {
        const next = tabs[index] ?? tabs[index - 1] ?? null;
        activeRelPath.value = next ? next.relPath : "";
        showModel(activeRelPath.value);
    }
    modelFor(relPath)?.dispose();
}

async function openFile(relPath: string, options: { activate?: boolean; silent?: boolean; seed?: EditorSeed } = {}): Promise<void> {
    const activateTab = options.activate !== false;
    const existing = tabs.find((tab) => tab.relPath === relPath);
    if (existing) {
        if (activateTab) {
            activate(relPath);
        }
        return;
    }
    tabs.push({
        relPath,
        baseline: options.seed?.baseline ?? "",
        mtimeMs: options.seed?.mtimeMs ?? null,
        loading: true,
        saving: false,
    });
    if (options.seed) {
        monaco.editor.createModel(options.seed.text, languageFor(relPath), makeComposeModelUri(stackName.value, relPath));
    }
    if (activateTab) {
        activate(relPath);
    }
    const requestStack = stackName.value;
    const requestEndpoint = endpoint.value;
    const res = await readStackFile(requestStack, relPath, requestEndpoint);
    if (!alive || requestStack !== stackName.value || requestEndpoint !== endpoint.value) {
        return;
    }
    const tab = tabs.find((open) => open.relPath === relPath);
    if (!tab) {
        return;
    }
    if (!res || res.ok !== true || typeof res.content !== "string") {
        if (options.seed && modelFor(relPath)) {
            tab.loading = false;
            tab.baseline = options.seed.baseline;
            tab.mtimeMs = options.seed.mtimeMs;
            if (activeRelPath.value === relPath) {
                handleModelChange();
            }
            return;
        }
        dropTab(relPath);
        if (!options.silent) {
            toastError(t("explorer.openFailed", { name: baseName(relPath), reason: errorMessage(res) }));
        }
        return;
    }
    let model = modelFor(relPath);
    if (!model) {
        model = monaco.editor.createModel(res.content, languageFor(relPath), makeComposeModelUri(requestStack, relPath));
    }
    tab.baseline = res.content;
    tab.mtimeMs = typeof res.mtimeMs === "number" ? res.mtimeMs : null;
    tab.loading = false;
    if (activeRelPath.value === relPath) {
        showModel(relPath);
    }
}

function onTreeOpen(relPath: string): void {
    filesOpen.value = false;
    void openFile(relPath);
}

function onRootLoaded(entries: StackDirEntry[]): void {
    if (autoOpened) {
        return;
    }
    autoOpened = true;
    const compose = pickComposeEntry(entries, props.stack.composeFileName || "");
    if (!compose) {
        return;
    }
    void openFile(compose.name);
    const env = entries.find((entry) => !entry.isDirectory && entry.name === ".env");
    if (env) {
        void openFile(env.name, {
            activate: false,
            silent: true,
        });
    }
}

function onFileRenamed(payload: RenamedPayload): void {
    const { from, to } = payload;
    const affected = tabs.filter((tab) => tab.relPath === from || tab.relPath.startsWith(from + "/"));
    if (affected.length === 0) {
        return;
    }
    const plans = affected.map((tab) => {
        const model = modelFor(tab.relPath);
        const dirty = isDirty(tab);
        return {
            oldPath: tab.relPath,
            newPath: to + tab.relPath.slice(from.length),
            wasActive: activeRelPath.value === tab.relPath,
            seed:
                dirty && model
                    ? {
                          text: model.getValue(),
                          baseline: tab.baseline,
                          mtimeMs: tab.mtimeMs,
                      }
                    : undefined,
        };
    });
    for (const plan of plans) {
        dropTab(plan.oldPath);
    }
    for (const plan of plans) {
        void openFile(plan.newPath, {
            activate: plan.wasActive,
            silent: true,
            seed: plan.seed,
        });
    }
}

async function onFileDeleted(relPath: string): Promise<void> {
    const affected = tabs.filter((tab) => tab.relPath === relPath || tab.relPath.startsWith(relPath + "/"));
    for (const planned of affected) {
        const tab = tabs.find((open) => open.relPath === planned.relPath);
        if (!tab) {
            continue;
        }
        if (isDirty(tab)) {
            const discard = await confirm({
                title: t("explorer.unsavedTitle"),
                message: t("explorer.closeDirtyConfirm", { name: tab.relPath }),
                confirmLabel: t("editor.discardClose"),
                cancelLabel: t("explorer.cancel"),
                danger: true,
            });
            if (!discard || !alive) {
                continue;
            }
        }
        if (tabs.some((open) => open.relPath === planned.relPath)) {
            dropTab(planned.relPath);
        }
    }
}

async function closeFile(relPath: string): Promise<void> {
    const tab = tabs.find((open) => open.relPath === relPath);
    if (!tab) {
        return;
    }
    if (isDirty(tab)) {
        const discard = await confirm({
            title: t("explorer.unsavedTitle"),
            message: t("explorer.closeDirtyConfirm", { name: relPath }),
            confirmLabel: t("editor.discardClose"),
            cancelLabel: t("explorer.cancel"),
            danger: true,
        });
        if (!discard || !alive) {
            return;
        }
    }
    if (tabs.some((open) => open.relPath === relPath)) {
        dropTab(relPath);
    }
}

async function saveTab(relPath: string, overwrite = false): Promise<SaveOutcome> {
    if (props.readOnly) {
        return "skipped";
    }
    const tab = tabs.find((open) => open.relPath === relPath);
    if (!tab || tab.loading || tab.saving) {
        return "skipped";
    }
    const model = modelFor(relPath);
    if (!model) {
        return "skipped";
    }
    const text = model.getValue();
    if (!overwrite && text === tab.baseline) {
        return "skipped";
    }
    tab.saving = true;
    const requestStack = stackName.value;
    const requestEndpoint = endpoint.value;
    const res = await writeStackFile(requestStack, relPath, text, overwrite ? null : tab.mtimeMs, requestEndpoint);
    if (!alive || requestStack !== stackName.value || requestEndpoint !== endpoint.value) {
        return "failed";
    }
    const current = tabs.find((open) => open.relPath === relPath);
    if (!current) {
        return "failed";
    }
    current.saving = false;
    if (res && res.ok === true) {
        current.mtimeMs = typeof res.mtimeMs === "number" ? res.mtimeMs : current.mtimeMs;
        current.baseline = text;
        toastInfo(t("explorer.saved", { name: relPath }));
        treeRef.value?.refresh();
        return "saved";
    }
    if (res?.code === "conflict") {
        conflict.value = { relPath };
        return "conflict";
    }
    toastError(t("explorer.saveFailed", { name: relPath, reason: errorMessage(res) }));
    return "failed";
}

function saveActive(): void {
    if (props.readOnly) {
        return;
    }
    const tab = activeTab.value;
    if (tab) {
        void saveTab(tab.relPath);
    }
}

function closeConflict(): void {
    if (conflictBusy.value) {
        return;
    }
    conflict.value = null;
}

async function reloadConflict(): Promise<void> {
    const pending = conflict.value;
    if (!pending || conflictBusy.value) {
        return;
    }
    conflictBusy.value = true;
    conflictAction.value = "reload";
    const requestStack = stackName.value;
    const requestEndpoint = endpoint.value;
    const res = await readStackFile(requestStack, pending.relPath, requestEndpoint);
    conflictBusy.value = false;
    conflictAction.value = "";
    if (!alive || requestStack !== stackName.value || requestEndpoint !== endpoint.value) {
        return;
    }
    const tab = tabs.find((open) => open.relPath === pending.relPath);
    if (!tab) {
        conflict.value = null;
        return;
    }
    if (!res || res.ok !== true || typeof res.content !== "string") {
        toastError(t("explorer.openFailed", { name: baseName(pending.relPath), reason: errorMessage(res) }));
        return;
    }
    let model = modelFor(pending.relPath);
    if (!model) {
        model = monaco.editor.createModel(res.content, languageFor(pending.relPath), makeComposeModelUri(requestStack, pending.relPath));
    } else {
        model.setValue(res.content);
    }
    tab.baseline = res.content;
    tab.mtimeMs = typeof res.mtimeMs === "number" ? res.mtimeMs : null;
    tab.loading = false;
    conflict.value = null;
    if (activeRelPath.value === pending.relPath) {
        showModel(pending.relPath);
        if (analysisTimer) {
            clearTimeout(analysisTimer);
            analysisTimer = null;
        }
        updateCursor(true);
        refreshAnalysis();
    }
    toastInfo(t("editor.reloaded", { name: pending.relPath }));
}

async function overwriteConflict(): Promise<void> {
    const pending = conflict.value;
    if (!pending || conflictBusy.value) {
        return;
    }
    conflictBusy.value = true;
    conflictAction.value = "overwrite";
    const outcome = await saveTab(pending.relPath, true);
    conflictBusy.value = false;
    conflictAction.value = "";
    if (outcome !== "conflict") {
        conflict.value = null;
    }
}

async function formatActive(): Promise<void> {
    if (props.readOnly) {
        return;
    }
    const tab = activeTab.value;
    if (!tab || formatBusy.value || !isYamlFile(tab.relPath) || !editor) {
        return;
    }
    formatBusy.value = true;
    const outcome = await formatComposeEditor(editor);
    formatBusy.value = false;
    if (!alive) {
        return;
    }
    if (!outcome.ok) {
        toastError(t("editor.formatFailed"));
        return;
    }
    if (outcome.changed) {
        toastSuccess(t("composeDiff.formatted"));
        return;
    }
    toastInfo(t("editor.formatUnchanged"));
}

function revealOffset(offset: number): void {
    const model = editor?.getModel();
    if (!editor || !model || !activeTab.value || activeTab.value.loading) {
        return;
    }
    const position = model.getPositionAt(Math.min(offset, model.getValueLength()));
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
}

function onOutlineSelect(entry: OutlineEntry): void {
    revealOffset(entry.offset);
    filesOpen.value = false;
}

function onWindowKeydown(event: KeyboardEvent): void {
    if (props.readOnly) {
        return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
    }
    if (String(event.key).toLowerCase() !== "s") {
        return;
    }
    if (!activeTab.value || conflict.value) {
        return;
    }
    event.preventDefault();
    saveActive();
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
    if (dirtyTabs.value.length > 0) {
        event.preventDefault();
        event.returnValue = "";
    }
}

function confirmLeave(): Promise<boolean> | boolean {
    const count = dirtyTabs.value.length;
    if (count === 0) {
        return true;
    }
    return confirm({
        title: t("explorer.unsavedTitle"),
        message: t(count === 1 ? "editor.leaveUnsavedOne" : "editor.leaveUnsavedMany", { count }),
        confirmLabel: t("editor.leaveAnyway"),
        cancelLabel: t("editor.stay"),
        danger: true,
    });
}

onBeforeRouteLeave(() => confirmLeave());
onBeforeRouteUpdate((to, from) => {
    // Switching tabs of the same stack keeps this component mounted (v-show),
    // so buffers survive; only a different stack or another route loses them.
    if (to.params.name === from.params.name) {
        return true;
    }
    return confirmLeave();
});

function resetForStack(previousStack: string): void {
    if (analysisTimer) {
        clearTimeout(analysisTimer);
        analysisTimer = null;
    }
    if (editor) {
        editor.setModel(blankModel);
    }
    for (const tab of tabs) {
        modelFor(tab.relPath)?.dispose();
    }
    tabs.splice(0, tabs.length);
    if (previousStack && previousStack !== stackName.value) {
        const prefix = "inmemory://dockge/" + encodeURIComponent(previousStack) + "/";
        for (const model of monaco.editor.getModels()) {
            if (model.uri.toString().startsWith(prefix)) {
                model.dispose();
            }
        }
    }
    activeRelPath.value = "";
    revision.value += 1;
    diagnostics.value = [];
    outline.value = [];
    outlineActiveId.value = "";
    breadcrumbKeys.value = [];
    conflict.value = null;
    conflictBusy.value = false;
    conflictAction.value = "";
    formatBusy.value = false;
    filesOpen.value = false;
    autoOpened = false;
    cursorLine.value = 1;
    cursorColumn.value = 1;
    cursorOffset.value = 0;
    if (editor) {
        attachContentListener();
        refreshAnalysis();
    }
}

watch(
    () => [props.stack.name, endpoint.value] as const,
    (current, previous) => {
        if (!alive || (current[0] === previous?.[0] && current[1] === previous?.[1])) {
            return;
        }
        resetForStack(previous?.[0] ?? "");
    },
);

watch(
    () => theme.resolvedMode,
    (mode) => {
        applyComposeEditorTheme(mode);
    },
);

watch(
    () => props.readOnly,
    (readOnly) => {
        editor?.updateOptions({ readOnly, domReadOnly: readOnly });
    },
);

onMounted(() => {
    applyComposeEditorTheme(theme.resolvedMode);
    const host = editorHost.value;
    if (!host) {
        return;
    }
    blankModel = monaco.editor.createModel("", "plaintext");
    editor = monaco.editor.create(host, {
        model: blankModel,
        ariaLabel: t("editor.editorAria", { name: stackName.value }),
        readOnly: props.readOnly,
        domReadOnly: props.readOnly,
        automaticLayout: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        wordWrap: "on",
        wrappingIndent: "indent",
        fontSize: 13,
        lineHeight: 20,
        fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
        fontLigatures: false,
        lineNumbersMinChars: 3,
        lineDecorationsWidth: 8,
        glyphMargin: false,
        folding: true,
        showFoldingControls: "mouseover",
        renderLineHighlight: "line",
        renderLineHighlightOnlyWhenFocus: false,
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        hideCursorInOverviewRuler: true,
        scrollbar: {
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
            useShadows: false,
        },
        padding: {
            top: 8,
            bottom: 8,
        },
        tabSize: 2,
        insertSpaces: true,
        detectIndentation: false,
        roundedSelection: false,
        contextmenu: true,
        fixedOverflowWidgets: true,
        stickyScroll: { enabled: false },
        smoothScrolling: false,
    });
    modelListener = editor.onDidChangeModel(handleModelChange);
    cursorListener = editor.onDidChangeCursorPosition(() => updateCursor());
    editor.addAction({
        id: "dockge.explorerFormat",
        label: t("composeDiff.format"),
        keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
        contextMenuGroupId: "1_modification",
        contextMenuOrder: 1.2,
        run: (instance) => {
            if (!props.readOnly && instance.getModel()?.getLanguageId() === "yaml") {
                void formatActive();
            }
        },
    });
    window.addEventListener("keydown", onWindowKeydown);
    window.addEventListener("beforeunload", onBeforeUnload);
    handleModelChange();
});

onBeforeUnmount(() => {
    alive = false;
    window.removeEventListener("keydown", onWindowKeydown);
    window.removeEventListener("beforeunload", onBeforeUnload);
    if (analysisTimer) {
        clearTimeout(analysisTimer);
        analysisTimer = null;
    }
    modelListener?.dispose();
    contentListener?.dispose();
    cursorListener?.dispose();
    modelListener = null;
    contentListener = null;
    cursorListener = null;
    if (editor) {
        editor.dispose();
        editor = null;
    }
    for (const tab of tabs) {
        modelFor(tab.relPath)?.dispose();
    }
    tabs.splice(0, tabs.length);
    if (blankModel) {
        blankModel.dispose();
        blankModel = null;
    }
    const prefix = "inmemory://dockge/" + encodeURIComponent(stackName.value) + "/";
    for (const model of monaco.editor.getModels()) {
        if (model.uri.toString().startsWith(prefix)) {
            model.dispose();
        }
    }
});
</script>

<style scoped>
.spacer {
    flex: 1 1 auto;
    min-width: 0;
}

.ce {
    --ce-side: var(--surface);
    --ce-code: var(--canvas);
    display: flex;
    flex-direction: column;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    height: var(--compose-editor-height, clamp(480px, calc(100dvh - 200px), 900px));
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    overflow: hidden;
    background: var(--ce-code);
    color: var(--ink);
    font-size: 12.5px;
    line-height: 1.45;
}

html[data-theme="light"] .ce {
    --ce-side: var(--canvas);
    --ce-code: var(--surface);
}

.ce-shell {
    position: relative;
    display: grid;
    flex: 1 1 auto;
    grid-template-columns: 236px minmax(0, 1fr);
    min-height: 0;
    overflow: hidden;
}

.ce-side {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--ce-side);
    border-right: 1px solid var(--line);
    overflow: hidden;
}

.ce-side-head {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
    min-height: 34px;
    padding: 4px 6px 2px 14px;
}

.ce-count {
    color: var(--subtle);
    font-size: 11px;
}

.ce-outline-head {
    margin-top: 2px;
    padding-top: 8px;
    border-top: 1px solid var(--line-soft);
}

.ce-outline {
    flex: 0 1 auto;
    min-height: 0;
    max-height: 42%;
    overflow-x: hidden;
    overflow-y: auto;
}

.ce-outline-empty {
    margin: 0;
    padding: 2px 14px 10px;
    color: var(--subtle);
    font-size: 11.5px;
    line-height: 1.45;
}

.ce-side-foot {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-top: auto;
    padding: 9px 14px;
    border-top: 1px solid var(--line);
    color: var(--subtle);
    font-size: 10px;
    white-space: nowrap;
    overflow: hidden;
}

.ce-foot-text {
    overflow: hidden;
    text-overflow: ellipsis;
}

.ce-foot-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ok);
}

.ce-drawer-close {
    display: none;
}

.ce-scrim {
    display: none;
}

.ce-main {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--ce-code);
}

.ce-tabsbar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: stretch;
    min-height: 40px;
    background: var(--ce-side);
    border-bottom: 1px solid var(--line);
}

.ce-files-toggle {
    display: none;
}

.ce-tablist {
    display: flex;
    flex: 1 1 0;
    align-items: stretch;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: thin;
}

.ce-tab {
    display: flex;
    flex: none;
    align-items: stretch;
    min-width: 0;
    border-right: 1px solid var(--line);
    color: var(--muted);
}

.ce-tab:hover {
    background: var(--raised);
}

.ce-tab.is-active {
    background: var(--ce-code);
    color: var(--ink);
    box-shadow: inset 0 2px 0 var(--accent);
}

.ce-tab.is-active:hover {
    background: var(--ce-code);
}

.ce-tab-main {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 40px;
    min-width: 0;
    padding: 0 2px 0 12px;
    border: 0;
    background: transparent;
    color: inherit;
    font-size: 12.5px;
    white-space: nowrap;
    cursor: pointer;
}

.ce-tab-main .icon {
    flex: none;
    color: var(--subtle);
}

.ce-tab.is-active .ce-tab-main .icon {
    color: var(--accent);
}

.ce-tab.is-active .ce-tab-main {
    font-weight: 550;
}

.ce-tab-name {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ce-dirty {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--warn);
}

.ce-tab-loading {
    flex: none;
    width: 7px;
    height: 7px;
    border: 1.5px solid var(--line);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: ce-spin 0.8s linear infinite;
}

@keyframes ce-spin {
    to {
        transform: rotate(360deg);
    }
}

.ce-tab-close {
    display: grid;
    flex: none;
    place-items: center;
    align-self: center;
    width: 28px;
    height: 28px;
    margin-right: 4px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--subtle);
    cursor: pointer;
}

.ce-tab-close:hover {
    background: var(--raised);
    color: var(--ink);
}

.ce-actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
}

.ce-save-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.ce-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--muted);
}

.ce-save-state.is-saved .ce-dot {
    background: var(--ok);
}

.ce-save-state.is-unsaved .ce-dot {
    background: var(--warn);
}

.ce-save-state.is-saving .ce-dot {
    background: var(--accent);
}

.ce-crumbs {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 14px;
    border-bottom: 1px solid var(--line-soft);
    background: var(--ce-code);
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
}

.ce-crumbs::-webkit-scrollbar {
    display: none;
}

.ce-crumb {
    flex: none;
}

.ce-crumb.cur {
    color: var(--ink);
}

.ce-crumb-sep {
    flex: none;
    color: var(--subtle);
}

.ce-problems {
    display: flex;
    flex: none;
    flex-direction: column;
    max-height: 112px;
    overflow-y: auto;
    border-bottom: 1px solid var(--line);
    background: var(--ce-side);
}

.ce-problem {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    min-height: 26px;
    padding: 4px 12px;
    border: 0;
    border-top: 1px solid var(--line-soft);
    background: transparent;
    color: var(--ink);
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
}

.ce-problem:first-child {
    border-top: 0;
}

.ce-problem:hover {
    background: var(--raised);
}

.ce-problem > .icon {
    flex: none;
}

.ce-problem.is-error > .icon {
    color: var(--err);
}

.ce-problem.is-warning > .icon {
    color: var(--warn);
}

.ce-problem-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ce-problem-line {
    flex: none;
    color: var(--subtle);
    font-size: 10px;
}

.ce-body {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
}

.ce-editor {
    flex: 1 1 auto;
    width: 100%;
    min-width: 0;
    min-height: 0;
}

.ce-empty {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    justify-content: center;
    min-height: 0;
    padding: 24px 12px;
    text-align: center;
}

.ce-empty-files {
    display: none;
}

.ce-loading {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--ce-code);
}

.ce-status {
    display: flex;
    flex: none;
    align-items: center;
    gap: 14px;
    height: 24px;
    padding: 0 12px;
    border-top: 1px solid var(--line);
    background: var(--raised);
    color: var(--muted);
    font-size: 10.5px;
    white-space: nowrap;
    overflow: hidden;
}

.ce-si {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
}

.ce-status .ce-si.is-ok {
    color: var(--ok);
}

.ce-status .ce-si.is-warn {
    color: var(--warn);
}

.ce-status .ce-si.is-err {
    color: var(--err);
}

.ce-status .ce-si.is-ok .ce-dot {
    background: var(--ok);
}

.ce-status .ce-si.is-warn .ce-dot {
    background: var(--warn);
}

.ce-status .ce-si.is-err .ce-dot {
    background: var(--err);
}

.ce-conflict-text {
    margin: 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.5;
    overflow-wrap: anywhere;
}

@media (max-width: 767px) {
    .ce {
        height: var(--compose-editor-height, clamp(420px, calc(100dvh - 290px), 780px));
        font-size: 13px;
    }

    .ce-shell {
        display: block;
    }

    .ce-side {
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        z-index: 30;
        width: min(84vw, 300px);
        max-width: 300px;
        border-right: 1px solid var(--line);
        box-shadow: var(--shadow-dropdown);
        transform: translateX(-102%);
        visibility: hidden;
        transition:
            transform 0.18s ease,
            visibility 0.18s ease;
    }

    .ce-side.is-open {
        transform: translateX(0);
        visibility: visible;
    }

    .ce-drawer-close {
        display: inline-grid;
    }

    .ce-scrim {
        display: block;
        position: absolute;
        inset: 0;
        z-index: 20;
        padding: 0;
        border: 0;
        background: var(--backdrop);
        cursor: pointer;
    }

    .ce-main {
        height: 100%;
    }

    .ce-tabsbar {
        min-height: 44px;
    }

    .ce-files-toggle {
        display: inline-flex;
        flex: none;
        align-items: center;
        justify-content: center;
        gap: 5px;
        width: auto;
        height: 44px;
        padding: 0 10px;
        border: 0;
        border-right: 1px solid var(--line);
        border-radius: 0;
        color: var(--muted);
        font-size: 12px;
    }

    .ce-tab-main {
        height: 44px;
        padding: 0 4px 0 10px;
        font-size: 12.5px;
    }

    .ce-tab-name {
        max-width: 92px;
    }

    .ce-tab-close {
        width: 40px;
        height: 40px;
        margin-right: 0;
    }

    .ce-actions {
        flex: 1 0 100%;
        justify-content: flex-end;
        gap: 6px;
        min-height: 48px;
        padding: 4px 8px;
        border-top: 1px solid var(--line);
    }

    .ce-actions :deep(.btn) {
        height: 40px;
        padding: 0 12px;
        font-size: 13px;
    }

    .ce-save-state {
        display: none;
    }

    .ce-hide-sm {
        display: none;
    }

    .ce-crumbs {
        height: 28px;
        padding: 0 12px;
    }

    .ce-problem {
        min-height: 36px;
        font-size: 12px;
    }

    .ce-status {
        height: 28px;
        gap: 10px;
        padding: 0 10px;
        font-size: 11px;
    }

    .ce-empty-files {
        display: inline-flex;
    }
}
</style>
