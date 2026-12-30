<!--
    Lateral navigation: persistent on desktop, off-canvas drawer on mobile.
    Holds the account menu content (theme, identity, navigation, account modals, logout).
-->
<template>
    <aside
        id="app-sidebar"
        ref="asideEl"
        class="sidebar"
        :class="{ 'is-open': open }"
        :inert="inert"
        :aria-label="t('appShell.sidebar.label')"
        tabindex="-1"
    >
        <div class="sb-head">
            <RouterLink to="/" class="sb-brand" :aria-label="t('appShell.brandHome')" @click="emit('close')">
                <BrandLockup :size="20" />
            </RouterLink>
            <BaseIconButton icon="x" :label="t('appShell.sidebar.close')" :size="16" @click="emit('close')" />
        </div>
        <div class="sb-user">
            <span class="avatar" aria-hidden="true">
                <span v-if="session.username">{{ initial }}</span>
                <Icon v-else name="user" :size="14" />
            </span>
            <span class="sb-signed-in">{{ signedInLabel }}</span>
        </div>
        <div class="sb-scroll">
            <nav class="sb-nav" :aria-label="t('appShell.sidebar.navigation')">
                <RouterLink
                    to="/"
                    class="sb-item home-item"
                    :class="{ 'is-active': isActive('/') }"
                    :aria-current="isActive('/') ? 'page' : undefined"
                    @click="emit('close')"
                >
                    <Icon name="home" :size="16" />
                    <span>{{ t("appShell.nav.dashboard") }}</span>
                </RouterLink>
                <RouterLink
                    to="/stacks"
                    class="sb-item stacks-item"
                    :class="{ 'is-active': isActive('/stacks') }"
                    :aria-current="isActive('/stacks') ? 'page' : undefined"
                    @click="emit('close')"
                >
                    <Icon name="layers" :size="16" />
                    <span>{{ t("appShell.nav.stacks") }}</span>
                </RouterLink>
                <RouterLink
                    to="/nodes"
                    class="sb-item nodes-item"
                    :class="{ 'is-active': isActive('/nodes') }"
                    :aria-current="isActive('/nodes') ? 'page' : undefined"
                    @click="emit('close')"
                >
                    <Icon name="nodes" :size="16" />
                    <span>{{ t("nodes.menu") }}</span>
                </RouterLink>
            </nav>
            <div class="sb-divider" aria-hidden="true"></div>
            <p class="sb-title">{{ t("appShell.user.theme") }}</p>
            <div class="theme-options" role="group" :aria-label="t('appShell.theme.label')">
                <button
                    v-for="option in themeOptions"
                    :key="option.mode"
                    type="button"
                    class="sb-item theme-option"
                    :class="{ 'is-active': theme.mode === option.mode }"
                    :aria-pressed="theme.mode === option.mode ? 'true' : 'false'"
                    @click="chooseTheme(option.mode)"
                >
                    <Icon :name="option.icon" :size="15" />
                    <span>{{ t(option.labelKey) }}</span>
                    <Icon v-if="theme.mode === option.mode" name="check" :size="14" class="menu-check" />
                </button>
            </div>
            <div class="sb-divider" aria-hidden="true"></div>
            <p class="sb-title">{{ t("appShell.sidebar.account") }}</p>
            <nav class="sb-nav" :aria-label="t('appShell.sidebar.account')">
                <button type="button" class="sb-item security-item" @click="openSecurity">
                    <Icon name="shield" :size="16" />
                    <span>{{ t("passkeys.menu") }}</span>
                </button>
                <button type="button" class="sb-item tokens-item" @click="openTokens">
                    <Icon name="key" :size="16" />
                    <span>{{ t("apiTokens.menu") }}</span>
                </button>
            </nav>
            <template v-if="isAdmin">
                <div class="sb-divider" aria-hidden="true"></div>
                <p class="sb-title">{{ t("appShell.sidebar.admin") }}</p>
                <nav class="sb-nav" :aria-label="t('appShell.sidebar.admin')">
                    <RouterLink
                        to="/users"
                        class="sb-item users-item"
                        :class="{ 'is-active': isActive('/users') }"
                        :aria-current="isActive('/users') ? 'page' : undefined"
                        @click="emit('close')"
                    >
                        <Icon name="user" :size="16" />
                        <span>{{ t("users.menu") }}</span>
                    </RouterLink>
                    <RouterLink
                        to="/ops"
                        class="sb-item ops-item"
                        :class="{ 'is-active': isActive('/ops') }"
                        :aria-current="isActive('/ops') ? 'page' : undefined"
                        @click="emit('close')"
                    >
                        <Icon name="activity" :size="16" />
                        <span>{{ t("ops.menu") }}</span>
                    </RouterLink>
                    <RouterLink
                        to="/gateway"
                        class="sb-item gateway-item"
                        :class="{ 'is-active': isActive('/gateway') }"
                        :aria-current="isActive('/gateway') ? 'page' : undefined"
                        @click="emit('close')"
                    >
                        <Icon name="link" :size="16" />
                        <span>{{ t("gateway.menu") }}</span>
                    </RouterLink>
                </nav>
            </template>
        </div>
        <div class="sb-foot">
            <button type="button" class="sb-item logout-item" @click="onLogout">
                <Icon name="logout" :size="16" />
                <span>{{ t("Logout") }}</span>
            </button>
        </div>
    </aside>
    <ApiTokensModal :open="tokensOpen" @close="tokensOpen = false" />
    <PasskeyModal :open="securityOpen" @close="securityOpen = false" />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { RouterLink, useRoute } from "vue-router";
