<template>
    <div class="ft">
        <form v-if="creating" class="ft-create" @submit.prevent="submitCreate">
            <input
                ref="createInput"
                v-model="createValue"
                class="field-input ft-input"
                type="text"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                :placeholder="t('explorer.newFilePlaceholder')"
                :aria-label="t('explorer.newFile')"
                :aria-invalid="createError ? 'true' : undefined"
                @keydown.esc.stop.prevent="cancelCreate"
            />
            <BaseButton size="sm" type="submit" :disabled="crudBusy">{{ t("explorer.create") }}</BaseButton>
        </form>
        <p v-if="creating && createError" class="ft-form-error" role="alert">{{ createError }}</p>
        <div ref="list" class="ft-list" role="tree" :aria-label="t('explorer.files')" @keydown="onListKeydown">
            <template v-for="row in rows" :key="row.key">
                <p v-if="row.kind === 'loading'" class="ft-status" :style="pad(row.depth)">{{ t("explorer.loading") }}</p>
                <p v-else-if="row.kind === 'empty'" class="ft-status" :style="pad(row.depth)">{{ emptyText(row.node) }}</p>
                <p v-else-if="row.kind === 'truncated'" class="ft-status ft-status-warn" :style="pad(row.depth)">
                    {{ t("explorer.truncated") }}
                </p>
                <div v-else-if="row.kind === 'error'" class="ft-status ft-status-err" :style="pad(row.depth)">
                    <span class="ft-error-text" :title="errorText(row.node.errorCode)">{{ errorText(row.node.errorCode) }}</span>
                    <button type="button" class="ft-retry" @click="loadChildren(row.node)">{{ t("explorer.retry") }}</button>
                </div>
                <input
                    v-else-if="renamingRel === row.node.relPath"
                    v-model="renameValue"
                    class="field-input ft-input ft-rename"
                    type="text"
                    data-renaming="1"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    :aria-label="t('explorer.rename')"
                    :style="pad(row.depth)"
                    @keydown.enter.stop.prevent="submitRename"
                    @keydown.esc.stop.prevent="cancelRename"
                    @blur="cancelRename"
                />
                <div
                    v-else
                    class="ft-row"
                    :class="{ 'is-active': isActiveRow(row.node), 'is-root': row.depth === 0, 'is-dir': row.node.isDirectory }"
                >
                    <button
                        type="button"
                        class="ft-main"
                        role="treeitem"
                        :style="pad(row.depth)"
                        :data-rel="row.node.relPath"
                        :title="row.node.relPath || stackName"
                        :aria-expanded="row.node.isDirectory ? (row.node.expanded ? 'true' : 'false') : undefined"
                        :aria-selected="isActiveRow(row.node) ? 'true' : undefined"
                        @click="select(row.node)"
                        @contextmenu.prevent.stop="openMenuAt(row.node, $event)"
                    >
                        <span class="ft-chev" aria-hidden="true">
                            <Icon v-if="row.node.isDirectory" :name="row.node.expanded ? 'chevron-down' : 'chevron-right'" :size="12" />
                        </span>
                        <Icon class="ft-icon" :name="row.node.isDirectory ? 'folder' : 'file'" :size="14" />
                        <span class="ft-name">{{ row.node.name }}</span>
                        <span
                            v-if="!row.node.isDirectory && badge(row.node.relPath).label"
                            class="ft-meta mono"
                            :class="'m-' + badge(row.node.relPath).tone"
                            >{{ badge(row.node.relPath).label }}</span
                        >
                    </button>
                    <button
                        v-if="canManage(row.node)"
                        type="button"
                        class="ft-more"
                        :aria-label="t('editor.fileActions', { name: row.node.name })"
                        @click.stop="openMenuAt(row.node, $event)"
                    >
                        <svg class="ft-more-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                            <circle cx="3.2" cy="8" r="1.15" fill="currentColor" />
                            <circle cx="8" cy="8" r="1.15" fill="currentColor" />
                            <circle cx="12.8" cy="8" r="1.15" fill="currentColor" />
                        </svg>
                    </button>
                </div>
            </template>
        </div>
        <Teleport to="body">
            <div v-if="menu.visible" class="ft-menu-layer" @mousedown.self="closeMenu" @contextmenu.prevent="closeMenu">
                <div
                    ref="menuEl"
                    class="ft-menu"
                    role="menu"
                    tabindex="-1"
                    :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
                    @keydown.esc.stop.prevent="closeMenu"
                >
                    <button
                        v-if="menu.node && menu.node.isDirectory"
                        type="button"
                        class="ft-menu-item"
                        role="menuitem"
                        @click="menuNewFile"
                    >
                        <Icon name="plus" :size="14" />{{ t("explorer.newFile") }}
                    </button>
                    <button v-if="menu.node && canManage(menu.node)" type="button" class="ft-menu-item" role="menuitem" @click="menuRename">
                        <Icon name="edit" :size="14" />{{ t("explorer.rename") }}
                    </button>
                    <button
                        v-if="menu.node && canManage(menu.node)"
                        type="button"
                        class="ft-menu-item is-danger"
                        role="menuitem"
                        @click="menuDelete"
                    >
                        <Icon name="trash" :size="14" />{{ t("explorer.delete") }}
                    </button>
                </div>
            </div>
        </Teleport>
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import BaseButton from "../ui/BaseButton.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import { confirm } from "../../stores/confirm";
import { toastError, toastInfo } from "../../stores/toasts";
import { createStackFile, deleteStackFile, listStackDir, renameStackFile } from "./editor-api";
import { fileBadge, fileErrorKey, isReservedRootName, validateNewPath, validateRename } from "./editor-files";
import type { FileBadge } from "./editor-files";
import type { StackDirEntry } from "./editor-types";

