<template>
    <div>
        <div class="explorer-bar">
            <router-link class="flex items-center gap-1.5 text-ink-muted hover:text-ink" :to="composeUrl">
                <font-awesome-icon icon="chevron-left" />
                {{ $t("explorer.back") }}
            </router-link>
            <span class="font-semibold">{{ $t("explorer.title") }}</span>
            <span class="font-mono text-xs text-subtle">{{ $t("explorer.stackLabel", { name: stackName }) }}</span>
            <button class="action-btn is-icon ms-auto" :title="$t('explorer.quickOpen')" @click="openQuickOpen">
                <font-awesome-icon icon="search" />
            </button>
            <button class="action-btn is-primary" :disabled="deploying" @click="deployStack()">
                <font-awesome-icon icon="rocket" class="me-1" />
                {{ $t("explorer.deploy") }}
            </button>
            <DDropdown align="right" variant="is-sm is-icon" icon="wrench" :disabled="deploying">
                <template #default="{ close }">
                    <button
                        type="button"
                        class="menu-item"
                        :title="$t('deployStackBuildHint')"
                        @click="close(); deployStack(true)"
                    >
                        {{ $t("deployStackBuild") }}
                    </button>
                </template>
            </DDropdown>
        </div>

        <div class="explorer-body">
            <aside class="w-60 shrink-0 overflow-hidden border-r border-line bg-surface">
                <FileTree :stack-name="stackName" :active-path="activeRelPath" @open="openFile" @renamed="onFileRenamed" @deleted="onFileDeleted" />
            </aside>

            <section class="min-w-0 flex-1">
                <FileTabs ref="tabs" :stack-name="stackName" @active="activeRelPath = $event" />
            </section>
        </div>

        <CommandOverlay :open="quickOpenVisible" :items="fileItems" :placeholder="$t('explorer.quickOpenPlaceholder')" @select="onQuickOpenSelect" @close="quickOpenVisible = false" />

        <Confirm ref="confirmDirty" :title="$t('explorer.unsavedTitle')" :yes-text="$t('explorer.saveAllAndDeploy')" :no-text="$t('explorer.cancel')" @yes="saveAllAndDeploy">
            {{ $t("explorer.unsavedBody", { count: dirtyCount }) }}
        </Confirm>
    </div>
</template>

<script>
import FileTree from "../components/explorer/FileTree.vue";
import FileTabs from "../components/explorer/FileTabs.vue";
import CommandOverlay from "../components/CommandOverlay.vue";
import Confirm from "../components/Confirm.vue";
import DDropdown from "../components/DDropdown.vue";

/**
 * Stack explorer shell: the file tree of a stack folder on the left and the
 * tabbed editors on the right. The two panes never talk to each other directly
 * — an "open" from the tree is forwarded to the editor pane's public method.
 */