import ApiTokensModal from "../account/ApiTokensModal.vue";
import PasskeyModal from "../account/PasskeyModal.vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import BrandLockup from "../ui/BrandLockup.vue";
import Icon from "../ui/Icon.vue";
import { initialOf } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { logout, session } from "../../stores/session";
import { setMode, theme } from "../../stores/theme";
import type { ThemeMode } from "../../stores/theme";

const props = withDefaults(defineProps<{ open?: boolean }>(), {
    open: false,
});
const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18n();
const route = useRoute();
const asideEl = ref<HTMLElement | null>(null);
const tokensOpen = ref(false);
const securityOpen = ref(false);
const isMobile = ref(false);

let media: MediaQueryList | null = null;
const onMediaChange = (event: MediaQueryListEvent): void => {
    isMobile.value = event.matches;
};

onMounted(() => {
    media = window.matchMedia("(max-width: 900px)");
    isMobile.value = media.matches;
    media.addEventListener("change", onMediaChange);
});

onBeforeUnmount(() => {
    media?.removeEventListener("change", onMediaChange);
});

/** Keep the hidden drawer out of the focus order on mobile. */
const inert = computed(() => isMobile.value && !props.open);

watch(
    () => props.open,
    async (open) => {
        if (open && isMobile.value) {
            await nextTick();
            asideEl.value?.focus();
        }
    },
);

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

function isActive(path: string): boolean {
    if (path === "/") {
        return route.path === "/" || route.path === "";
    }
    if (path === "/nodes") {
        return route.path === "/nodes" || route.path === "/pair";
    }
    return route.path === path || route.path.startsWith(path + "/");
}

function chooseTheme(mode: ThemeMode): void {
    setMode(mode);
    emit("close");
}

function openTokens(): void {
    emit("close");
    tokensOpen.value = true;
}

function openSecurity(): void {
    emit("close");
    securityOpen.value = true;
}

function onLogout(): void {
    emit("close");
    logout();
}
</script>

<style scoped>
.sidebar {
    display: flex;
    flex-direction: column;
    flex: none;
    width: 236px;
    position: sticky;
    top: 44px;
    align-self: flex-start;
    height: calc(100vh - 44px);
    height: calc(100dvh - 44px);
    border-right: 1px solid var(--line);
    background: var(--surface);
    overflow: hidden;
    outline: none;
}

.sb-head {
    display: none;
}

.sb-user {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 13px 14px 11px;
}

.avatar {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--raised);
    color: var(--ink);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.02em;
}

.sb-signed-in {
    min-width: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.35;
    overflow-wrap: anywhere;
}

.sb-scroll {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-height: 0;
    padding: 2px 8px 10px;
    overflow-y: auto;
}

.sb-nav {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.sb-title {
    margin: 0;
    padding: 6px 8px 3px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}

.sb-divider {
    height: 1px;
    margin: 6px 4px;
    background: var(--line);
}

.sb-item {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 32px;
    padding: 6px 8px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 500;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
    transition:
        background 0.16s ease,
        color 0.16s ease;
}

.sb-item:hover {
    background: var(--raised);
}

.sb-item.is-active {
    background: var(--accent-soft);
    color: var(--accent);
}

.sb-item :deep(.icon) {
    flex: none;
    color: var(--muted);
}

.sb-item:hover :deep(.icon),
.sb-item.is-active :deep(.icon) {
    color: currentColor;
}

.theme-options {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.menu-check {
    margin-left: auto;
    color: var(--accent);
}

.sb-foot {
    padding: 8px;
    border-top: 1px solid var(--line);
}

.logout-item {
    color: var(--err);
}

.logout-item:hover {
    background: var(--err-soft);
}

.logout-item :deep(.icon) {
    color: currentColor;
}

@media (max-width: 900px) {
    .sidebar {
        position: fixed;
        top: 0;
        bottom: 0;
        left: 0;
        z-index: 100;
        width: min(280px, 86vw);
        height: auto;
        align-self: auto;
        transform: translateX(-100%);
        visibility: hidden;
        transition:
            transform 0.2s ease,
            visibility 0.2s ease;
        box-shadow: var(--shadow-dropdown);
    }

    .sidebar.is-open {
        transform: translateX(0);
        visibility: visible;
    }

    .sb-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        min-height: 48px;
        padding: 6px 8px 6px 14px;
        border-bottom: 1px solid var(--line);
    }

    .sb-brand {
        display: inline-flex;
        align-items: center;
    }

    .sb-user {
        padding-top: 10px;
    }

    .sb-item {
        min-height: 40px;
        font-size: 13px;
    }
}
</style>