interface TreeNode {
    name: string;
    relPath: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
    expanded: boolean;
    loaded: boolean;
    loading: boolean;
    truncated: boolean;
    errorCode: string;
    children: TreeNode[] | null;
}

interface MenuState {
    visible: boolean;
    x: number;
    y: number;
    node: TreeNode | null;
}

type RowKind = "node" | "loading" | "empty" | "truncated" | "error";

interface Row {
    key: string;
    kind: RowKind;
    depth: number;
    node: TreeNode;
}

interface RenamedPayload {
    from: string;
    to: string;
}

const props = withDefaults(
    defineProps<{
        stackName: string;
        endpoint?: string;
        activePath?: string;
    }>(),
    {
        endpoint: "",
        activePath: "",
    },
);

const emit = defineEmits<{
    (e: "open", relPath: string): void;
    (e: "renamed", payload: RenamedPayload): void;
    (e: "deleted", relPath: string): void;
    (e: "rootLoaded", entries: StackDirEntry[]): void;
}>();

const { t } = useI18n();

function makeRoot(name: string): TreeNode {
    return {
        name,
        relPath: "",
        isDirectory: true,
        size: 0,
        mtimeMs: 0,
        expanded: true,
        loaded: false,
        loading: false,
        truncated: false,
        errorCode: "",
        children: null,
    };
}

function makeNode(entry: StackDirEntry, parentPath: string): TreeNode {
    return {
        name: entry.name,
        relPath: parentPath ? parentPath + "/" + entry.name : entry.name,
        isDirectory: entry.isDirectory,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        expanded: false,
        loaded: false,
        loading: false,
        truncated: false,
        errorCode: "",
        children: null,
    };
}

const root = reactive<TreeNode>(makeRoot(props.stackName));
const list = ref<HTMLElement | null>(null);
const createInput = ref<HTMLInputElement | null>(null);
const menuEl = ref<HTMLElement | null>(null);

