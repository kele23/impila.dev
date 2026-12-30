<template>
    <div class="stacks-layout" :class="{ 'is-mobile': isMobile }">
        <StackExplorer v-if="!isMobile" />
        <div class="stacks-workspace">
            <RouterView :key="viewKey" />
        </div>
        <NewStackModal :open="isNewOpen" @close="closeNew" @created="onCreated" />
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { RouterView, useRoute, useRouter } from "vue-router";
import NewStackModal from "../components/stacks/NewStackModal.vue";
import StackExplorer from "../components/stacks/StackExplorer.vue";
import { useMobile } from "../components/stacks/useMobile";
import { isNewStackQuery, refreshDockerStats } from "../components/stacks/stackWorkspace";
import { connection } from "../lib/socket";
import { nodes, setCurrentEndpoint } from "../stores/nodes";

interface CreatedStack {
    name: string;
    endpoint: string;
}

const isMobile = useMobile();
const route = useRoute();
const router = useRouter();

const isNewOpen = computed(() => isNewStackQuery(route.query.new));
const viewKey = computed(() => {
    if (route.name === "stack-detail") {
        return "stack:" + String(route.params.name ?? "");
    }
    return "index";
});

function closeNew(): void {
    const query = {
        ...route.query,
    };
    delete query.new;
    void router.replace({
        query,
    });
}

function onCreated(stack: CreatedStack): void {
    if (nodes.currentEndpoint !== stack.endpoint) {
        setCurrentEndpoint(stack.endpoint);
    }
    void router.push("/stacks/" + encodeURIComponent(stack.name));
}

let statsGeneration = 0;
let statsTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

function restartStatsPolling(): void {
    statsGeneration += 1;
    const generation = statsGeneration;
    if (statsTimer !== undefined) {
        clearTimeout(statsTimer);
        statsTimer = undefined;
    }
    const tick = async (): Promise<void> => {
        if (disposed || generation !== statsGeneration) {
            return;
        }
        if (connection.connected) {
            await refreshDockerStats(nodes.currentEndpoint);
        }
        if (disposed || generation !== statsGeneration) {
            return;
        }
        statsTimer = setTimeout(() => {
            void tick();
        }, 5000);
    };
    void tick();
}

onMounted(() => {
    disposed = false;
    restartStatsPolling();
});

watch(
    () => nodes.currentEndpoint,
    () => {
        restartStatsPolling();
    },
);

onBeforeUnmount(() => {
    disposed = true;
    statsGeneration += 1;
    if (statsTimer !== undefined) {
        clearTimeout(statsTimer);
        statsTimer = undefined;
    }
});
</script>

<style scoped>
.stacks-layout {
    display: grid;
    grid-template-columns: 264px minmax(0, 1fr);
    height: calc(100vh - var(--topbar-height));
    height: calc(100dvh - var(--topbar-height));
    overflow: hidden;
    background: var(--canvas);
}

.stacks-workspace {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--canvas);
}

.stacks-layout.is-mobile {
    display: block;
    height: auto;
    min-height: calc(100vh - var(--topbar-height));
    min-height: calc(100dvh - var(--topbar-height));
    overflow: visible;
}

.stacks-layout.is-mobile .stacks-workspace {
    display: block;
    overflow: visible;
    min-height: 0;
}

@media (max-width: 1023px) {
    .stacks-layout:not(.is-mobile) {
        grid-template-columns: 212px minmax(0, 1fr);
    }
}
</style>