export default {
    components: {
        FileTree,
        FileTabs,
        CommandOverlay,
        Confirm,
        DDropdown,
    },
    data() {
        return {
            deploying: false,
            pendingBuild: false,
            activeRelPath: "",
            quickOpenVisible: false,
            fileItems: [],
            filesGathered: false,
            dirtyCount: 0,
        };
    },
    computed: {
        stackName() {
            return this.$route.params.stackName || "";
        },
        composeUrl() {
            return "/compose/" + this.stackName;
        },
    },
    mounted() {
        document.addEventListener("keydown", this.onGlobalKeydown);
        window.addEventListener("beforeunload", this.onBeforeUnload);
    },
    beforeUnmount() {
        document.removeEventListener("keydown", this.onGlobalKeydown);
        window.removeEventListener("beforeunload", this.onBeforeUnload);
    },
    methods: {
        openFile(relPath) {
            this.$refs.tabs?.openFile(relPath);
        },
        onFileRenamed({ from, to }) {
            this.$refs.tabs?.closeFile(from);
            this.openFile(to);
        },
        onFileDeleted(relPath) {
            this.$refs.tabs?.closeFile(relPath);
        },
        /** Read one stack file through the file API (null when absent/unreadable). */
        readStackFile(relPath) {
            return new Promise((resolve) => {
                const guard = setTimeout(() => resolve(null), 8000);
                this.$root.getSocket().emit("readStackFile", this.stackName, relPath, (res) => {
                    clearTimeout(guard);
                    resolve(res && res.ok ? res.content : null);
                });
            });
        },
        /**
         * Deploy the on-disk files: saving through the tabs already persisted
         * them (and validation happened server-side), so this just runs
         * compose up with the current disk contents via the stack agent.
         */
        async deployStack(build = false) {
            // Remember the requested mode across the dirty-tabs confirm.
            this.pendingBuild = build;
            const dirty = this.$refs.tabs?.dirtyTabs() ?? [];
            if (dirty.length > 0) {
                this.dirtyCount = dirty.length;
                this.$refs.confirmDirty.show();
                return;
            }
            await this.doDeploy(build);
        },
        /** Confirm handler: persist every dirty buffer first, then deploy. */
        async saveAllAndDeploy() {
            if (!await this.$refs.tabs.saveAll()) {
                return;
            }
            await this.doDeploy(this.pendingBuild);
        },
        async doDeploy(build = false) {
            this.deploying = true;
            try {
                const compose = await this.readStackFile("compose.yaml") ?? await this.readStackFile("docker-compose.yml");
                if (compose === null) {
                    this.$root.toastError(this.$t("explorer.noCompose"));
                    return;
                }
                const env = (await this.readStackFile(".env")) ?? "";
                this.$root.emitAgent("", "deployStack", this.stackName, compose, env, false, build, (res) => {
                    this.$root.toastRes(res);
                });
            } finally {
                this.deploying = false;
                this.pendingBuild = false;
            }
        },
        /** Promise wrapper over listStackDir for the quick-open gather. */
        listDir(subPath) {
            return new Promise((resolve) => {
                const guard = setTimeout(() => resolve(null), 8000);
                this.$root.getSocket().emit("listStackDir", this.stackName, subPath, (res) => {
                    clearTimeout(guard);
                    resolve(res && res.ok ? res.entries : null);
                });
            });
        },
        /**
         * BFS of the stack folder for Ctrl+P. Bounded (200 files / 400 dirs)
         * and cached for the page lifetime; the tree refresh stays separate.
         */
        async gatherFiles() {
            if (this.filesGathered) {
                return;
            }
            const files = [];
            const queue = [ "" ];
            let guard = 0;
            while (queue.length > 0 && files.length < 200 && guard < 400) {
                guard++;
                const dir = queue.shift();
                const entries = await this.listDir(dir);
                if (entries === null) {
                    continue;
                }
                for (const entry of entries) {
                    const rel = dir === "" ? entry.name : dir + "/" + entry.name;
                    if (entry.isDirectory) {
                        queue.push(rel);
                    } else {
                        files.push({ id: rel,
                            label: rel });
                    }
                }
            }
            this.fileItems = files;
            this.filesGathered = true;
        },
        async openQuickOpen() {
            await this.gatherFiles();
            this.quickOpenVisible = true;
        },
        onQuickOpenSelect(item) {
            this.quickOpenVisible = false;
            this.openFile(item.id);
        },
        onGlobalKeydown(event) {
            if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "p") {
                event.preventDefault();
                this.openQuickOpen();
            }
        },
        /** Warn before the browser drops dirty buffers. */
        onBeforeUnload(event) {
            if ((this.$refs.tabs?.dirtyTabs() ?? []).length > 0) {
                event.preventDefault();
                event.returnValue = "";
            }
        },
    },
};
</script>

<style scoped>
.explorer-bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    height: 2.5rem;
    margin-bottom: 0.625rem;
    font-size: 0.84375rem;
}

/* Fills the right column down to the same bottom line as the stack panel */
.explorer-body {
    display: flex;
    overflow: hidden;
    height: calc(100vh - 9.25rem);
    min-height: 26.25rem;
    border: 1px solid var(--color-line);
    border-radius: var(--radius-card);
    background-color: var(--color-surface);
}
</style>
