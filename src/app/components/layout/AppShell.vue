<template>
    <div class="app-shell">
        <a class="skip-link" href="#main-content">{{ $t("appShell.skipToContent") }}</a>
        <TopBar />
        <div v-if="!connection.connected" class="conn-banner" role="status">
            <Icon name="alert" :size="14" />
            <span>{{ $t("Lost connection to the socket server. Reconnecting...") }}</span>
        </div>
        <main id="main-content" class="shell-main" tabindex="-1">
            <RouterView />
        </main>
    </div>
</template>

<script setup lang="ts">
import { RouterView } from "vue-router";
import Icon from "../ui/Icon.vue";
import TopBar from "./TopBar.vue";
import { connection } from "../../lib/socket";
</script>

<style scoped>
.app-shell {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
}

.shell-main {
    flex: 1;
    min-width: 0;
    outline: none;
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
</style>
