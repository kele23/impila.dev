<template>
    <div :class="classes">
        <div v-if="! $root.socketIO.connected && ! $root.socketIO.firstConnect" class="lost-connection">
            <div class="px-3">
                {{ $root.socketIO.connectionErrorMsg }}
                <div v-if="$root.socketIO.showReverseProxyGuide">
                    {{ $t("reverseProxyMsg1") }} <a href="https://github.com/louislam/uptime-kuma/wiki/Reverse-Proxy" target="_blank">{{ $t("reverseProxyMsg2") }}</a>
                </div>
            </div>
        </div>

        <!-- Desktop header -->
        <header v-if="! $root.isMobile" class="app-header">
            <router-link to="/" class="brand">
                <object width="26" height="26" data="/icon.svg" />
                <span class="brand-name">Dockge</span>
            </router-link>

            <a v-if="hasNewVersion" target="_blank" href="https://github.com/louislam/dockge/releases" class="btn action-btn is-warning">
                <font-awesome-icon icon="arrow-alt-circle-up" /> {{ $t("newUpdate") }}
            </a>

            <nav v-if="$root.loggedIn" class="flex items-center gap-1">
                <router-link to="/" class="nav-tab" active-class="" exact-active-class="active">
                    <font-awesome-icon icon="home" /> {{ $t("home") }}
                </router-link>

                <router-link to="/console" class="nav-tab" active-class="" exact-active-class="active">
                    <font-awesome-icon icon="terminal" /> {{ $t("console") }}
                </router-link>

                <DDropdown align="right">
                    <template #label>
                        <span class="profile-pic">{{ $root.usernameFirstChar }}</span>
                    </template>

                    <template #default="{ close }">
                        <div class="px-3 pb-2 pt-1 text-[0.78125rem] text-ink-muted">
                            <i18n-t v-if="$root.username != null" tag="span" keypath="signedInDisp">
                                <strong>{{ $root.username }}</strong>
                            </i18n-t>
                            <span v-if="$root.username == null">{{ $t("signedInDispDisabled") }}</span>
                        </div>

                        <div class="my-1 border-t border-line"></div>

                        <button type="button" class="menu-item" @click="close(); scanFolder()">
                            <font-awesome-icon icon="arrows-rotate" /> {{ $t("scanFolder") }}
                        </button>

                        <router-link to="/settings/general" class="menu-item" :class="{ 'bg-raised text-accent': $route.path.includes('settings') }" @click="close()">
                            <font-awesome-icon icon="cog" /> {{ $t("Settings") }}
                        </router-link>

                        <button type="button" class="menu-item text-err" @click="close(); $root.logout()">
                            <font-awesome-icon icon="sign-out-alt" /> {{ $t("Logout") }}
                        </button>
                    </template>
                </DDropdown>
            </nav>
        </header>

        <main>
            <div v-if="$root.socketIO.connecting" class="mx-auto mt-12 max-w-[60rem] px-4">
                <h4>{{ $t("connecting...") }}</h4>
            </div>

            <router-view v-if="$root.loggedIn" />
            <Login v-if="! $root.loggedIn && $root.allowLoginDialog" />
        </main>

        <CommandOverlay :open="paletteOpen" :items="paletteItems" :placeholder="$t('palette.placeholder')" @select="runPaletteItem" @close="paletteOpen = false" />
    </div>
</template>

<script>
import Login from "../components/Login.vue";
import CommandOverlay from "../components/CommandOverlay.vue";
import DDropdown from "../components/DDropdown.vue";
import { compareVersions } from "compare-versions";
import { ALL_ENDPOINTS } from "../../../common/util-common";

export default {

    components: {
        Login,
        CommandOverlay,
        DDropdown,
    },

    data() {
        return {
            paletteOpen: false,
        };
    },

    computed: {

        // Theme or Mobile
        classes() {
            const classes = {};
            classes[this.$root.theme] = true;
            classes["mobile"] = this.$root.isMobile;
            return classes;
        },

        /** Commands and navigation targets for Ctrl+K. */
        paletteItems() {
            if (!this.$root.loggedIn) {
                return [];
            }
            const items = [
                { id: "nav:/",
                    label: this.$t("home"),
                    meta: this.$t("palette.go") },
                { id: "nav:/console",
                    label: this.$t("console"),
                    meta: this.$t("palette.go") },
                { id: "nav:/settings/general",
                    label: this.$t("Settings"),
                    meta: this.$t("palette.go") },
                { id: "cmd:scan",
                    label: this.$t("scanFolder"),
                    meta: this.$t("palette.action") },
            ];
            for (const stack of Object.values(this.$root.completeStackList)) {
                items.push({ id: "nav:/compose/" + stack.name,
                    label: stack.name,
                    meta: this.$t("palette.stack") });
                if (!stack.endpoint) {
                    items.push({ id: "nav:/stack/" + stack.name + "/explorer",
                        label: stack.name,
                        meta: this.$t("palette.files") });
                }
            }
            return items;
        },

        hasNewVersion() {
            if (this.$root.info.latestVersion && this.$root.info.version) {
                return compareVersions(this.$root.info.latestVersion, this.$root.info.version) >= 1;
            } else {
                return false;
            }
        },

    },

    mounted() {
        document.addEventListener("keydown", this.onGlobalKeydown);
    },

    beforeUnmount() {
        document.removeEventListener("keydown", this.onGlobalKeydown);
    },

    methods: {
        scanFolder() {
            this.$root.emitAgent(ALL_ENDPOINTS, "requestStackList", (res) => {
                this.$root.toastRes(res);
            });
        },
        onGlobalKeydown(event) {
            if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "k") {
                if (!this.$root.loggedIn) {
                    return;
                }
                event.preventDefault();
                this.paletteOpen = !this.paletteOpen;
            }
        },
        runPaletteItem(item) {
            this.paletteOpen = false;
            if (item.id.startsWith("nav:")) {
                this.$router.push(item.id.slice("nav:".length));
            } else if (item.id === "cmd:scan") {
                this.scanFolder();
            }
        },
    },

};
</script>

<style scoped>
/* VS Code-ish title bar: compact, token-colored, tab-like nav entries */
.app-header {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.75rem;
    background-color: var(--color-surface);
    border-bottom: 1px solid var(--color-line);
}

.brand {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-right: auto;
    text-decoration: none;
    color: var(--color-ink);
}

.brand-name {
    font-size: 0.9375rem;
    font-weight: 600;
    letter-spacing: 0.0125rem;
}

.nav-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.35rem 0.7rem;
    font-size: 0.84375rem;
    border-radius: var(--radius-row);
    color: var(--color-ink-muted);
    text-decoration: none;
    transition: background-color 0.12s ease, color 0.12s ease;
}

.nav-tab:hover {
    color: var(--color-ink);
    background-color: var(--color-hover);
}

.nav-tab.active {
    color: var(--color-ink);
    background-color: var(--color-raised);
    box-shadow: inset 0 -2px 0 var(--color-accent);
}

.profile-pic {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: var(--radius-pill); /* intentional pill */
    background-color: var(--color-accent);
    color: var(--color-on-accent);
    font-size: 0.625rem;
    font-weight: 700;
}

main {
    min-height: calc(100vh - 10rem);
}

.lost-connection {
    padding: 0.3125rem 0.75rem;
    font-size: 0.8125rem;
    background-color: var(--color-danger);
    color: #fff;
    position: fixed;
    width: 100%;
    z-index: 99999;
}
</style>
