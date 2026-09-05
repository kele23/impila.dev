<template>
    <div>
        <div class="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <h1 class="text-xl font-semibold text-ink">{{ $t("explorer.title") }}</h1>
            <span class="font-mono text-sm text-ink-muted">{{ $t("explorer.stackLabel", { name: stackName }) }}</span>
            <router-link class="text-sm text-accent hover:text-accent-strong" :to="composeUrl">{{ $t("explorer.back") }}</router-link>
            <button class="btn action-btn is-primary ms-auto" :disabled="deploying" @click="deployStack">
                <font-awesome-icon icon="rocket" class="me-1" />
                {{ $t("explorer.deploy") }}
            </button>
        </div>

        <div class="explorer-body flex overflow-hidden rounded-card border border-line bg-surface">
            <aside class="w-64 shrink-0 overflow-hidden border-r border-line">
                <FileTree :stack-name="stackName" :active-path="activeRelPath" @open="openFile" />
            </aside>

            <section class="min-w-0 flex-1">
                <FileTabs ref="tabs" :stack-name="stackName" @active="activeRelPath = $event" />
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
    data() {
        return {
            deploying: false,
            activeRelPath: "",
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
    methods: {
        openFile(relPath) {
            this.$refs.tabs?.openFile(relPath);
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
        async deployStack() {
            this.deploying = true;
            try {
                const compose = await this.readStackFile("compose.yaml") ?? await this.readStackFile("docker-compose.yml");
                if (compose === null) {
                    this.$root.toastError(this.$t("explorer.noCompose"));
                    return;
                }
                const env = (await this.readStackFile(".env")) ?? "";
                this.$root.emitAgent("", "deployStack", this.stackName, compose, env, false, (res) => {
                    this.$root.toastRes(res);
                });
            } finally {
                this.deploying = false;
            }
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
