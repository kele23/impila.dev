<template>
    <div class="flex h-full min-h-0 flex-col bg-surface text-ink">
        <div class="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
            <span class="truncate text-[0.6875rem] font-semibold uppercase tracking-wider text-ink-muted">{{ $t("explorer.files") }}</span>
            <div class="flex shrink-0 items-center gap-1">
                <button
                    type="button"
                    class="ghost-btn shrink-0 rounded-control p-1 text-ink-muted hover:bg-raised hover:text-accent"
                    :title="$t('explorer.newFile')"
                    @click="openCreate('')"
                >
                    <svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                        <path d="M8 3v10M3 8h10" />
                    </svg>
                </button>
                <button
                    type="button"
                    class="ghost-btn shrink-0 rounded-control p-1 text-ink-muted hover:bg-raised hover:text-accent disabled:opacity-40"
                    :disabled="busy"
                    :title="$t('explorer.refreshHint')"
                    @click="refresh"
                >
                    <svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                        <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 1.5V4.5H10.5" />
                    </svg>
                </button>
            </div>
        </div>

        <div v-if="creating" class="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
            <input
                ref="createInput"
                v-model="createValue"
                type="text"
                class="h-7 w-full min-w-0 rounded-control border border-line bg-field px-2 text-[0.8125rem] text-ink outline-none focus:border-accent"
                :placeholder="$t('explorer.newFilePlaceholder')"
                @keydown.enter="submitCreate"
                @keydown.esc="creating = false"
            >
            <button type="button" class="ghost-btn shrink-0 rounded-control px-2 py-1 text-[0.6875rem] text-accent hover:bg-raised" @click="submitCreate">{{ $t("explorer.create") }}</button>
        </div>

        <div ref="list" class="min-h-0 flex-1 select-none overflow-y-auto py-1 text-[0.8125rem] leading-5" @keydown="onKeydown" @contextmenu.prevent="openMenu(root, $event)">
            <template v-for="row in rows" :key="row.key">
                <p v-if="row.kind === 'loading'" class="py-[0.1875rem] pr-3 italic text-ink-muted" :style="pad(row.depth)">
                    {{ $t("explorer.loading") }}
                </p>
                <p v-else-if="row.kind === 'empty'" class="py-[0.1875rem] pr-3 italic text-ink-muted" :style="pad(row.depth)">
                    {{ emptyText(row.node) }}
                </p>
                <p v-else-if="row.kind === 'truncated'" class="py-[0.1875rem] pr-3 italic text-warn" :style="pad(row.depth)">
                    {{ $t("explorer.truncated") }}
                </p>
                <div v-else-if="row.kind === 'error'" class="flex items-center gap-2 py-[0.1875rem] pr-3 text-err" :style="pad(row.depth)">
                    <span class="min-w-0 flex-1 truncate" :title="errorText(row.node)">{{ errorText(row.node) }}</span>
                    <button type="button" class="ghost-btn shrink-0 rounded-control border border-line px-2 text-[0.6875rem] text-ink-muted hover:border-accent hover:text-accent" @click="loadChildren(row.node)">
                        {{ $t("explorer.retry") }}
                    </button>
                </div>
                <input
                    v-else-if="renamingRel === row.node.relPath"
                    v-model="renameValue"
                    type="text"
                    data-renaming="1"
                    class="mr-3 h-6 w-[calc(100%-0.75rem)] rounded-control border border-accent bg-field px-1 text-[0.8125rem] text-ink outline-none"
                    :style="pad(row.depth)"
                    @keydown.enter="submitRename"
                    @keydown.esc="renamingRel = ''"
                    @blur="renamingRel = ''"
                >
                <button
                    v-else
                    type="button"
                    class="tree-row ghost-btn flex w-full items-center gap-1.5 py-[0.1875rem] pr-3 text-left text-ink-muted hover:bg-raised hover:text-ink"
                    :class="{ 'bg-raised font-medium text-ink': isActiveRow(row.node), 'font-semibold text-ink': row.depth === 0 }"
                    :style="pad(row.depth)"
                    :data-rel="row.node.relPath"
                    :title="row.node.relPath || stackName"
                    @click="select(row.node)"
                    @contextmenu.prevent.stop="openMenu(row.node, $event)"
                >
                    <span class="w-3 shrink-0 text-[0.625rem] text-ink-muted">{{ row.node.isDirectory ? (row.node.expanded ? "▾" : "▸") : "" }}</span>
                    <svg v-if="row.node.isDirectory" class="h-4 w-4 shrink-0" :class="row.node.expanded ? 'text-accent' : 'text-ink-muted'" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
                        <path d="M1.75 3.25h4.1l1.3 1.8h6.1v8h-11.5z" />
                    </svg>
                    <svg v-else class="h-4 w-4 shrink-0 opacity-70" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
                        <path d="M4.25 1.75h4.6l2.9 2.9v9.6h-7.5z" />
                    </svg>
                    <span class="min-w-0 truncate">{{ row.node.name }}</span>
                </button>
            </template>
        </div>

        <div
            v-if="menu.visible"
            class="fixed z-[1070] min-w-[11rem] rounded-card border border-line bg-surface py-1 shadow-xl"
            :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
        >
            <button v-if="menu.node && menu.node.isDirectory" type="button" class="ctx-item" @click="menuNewFile">{{ $t("explorer.newFile") }}</button>
            <button v-if="menu.node && menu.node.relPath !== ''" type="button" class="ctx-item" @click="menuRename">{{ $t("explorer.rename") }}</button>
            <button v-if="menu.node && menu.node.relPath !== ''" type="button" class="ctx-item text-err" @click="menuDelete">{{ $t("explorer.delete") }}</button>
        </div>

        <Confirm ref="confirmDelete" :title="$t('explorer.delete')" :yes-text="$t('Yes')" :no-text="$t('No')" btn-style="is-danger" @yes="doDelete">
            {{ deleteTarget ? $t("explorer.deleteConfirm", { name: deleteTarget.name }) : "" }}
        </Confirm>
    </div>