const creating = ref(false);
const createValue = ref("");
const createError = ref("");
const renamingRel = ref<string | null>(null);
const renameValue = ref("");
const crudBusy = ref(false);
const pending = ref(0);

const menu = reactive<MenuState>({
    visible: false,
    x: 0,
    y: 0,
    node: null,
});

let alive = true;

const rows = computed<Row[]>(() => {
    const out: Row[] = [
        {
            key: "#root",
            kind: "node",
            depth: 0,
            node: root,
        },
    ];
    if (root.expanded) {
        out.push(...statusRows(root, 1));
        appendRows(root.children, 1, out);
    }
    return out;
});

function statusRows(node: TreeNode, depth: number): Row[] {
    const out: Row[] = [];
    if (node.loading) {
        out.push({ key: node.relPath + "#loading", kind: "loading", depth, node });
    }
    if (node.errorCode) {
        out.push({ key: node.relPath + "#error", kind: "error", depth, node });
    }
    if (!node.loading && !node.errorCode && node.loaded && (node.children?.length ?? 0) === 0) {
        out.push({ key: node.relPath + "#empty", kind: "empty", depth, node });
    }
    if (node.truncated) {
        out.push({ key: node.relPath + "#truncated", kind: "truncated", depth, node });
    }
    return out;
}

function appendRows(nodes: TreeNode[] | null, depth: number, out: Row[]): void {
    if (!nodes) {
        return;
    }
    for (const node of nodes) {
        out.push({ key: node.relPath, kind: "node", depth, node });
        if (node.isDirectory && node.expanded) {
            out.push(...statusRows(node, depth + 1));
            appendRows(node.children, depth + 1, out);
        }
    }
}

function findNode(relPath: string): TreeNode | null {
    if (relPath === "") {
        return root;
    }
    let nodes = root.children;
    let node: TreeNode | null = null;
    for (const part of relPath.split("/")) {
        if (!nodes) {
            return null;
        }
        node = nodes.find((child) => child.name === part) ?? null;
        if (!node) {
            return null;
        }
        nodes = node.children;
    }
    return node;
}

function loadChildren(node: TreeNode): void {
    const relPath = node.relPath;
    const stackName = props.stackName;
    const endpoint = props.endpoint;
    node.loading = true;
    node.errorCode = "";
    pending.value += 1;
    void listStackDir(stackName, relPath, endpoint).then((res) => {
        pending.value = Math.max(0, pending.value - 1);
        if (!alive || stackName !== props.stackName || endpoint !== props.endpoint) {
            return;
        }
        const target = findNode(relPath);
        if (!target) {
            return;
        }
        target.loading = false;
        if (!res || res.ok !== true || !Array.isArray(res.entries)) {
            target.errorCode = res?.code ?? "error";
            return;
        }
        const previous = new Map((target.children ?? []).map((child) => [child.name, child]));
        target.children = res.entries.map((entry) => {
            const cached = previous.get(entry.name);
            if (cached && cached.isDirectory === entry.isDirectory) {
                cached.size = entry.size;
                cached.mtimeMs = entry.mtimeMs;
                return cached;
            }
            return makeNode(entry, relPath);
        });
        target.truncated = res.truncated === true;
        target.loaded = true;
        target.errorCode = "";
        if (relPath === "") {
            emit("rootLoaded", res.entries);
        }
    });
}

function pad(depth: number): Record<string, string> {
    return { paddingLeft: 0.5 + depth * 0.875 + "rem" };
}

function isActiveRow(node: TreeNode): boolean {
    return !node.isDirectory && node.relPath === props.activePath;
}

function emptyText(node: TreeNode): string {
    return node.relPath === "" ? t("explorer.emptyStack") : t("explorer.emptyFolder");
}

