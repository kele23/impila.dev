<template>
    <div>
        <div class="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <h1 class="text-xl font-semibold text-ink">{{ $t("explorer.title") }}</h1>
            <span class="font-mono text-sm text-ink-muted">{{ $t("explorer.stackLabel", { name: stackName }) }}</span>
            <router-link class="text-sm text-accent hover:text-accent-strong" :to="composeUrl">{{ $t("editStack") }}</router-link>
        </div>

        <div class="explorer-body flex overflow-hidden rounded-card border border-line bg-surface">
            <aside class="w-64 shrink-0 overflow-hidden border-r border-line">
                <FileTree :stack-name="stackName" @open="openFile" />
            </aside>

            <section class="min-w-0 flex-1">
                <FileTabs ref="tabs" :stack-name="stackName" />
            </section>
        </div>
    </div>
</template>

<script>
import FileTree from "../components/explorer/FileTree.vue";
import FileTabs from "../components/explorer/FileTabs.vue";

/**
 * Stack explorer shell: the file tree of a stack folder on the left and the
 * tabbed editors on the right. The two panes never talk to each other directly
 * — an "open" from the tree is forwarded to the editor pane's public method.
 */
export default {
    components: {
        FileTree,
        FileTabs,
    },
    computed: {
        stackName() {
            return this.$route.params.stackName || "";
        },
        composeUrl() {
            return "/compose/" + this.stackName;
        },
    },
    methods: {
        openFile(relPath) {
            this.$refs.tabs?.openFile(relPath);
        },
    },
};
</script>

<style scoped>
.explorer-body {
    /* Fill the viewport under the navbar, same idiom as pages/Console.vue */
    height: calc(100vh - 260px);
    min-height: 420px;
}
</style>