</template>

<script>
import Confirm from "../Confirm.vue";
import { useToast } from "vue-toastification";

const toast = useToast();

/** Sub-path of the stack folder root, as accepted by listStackDir. */
const ROOT_PATH = "";

/** i18n key per machine-readable listStackDir failure code. */
const LIST_ERROR_KEYS = {
    invalidStackName: "explorer.errors.invalidStackName",
    traversal: "explorer.errors.traversal",
    absolutePath: "explorer.errors.absolutePath",
    notDirectory: "explorer.errors.notDirectory",
    notFile: "explorer.errors.notFile",
    error: "explorer.errors.notFound",
    reservedName: "explorer.errors.reservedName",
    exists: "explorer.errors.exists",
    notFound: "explorer.errors.notFound",
    notEmpty: "explorer.errors.notEmpty",
    invalidName: "explorer.errors.invalidName",
};

/**
 * Flat tree node. Every key is declared here so the whole subtree stays
 * reactive once it is held in data().
 * @param {object} entry Directory entry from listStackDir
 * @param {string} parentPath Relative path of the containing directory
 * @returns {object} node
 */
function makeNode(entry, parentPath) {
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

/**
 * VSCode-like lazy tree over a stack folder: one listStackDir call per folder,
 * children cached, rows flattened so the template needs no recursion.
 */
export default {
    components: {
        Confirm,
    },
    props: {
        /** Stack folder to browse */
        stackName: {
            type: String,
            required: true,
        },
        /** Relative path of the file open in the editor tab, for row highlight. */
        activePath: {
            type: String,
            default: "",
        },
    },
    emits: [ "open", "renamed", "deleted" ],
    data() {
        return {
            creating: false,
            createValue: "",
            renamingRel: "",
            renameValue: "",
            deleteTarget: null,
            menu: { visible: false,
                x: 0,
                y: 0,
                node: null },
            root: {
                name: this.stackName,
                relPath: ROOT_PATH,
                isDirectory: true,
                size: 0,
                mtimeMs: 0,
                expanded: true,
                loaded: false,
                loading: false,
                truncated: false,
                errorCode: "",
                children: null,
            },
            pending: 0,
        };
    },
    computed: {
        busy() {
            return this.pending > 0;
        },
        rows() {
            const rows = this.statusRows(this.root, 0);
            this.appendRows(this.root.children, 0, rows);
            return rows;
        },
    },
    watch: {
        stackName() {
            this.root.children = null;
            this.root.loaded = false;
            this.root.errorCode = "";
            this.loadChildren(this.root);
        },
    },
    mounted() {
        this.loadChildren(this.root);
        document.addEventListener("click", this.onDocClick);
        document.addEventListener("keydown", this.onDocKeydown);
    },

    beforeUnmount() {
        document.removeEventListener("click", this.onDocClick);
        document.removeEventListener("keydown", this.onDocKeydown);
    },
    methods: {
        /** Inline indentation for a flattened row. */
        pad(depth) {
            return { paddingLeft: 0.5 + depth * 0.875 + "rem" };
        },
        /** True when this file row is the one currently open in the editor. */
        isActiveRow(node) {
            return !node.isDirectory && node.relPath === this.activePath;
        },
        emptyText(node) {
            return node.relPath === ROOT_PATH ? this.$t("explorer.emptyStack") : this.$t("explorer.emptyFolder");
        },
        errorText(node) {
            return this.$t(LIST_ERROR_KEYS[node.errorCode] ?? "explorer.errors.generic");
        },
        /** Node lookup by relative path, always returning the reactive proxy. */
        findNode(relPath) {
            if (relPath === ROOT_PATH) {
                return this.root;
            }
            let nodes = this.root.children;
            let node = null;
            for (const part of relPath.split("/")) {
                if (!nodes) {
                    return null;
                }
                node = nodes.find((child) => child.name === part) ?? null;
                nodes = node ? node.children : null;
            }
            return node;
        },
        statusRows(node, depth) {
            const rows = [];
            if (node.loading) {
                rows.push({ key: node.relPath + "#loading",
                    kind: "loading",
                    node,
                    depth });
            }
            if (node.errorCode) {
                rows.push({ key: node.relPath + "#error",
                    kind: "error",
                    node,
                    depth });
            }
            if (!node.loading && !node.errorCode && node.loaded && node.children.length === 0) {
                rows.push({ key: node.relPath + "#empty",
                    kind: "empty",
                    node,
                    depth });
            }
            if (node.truncated) {
                rows.push({ key: node.relPath + "#truncated",
                    kind: "truncated",
                    node,
                    depth });
            }
            return rows;
        },
        appendRows(nodes, depth, out) {
            if (!nodes) {
                return;
            }
            for (const node of nodes) {
                out.push({ key: node.relPath,
                    kind: "node",
                    node,
                    depth });
                if (node.isDirectory && node.expanded) {
                    out.push(...this.statusRows(node, depth + 1));
                    this.appendRows(node.children, depth + 1, out);
                }
            }
        },
        /** List one directory, caching children and preserving expansion state. */
        loadChildren(node) {
            const relPath = node.relPath;
            node.loading = true;
            node.errorCode = "";
            this.pending++;

            this.$root.getSocket().emit("listStackDir", this.stackName, relPath, (res) => {
                this.pending--;
                const target = this.findNode(relPath);
                if (!target) {
                    return;
                }
                target.loading = false;

                if (!res || res.ok !== true) {
                    target.errorCode = res?.code ?? "error";
                    return;
                }

                const previous = new Map((target.children ?? []).map((child) => [ child.name, child ]));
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
            });
        },
        select(node) {
            if (!node.isDirectory) {
                this.$emit("open", node.relPath);
                return;
            }
            node.expanded = !node.expanded;
            if (node.expanded && !node.loaded) {
                this.loadChildren(node);
            }
        },
        /** Open the create bar; parentRel seeds the path prefix. */
        openCreate(parentRel) {
            this.closeMenu();
            this.creating = true;
            this.createValue = parentRel ? parentRel + "/" : "";
            this.$nextTick(() => this.$refs.createInput?.focus());
        },
        submitCreate() {
            const rel = this.createValue.trim();
            if (rel === "" || this.busy) {
                return;
            }
            this.$root.getSocket().emit("createStackFile", this.stackName, rel, (res) => {
                if (res && res.ok === true) {
                    this.creating = false;
                    toast.info(this.$t("explorer.created", { name: rel }));
                    this.refresh();
                    this.$emit("open", rel);
                } else {
                    toast.error(this.$t("explorer.createFailed", { reason: this.crudReason(res) }));
                }
            });
        },
        openRename(node) {
            this.closeMenu();
            this.renamingRel = node.relPath;
            this.renameValue = node.name;
            this.$nextTick(() => {
                const el = this.$el.querySelector("input[data-renaming=\"1\"]");
                el?.focus();
                el?.select();
            });
        },
        submitRename() {
            const from = this.renamingRel;
            const name = this.renameValue.trim();
            this.renamingRel = "";
            if (!from || name === "" || name === from.split("/").pop()) {
                return;
            }
            const to = from.includes("/") ? from.split("/").slice(0, -1).join("/") + "/" + name : name;
            this.$root.getSocket().emit("renameStackFile", this.stackName, from, to, (res) => {
                if (res && res.ok === true) {
                    toast.info(this.$t("explorer.renamed", { name: to }));
                    this.refresh();
                    this.$emit("renamed", { from,
                        to });
                } else {
                    toast.error(this.$t("explorer.renameFailed", { reason: this.crudReason(res) }));
                }
            });
        },
        askDelete(node) {
            this.closeMenu();
            this.deleteTarget = node;
            this.$refs.confirmDelete.show();
        },
        doDelete() {
            const node = this.deleteTarget;
            this.deleteTarget = null;
            if (!node) {
                return;
            }
            this.$root.getSocket().emit("deleteStackFile", this.stackName, node.relPath, (res) => {
                if (res && res.ok === true) {
                    toast.info(this.$t("explorer.deleted", { name: node.name }));
                    this.refresh();
                    this.$emit("deleted", node.relPath);
                } else {
                    toast.error(this.$t("explorer.deleteFailed", { reason: this.crudReason(res) }));
                }
            });
        },
        /** Machine code -> localized reason for the CRUD verbs. */
        crudReason(res) {
            return this.$t(LIST_ERROR_KEYS[res?.code] ?? "explorer.errors.generic");
        },
        openMenu(node, event) {
            this.menu = { visible: true,
                x: event.clientX,
                y: event.clientY,
                node };
        },
        closeMenu() {
            this.menu.visible = false;
        },
        menuNewFile() {
            this.openCreate(this.menu.node?.relPath ?? "");
        },
        menuRename() {
            if (this.menu.node) {
                this.openRename(this.menu.node);
            }
        },
        menuDelete() {
            if (this.menu.node) {
                this.askDelete(this.menu.node);
            }
        },
        onDocClick() {
            this.closeMenu();
        },
        onDocKeydown(event) {
            if (event.key === "Escape") {
                this.closeMenu();
                this.creating = false;
                this.renamingRel = "";
            }
        },
        /** VS Code-style tree keyboard: arrows move focus, Right/Left fold. */
        onKeydown(event) {
            const rows = Array.from(this.$refs.list.querySelectorAll("button.tree-row"));
            if (rows.length === 0) {
                return;
            }
            const idx = rows.indexOf(document.activeElement);

            if (event.key === "ArrowDown") {
                event.preventDefault();
                rows[Math.min(idx + 1, rows.length - 1)].focus();
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                rows[Math.max(idx - 1, 0)].focus();
            } else if (idx >= 0 && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
                event.preventDefault();
                const node = this.findNode(rows[idx].dataset.rel ?? "");
                if (!node) {
                    return;
                }
                if (event.key === "ArrowRight" && node.isDirectory && !node.expanded) {
                    this.select(node);
                } else if (event.key === "ArrowLeft") {
                    if (node.isDirectory && node.expanded) {
                        this.select(node);
                    } else if (node.relPath !== ROOT_PATH) {
                        const parent = node.relPath.split("/").slice(0, -1).join("/");
                        rows.find((row) => (row.dataset.rel ?? "") === parent)?.focus();
                    }
                }
            }
        },
        /** Re-list the root plus every folder the user has open. */
        refresh() {
            this.refreshNode(this.root);
        },
        refreshNode(node) {
            this.loadChildren(node);
            for (const child of node.children ?? []) {
                if (child.isDirectory && child.expanded) {
                    this.refreshNode(child);
                }
            }
        },
    },
};

</script>

<style scoped>
.ctx-item {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.85rem;
    font-size: 0.8125rem;
    color: var(--color-ink);
    background: transparent;
    border: 0;
    text-align: left;
    cursor: pointer;
}

.ctx-item:hover {
    background-color: var(--color-hover);
}
</style>
