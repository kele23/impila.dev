<template>
    <InvitePage v-if="session.inviteToken && !session.needsSetup" />
    <SetupPage v-else-if="session.needsSetup" />
    <AppShell v-else-if="session.loggedIn" />
    <LoginPage v-else-if="session.allowLoginDialog" />
    <div v-else class="boot-screen">
        <BrandMark :size="40" />
        <BaseSpinner size="md" :label="$t('connecting...')" />
        <p class="boot-text">{{ $t("connecting...") }}</p>
    </div>
    <BaseConfirmHost />
    <BaseToastHost />
    <StepUpModal />
</template>

<script setup lang="ts">
import StepUpModal from "./components/account/StepUpModal.vue";
import AppShell from "./components/layout/AppShell.vue";
import BaseConfirmHost from "./components/ui/BaseConfirmHost.vue";
import BaseSpinner from "./components/ui/BaseSpinner.vue";
import BaseToastHost from "./components/ui/BaseToastHost.vue";
import BrandMark from "./components/ui/BrandMark.vue";
import InvitePage from "./pages/InvitePage.vue";
import LoginPage from "./pages/LoginPage.vue";
import SetupPage from "./pages/SetupPage.vue";
import { initNodes } from "./stores/nodes";
import { initAppInfo } from "./stores/app-info";
import { initSession, session } from "./stores/session";
import { initStacks } from "./stores/stacks";
import { initStepUp } from "./stores/stepUp";

// Register all socket listeners before the session store opens the connection.
initStepUp();
initAppInfo();
initNodes();
initStacks();
initSession();
</script>

<style scoped>
.boot-screen {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    min-height: 100vh;
    min-height: 100dvh;
    padding: 24px;
}

.boot-text {
    color: var(--muted);
    font-size: 12.5px;
}
</style>