function errorText(code: string): string {
    return t(fileErrorKey(code || "error"));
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

function badge(relPath: string): FileBadge {
    return fileBadge(relPath);
}

function canManage(node: TreeNode): boolean {
    return node.relPath !== "" && !isReservedRootName(node.relPath);
}

function select(node: TreeNode): void {
    if (!node.isDirectory) {
        emit("open", node.relPath);
        return;
    }
    node.expanded = !node.expanded;
    if (node.expanded && !node.loaded && !node.loading) {
        loadChildren(node);
    }
}

function refreshNode(node: TreeNode): void {
    loadChildren(node);
    for (const child of node.children ?? []) {
        if (child.isDirectory && child.expanded) {
            refreshNode(child);
        }
    }
}

function refresh(): void {
    refreshNode(root);
}

function openCreate(parentRel = ""): void {
    closeMenu();
    creating.value = true;
    createError.value = "";
    createValue.value = parentRel ? parentRel + "/" : "";
    void nextTick(() => {
        const input = createInput.value;
        if (!input) {
            return;
        }
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
    });
}

function cancelCreate(): void {
    creating.value = false;
    createValue.value = "";
    createError.value = "";
}

function submitCreate(): void {
    if (crudBusy.value) {
        return;
    }
    const check = validateNewPath(createValue.value);
    if (!check.ok) {
        createError.value = t(check.errorKey ?? "explorer.errors.invalidName");
        return;
    }
    createError.value = "";
    crudBusy.value = true;
    const rel = check.path;
    const endpoint = props.endpoint;
    void createStackFile(props.stackName, rel, endpoint).then((res) => {
        crudBusy.value = false;
        if (!alive || endpoint !== props.endpoint) {
            return;
        }
        if (res && res.ok === true) {
            creating.value = false;
            createValue.value = "";
            createError.value = "";
            toastInfo(t("explorer.created", { name: rel }));
            refresh();
            emit("open", rel);
            return;
        }
        createError.value = errorMessage(res);
    });
}

function openRename(node: TreeNode): void {
    closeMenu();
    renamingRel.value = node.relPath;
    renameValue.value = node.name;
    void nextTick(() => {
        const input = list.value?.querySelector<HTMLInputElement>("input[data-renaming='1']");
        if (input) {
            input.focus();
            input.select();
        }
    });
}

function cancelRename(): void {
    renamingRel.value = null;
    renameValue.value = "";
}

function submitRename(): void {
    const from = renamingRel.value;
    if (!from || crudBusy.value) {
        return;
    }
    const check = validateRename(renameValue.value, from);
    if (!check.ok) {
        toastError(t("explorer.renameFailed", { reason: t(check.errorKey ?? "explorer.errors.invalidName") }));
        return;
    }
    const to = check.path;
    if (to === from) {
        cancelRename();
        return;
    }
    renamingRel.value = null;
    crudBusy.value = true;
    const endpoint = props.endpoint;
    void renameStackFile(props.stackName, from, to, endpoint).then((res) => {
        crudBusy.value = false;
        if (!alive || endpoint !== props.endpoint) {
            return;
        }
        if (res && res.ok === true) {
            toastInfo(t("explorer.renamed", { name: to }));
            refresh();
            emit("renamed", { from, to });
            return;
        }
        toastError(t("explorer.renameFailed", { reason: errorMessage(res) }));
    });
}

async function askDelete(node: TreeNode): Promise<void> {
    const confirmed = await confirm({
        title: t("explorer.delete"),
        message: t("explorer.deleteConfirm", { name: node.relPath }),
        confirmLabel: t("explorer.delete"),
        cancelLabel: t("explorer.cancel"),
        danger: true,
    });
    if (!confirmed || !alive) {
        return;
    }
    crudBusy.value = true;
    const endpoint = props.endpoint;
    const res = await deleteStackFile(props.stackName, node.relPath, endpoint);
    crudBusy.value = false;
    if (!alive || endpoint !== props.endpoint) {
        return;
    }
    if (res && res.ok === true) {
        toastInfo(t("explorer.deleted", { name: node.name }));
        refresh();
        emit("deleted", node.relPath);
        return;
    }
    toastError(t("explorer.deleteFailed", { reason: errorMessage(res) }));
}

function openMenuAt(node: TreeNode, event: MouseEvent): void {
    if (!node.isDirectory && !canManage(node)) {
        return;
    }
    let x = event.clientX;
    let y = event.clientY;
    if (event.type === "click") {
        const target = event.currentTarget as HTMLElement | null;
        const rect = target?.getBoundingClientRect();
        if (rect) {
            x = rect.right - 16;
            y = rect.bottom + 4;
        }
    }
    menu.visible = true;
    menu.node = node;
    menu.x = Math.max(8, Math.min(x, window.innerWidth - 190));
    menu.y = Math.max(8, Math.min(y, window.innerHeight - 150));
    void nextTick(() => {
        menuEl.value?.focus();
    });
}

function closeMenu(): void {
    menu.visible = false;
    menu.node = null;
}

function menuNewFile(): void {
    const parentRel = menu.node?.isDirectory ? menu.node.relPath : "";
    closeMenu();
    openCreate(parentRel);
}

function menuRename(): void {
    const node = menu.node;
    closeMenu();
    if (node && canManage(node)) {
        openRename(node);
    }
}

function menuDelete(): void {
    const node = menu.node;
    closeMenu();
    if (node && canManage(node)) {
        void askDelete(node);
    }
}

function onListKeydown(event: KeyboardEvent): void {
    const buttons = Array.from(list.value?.querySelectorAll<HTMLButtonElement>("button.ft-main") ?? []);
    if (buttons.length === 0) {
        return;
    }
    const current = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
    if (event.key === "ArrowDown") {
        event.preventDefault();
        buttons[Math.min(current + 1, buttons.length - 1)]?.focus();
        return;
    }
    if (event.key === "ArrowUp") {
        event.preventDefault();
        buttons[Math.max(current - 1, 0)]?.focus();
        return;
    }
    if (current < 0 || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) {
        return;
    }
    event.preventDefault();
    const node = findNode(buttons[current].dataset.rel ?? "");
    if (!node) {
        return;
    }
    if (event.key === "ArrowRight") {
        if (node.isDirectory && !node.expanded) {
            select(node);
        } else if (!node.isDirectory) {
            emit("open", node.relPath);
        }
        return;
    }
    if (node.isDirectory && node.expanded) {
        select(node);
        return;
    }
    if (node.relPath !== "") {
        const parent = node.relPath.includes("/") ? node.relPath.slice(0, node.relPath.lastIndexOf("/")) : "";
        buttons.find((button) => (button.dataset.rel ?? "") === parent)?.focus();
    }
}

function onWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") {
        return;
    }
    if (menu.visible) {
        closeMenu();
    }
    if (creating.value) {
        cancelCreate();
    }
    if (renamingRel.value) {
        cancelRename();
    }
}

