<template>
    <div ref="root" class="user-menu-root">
        <button
            type="button"
            class="avatar-btn"
            :aria-label="signedInLabel"
            :title="signedInLabel"
            :aria-expanded="menuOpen ? 'true' : 'false'"
            aria-haspopup="menu"
            @click="menuOpen = !menuOpen"
        >
            <span class="avatar">
                <span v-if="session.username" class="avatar-initials">{{ initial }}</span>
                <Icon v-else name="user" :size="14" />
            </span>
            <span v-if="session.username" class="av-name">{{ session.username }}</span>
            <Icon name="chevron-down" :size="13" class="av-chev" />
        </button>
        <div v-if="menuOpen" class="popover user-popover" role="menu">
            <p class="popover-signed-in">{{ signedInLabel }}</p>
            <div class="menu-divider" aria-hidden="true"></div>
            <p class="popover-title">{{ t("appShell.user.theme") }}</p>
            <div class="theme-options" role="group" :aria-label="t('appShell.theme.label')">
                <button
                    v-for="option in themeOptions"
                    :key="option.mode"
                    type="button"
                    class="menu-item theme-option"
                    :class="{ 'is-active': theme.mode === option.mode }"
                    :aria-pressed="theme.mode === option.mode ? 'true' : 'false'"
                    @click="chooseTheme(option.mode)"
                >
                    <Icon :name="option.icon" :size="14" />
                    <span>{{ t(option.labelKey) }}</span>
                    <Icon v-if="theme.mode === option.mode" name="check" :size="14" class="menu-check" />
                </button>
            </div>
            <div class="menu-divider" aria-hidden="true"></div>
            <RouterLink to="/nodes" class="menu-item nodes-item" role="menuitem" @click="menuOpen = false">
                <Icon name="nodes" :size="15" />
                <span>{{ t("nodes.menu") }}</span>
            </RouterLink>
            <button type="button" class="menu-item security-item" role="menuitem" @click="openSecurity">
                <Icon name="shield" :size="15" />
                <span>{{ t("passkeys.menu") }}</span>
            </button>
            <button v-if="isAdmin" type="button" class="menu-item users-item" role="menuitem" @click="openUsers">
                <Icon name="user" :size="15" />
                <span>{{ t("users.menu") }}</span>
            </button>
            <RouterLink v-if="isAdmin" to="/ops" class="menu-item ops-item" role="menuitem" @click="menuOpen = false">
                <Icon name="activity" :size="15" />
                <span>{{ t("ops.menu") }}</span>
            </RouterLink>
            <RouterLink v-if="isAdmin" to="/gateway" class="menu-item gateway-item" role="menuitem" @click="menuOpen = false">
                <Icon name="link" :size="15" />
                <span>{{ t("gateway.menu") }}</span>
            </RouterLink>
            <button type="button" class="menu-item tokens-item" role="menuitem" @click="openTokens">
                <Icon name="key" :size="15" />
                <span>{{ t("apiTokens.menu") }}</span>
            </button>
            <div class="menu-divider" aria-hidden="true"></div>
            <button type="button" class="menu-item logout-item" role="menuitem" @click="onLogout">
                <Icon name="logout" :size="15" />
                <span>{{ t("Logout") }}</span>
            </button>
        </div>
        <ApiTokensModal :open="tokensOpen" @close="tokensOpen = false" />
        <PasskeyModal :open="securityOpen" @close="securityOpen = false" />
    </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink, useRouter } from "vue-router";
import Icon from "../ui/Icon.vue";
import ApiTokensModal from "../account/ApiTokensModal.vue";
import PasskeyModal from "../account/PasskeyModal.vue";
import { useI18n } from "../../lib/i18n";
import { useDismiss } from "../../lib/dom";
import { initialOf } from "../../lib/format";
import { logout, session } from "../../stores/session";
import { setMode, theme } from "../../stores/theme";
import type { ThemeMode } from "../../stores/theme";

const { t } = useI18n();
const router = useRouter();
const menuOpen = ref(false);
const tokensOpen = ref(false);
const securityOpen = ref(false);
const root = ref<HTMLElement | null>(null);

useDismiss(root, () => {
    menuOpen.value = false;
});

const initial = computed(() => initialOf(session.username, ""));
const isAdmin = computed(() => session.role === "admin");
const signedInLabel = computed(() => {
    if (session.username != null) {
        return t("appShell.user.signedIn", { username: session.username });
    }
    return t("signedInDispDisabled");
});

const themeOptions: { mode: ThemeMode; icon: string; labelKey: string }[] = [
    {
        mode: "dark",
        icon: "moon",
        labelKey: "appShell.theme.dark",
    },
    {
        mode: "light",
        icon: "sun",
        labelKey: "appShell.theme.light",
    },
    {
        mode: "system",
        icon: "monitor",
        labelKey: "appShell.theme.system",
    },
];

function chooseTheme(mode: ThemeMode): void {
    setMode(mode);
    menuOpen.value = false;
}

function openTokens(): void {
    menuOpen.value = false;
    tokensOpen.value = true;
}

function openSecurity(): void {
    menuOpen.value = false;
    securityOpen.value = true;
}

function openUsers(): void {
    menuOpen.value = false;
    void router.push("/users");
}

function onLogout(): void {
    menuOpen.value = false;
    logout();
}
</script>

<style scoped>
.user-menu-root {
    position: relative;
    flex: none;
}

.avatar-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 4px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--ink);
    cursor: pointer;
    transition: background 0.16s ease;
}

.avatar-btn:hover {
    background: var(--raised);
}

.avatar {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--raised);
    color: var(--ink);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.02em;
}

.avatar-initials {
    line-height: 1;
}

.av-name {
    max-width: 120px;
    overflow: hidden;
    color: var(--ink);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.av-chev {
    color: var(--subtle);
}

.popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 90;
    width: 220px;
    padding: 5px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--surface);
    box-shadow: var(--shadow-dropdown);
}

.popover-signed-in {
    padding: 5px 7px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.popover-title {
    padding: 4px 7px 5px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}

.menu-divider {
    height: 1px;
    margin: 4px 0;
    background: var(--line);
}

.theme-options {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 30px;
    padding: 5px 7px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ink);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    transition: background 0.16s ease;
}

.menu-item:hover {
    background: var(--raised);
}

.menu-item.is-active {
    background: var(--accent-soft);
}

.menu-check {
    margin-left: auto;
    color: var(--accent);
}

.logout-item {
    color: var(--err);
}

@media (max-width: 900px) {
    .avatar-btn {
        width: 40px;
        height: 40px;
        justify-content: center;
        gap: 0;
        padding: 0;
    }

    .avatar {
        width: 28px;
        height: 28px;
        font-size: 10.5px;
    }

    .av-name,
    .av-chev {
        display: none;
    }

    .menu-item {
        min-height: 40px;
    }
}
</style>
