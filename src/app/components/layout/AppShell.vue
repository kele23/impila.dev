<template>
    <div class="app-shell">
        <a class="skip-link" href="#main-content">{{ $t("appShell.skipToContent") }}</a>
        <TopBar :nav-open="navOpen" @open-nav="navOpen = true" />
        <div v-if="!connection.connected" class="conn-banner" role="status">
            <Icon name="alert" :size="14" />
            <span>{{ $t("Lost connection to the socket server. Reconnecting...") }}</span>
        </div>
        <div class="shell-body">
            <SidebarNav :open="navOpen" @close="navOpen = false" />
            <div v-if="navOpen" class="nav-scrim" aria-hidden="true" @click="navOpen = false"></div>
            <main id="main-content" class="shell-main" tabindex="-1">
                <RouterView />
            </main>
        </div>
    </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { RouterView, useRoute } from "vue-router";
import Icon from "../ui/Icon.vue";
import SidebarNav from "./SidebarNav.vue";
import TopBar from "./TopBar.vue";
import { connection } from "../../lib/socket";

const route = useRoute();
const navOpen = ref(false);
let previousOverflow = "";

function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && navOpen.value) {
        navOpen.value = false;
    }
}

function isMobileViewport(): boolean {
    return window.matchMedia("(max-width: 900px)").matches;
}

watch(
    () => route.fullPath,
    () => {
        navOpen.value = false;
    },
);

watch(navOpen, (open) => {
    if (open && isMobileViewport()) {
        previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return;
    }
    document.body.style.overflow = previousOverflow;
});

onMounted(() => {
    window.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
    window.removeEventListener("keydown", onKeydown);
    document.body.style.overflow = previousOverflow;
});
</script>

<style scoped>
.app-shell {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
}

.shell-body {
    display: flex;
    flex: 1;
    min-height: 0;
}

.shell-main {
    flex: 1;
    min-width: 0;
    outline: none;
}

.nav-scrim {
    display: none;
}

.conn-banner {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    font-weight: 500;
    text-align: center;
}

.skip-link {
    position: absolute;
    top: -48px;
    left: 12px;
    z-index: 200;
    padding: 7px 10px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--surface);
    color: var(--ink);
    transition: top 0.16s ease;
}

.skip-link:focus {
    top: 8px;
}

@media (max-width: 900px) {
    .nav-scrim {
        display: block;
        position: fixed;
        inset: 0;
        z-index: 95;
        background: var(--backdrop);
    }
}
</style>