watch(
    () => [props.stackName, props.endpoint] as const,
    (current, previous) => {
        if (current[0] === previous?.[0] && current[1] === previous?.[1]) {
            return;
        }
        root.name = props.stackName;
        root.relPath = "";
        root.expanded = true;
        root.loaded = false;
        root.loading = false;
        root.truncated = false;
        root.errorCode = "";
        root.children = null;
        creating.value = false;
        createValue.value = "";
        createError.value = "";
        renamingRel.value = null;
        renameValue.value = "";
        closeMenu();
        loadChildren(root);
    },
);

onMounted(() => {
    loadChildren(root);
    window.addEventListener("keydown", onWindowKeydown);
});

onBeforeUnmount(() => {
    alive = false;
    window.removeEventListener("keydown", onWindowKeydown);
});

defineExpose({
    refresh,
    openCreate,
});
</script>

<style scoped>
.ft {
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    max-height: 62%;
    overflow: hidden;
}

.ft-create {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    padding: 2px 8px 6px;
}

.ft-input {
    width: 100%;
    min-width: 0;
    height: 30px;
    padding: 0 8px;
    font-size: 12px;
}

.ft-form-error {
    flex: none;
    margin: 0;
    padding: 0 10px 6px;
    color: var(--err);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.ft-rename {
    width: calc(100% - 8px);
    margin: 1px 0;
    padding-right: 6px;
    font-size: 12px;
    border-color: var(--accent);
}

.ft-list {
    flex: 1 1 auto;
    min-height: 0;
    padding: 2px 6px 6px;
    overflow-x: hidden;
    overflow-y: auto;
    user-select: none;
}

.ft-status {
    margin: 0;
    padding: 3px 8px;
    color: var(--muted);
    font-size: 11.5px;
    font-style: italic;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.ft-status-warn {
    color: var(--warn);
}

.ft-status-err {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--err);
    font-style: normal;
}

.ft-error-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ft-retry {
    flex: none;
    height: 24px;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
}

.ft-retry:hover {
    border-color: var(--accent);
    color: var(--accent);
}

.ft-row {
    display: flex;
    align-items: center;
    min-width: 0;
    border-radius: 4px;
}

.ft-main {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: 6px;
    height: 28px;
    min-width: 0;
    padding: 0 8px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
}

.ft-main:hover {
    background: var(--raised);
    color: var(--ink);
}

.ft-row.is-root .ft-main {
    color: var(--ink);
    font-weight: 550;
}

.ft-row.is-dir .ft-icon {
    color: var(--subtle);
}

.ft-row.is-active {
    background: var(--sel);
    box-shadow: inset 2px 0 0 var(--accent);
}

.ft-row.is-active .ft-main {
    color: var(--ink);
    font-weight: 550;
}

.ft-row.is-active .ft-icon {
    color: var(--accent);
}

.ft-chev {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 12px;
    color: var(--subtle);
}

.ft-icon {
    flex: none;
    color: var(--muted);
}

.ft-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.ft-meta {
    flex: none;
    color: var(--subtle);
    font-size: 9px;
    letter-spacing: 0.04em;
}

.ft-meta.m-yaml {
    color: var(--warn);
}

.ft-meta.m-env {
    color: var(--accent);
}

.ft-more {
    display: grid;
    flex: none;
    place-items: center;
    width: 26px;
    height: 26px;
    margin-right: 2px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--subtle);
    font-size: 15px;
    line-height: 1;
    cursor: pointer;
    opacity: 0;
}

.ft-row:hover .ft-more,
.ft-row:focus-within .ft-more,
.ft-row.is-menu-open .ft-more {
    opacity: 1;
}

.ft-more:hover {
    background: var(--raised);
    color: var(--ink);
}

.ft-more-icon {
    width: 16px;
    height: 16px;
    flex: none;
}

.ft-menu-layer {
    position: fixed;
    inset: 0;
    z-index: 190;
}

.ft-menu {
    position: fixed;
    z-index: 191;
    min-width: 11rem;
    max-width: calc(100vw - 16px);
    padding: 4px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
    outline: none;
}

.ft-menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
}

.ft-menu-item:hover,
.ft-menu-item:focus-visible {
    background: var(--raised);
}

.ft-menu-item.is-danger {
    color: var(--err);
}

@media (hover: none), (max-width: 767px) {
    .ft-more {
        opacity: 1;
    }
}

@media (max-width: 767px) {
    .ft-main {
        height: 40px;
        font-size: 13px;
    }

    .ft-more {
        width: 40px;
        height: 40px;
    }

    .ft-input,
    .ft-rename {
        height: 40px;
        font-size: 13px;
    }

    .ft-retry {
        height: 36px;
        padding: 0 10px;
    }

    .ft-menu-item {
        height: 40px;
        font-size: 13px;
    }
}
</style>
