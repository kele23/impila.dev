<template>
    <div :class="classes">
        <div v-if="! $root.socketIO.connected && ! $root.socketIO.firstConnect" class="lost-connection">
            <div class="container-fluid">
                {{ $root.socketIO.connectionErrorMsg }}
                <div v-if="$root.socketIO.showReverseProxyGuide">
                    {{ $t("reverseProxyMsg1") }} <a href="https://github.com/louislam/uptime-kuma/wiki/Reverse-Proxy" target="_blank">{{ $t("reverseProxyMsg2") }}</a>
                </div>
            </div>
        </div>

        <!-- Desktop header -->
        <header v-if="! $root.isMobile" class="d-flex align-items-center flex-wrap px-3 py-2 mb-3 border-bottom">
            <router-link to="/" class="d-flex align-items-center me-md-auto text-decoration-none">
                <object class="bi me-2" width="26" height="26" data="/icon.svg" />
                <span class="title">Dockge</span>
            </router-link>

            <a v-if="hasNewVersion" target="_blank" href="https://github.com/louislam/dockge/releases" class="btn action-btn is-warning me-3">
                <font-awesome-icon icon="arrow-alt-circle-up" /> {{ $t("newUpdate") }}
            </a>

            <ul class="nav nav-pills">
                <li v-if="$root.loggedIn" class="nav-item me-2">
                    <router-link to="/" class="nav-link">
                        <font-awesome-icon icon="home" /> {{ $t("home") }}
                    </router-link>
                </li>

                <li v-if="$root.loggedIn" class="nav-item me-2">
                    <router-link to="/console" class="nav-link">
                        <font-awesome-icon icon="terminal" /> {{ $t("console") }}
                    </router-link>
                </li>

                <li v-if="$root.loggedIn" class="nav-item">
                    <div class="dropdown dropdown-profile-pic">
                        <div class="nav-link" data-bs-toggle="dropdown">
                            <div class="profile-pic">{{ $root.usernameFirstChar }}</div>
                            <font-awesome-icon icon="angle-down" />
                        </div>

                        <!-- Header's Dropdown Menu -->
                        <ul class="dropdown-menu">
                            <!-- Username -->
                            <li>
                                <i18n-t v-if="$root.username != null" tag="span" keypath="signedInDisp" class="dropdown-item-text">
                                    <strong>{{ $root.username }}</strong>
                                </i18n-t>
                                <span v-if="$root.username == null" class="dropdown-item-text">{{ $t("signedInDispDisabled") }}</span>
                            </li>

                            <li><hr class="dropdown-divider"></li>

                            <!-- Functions -->

                            <!--<li>
                                <router-link to="/registry" class="dropdown-item" :class="{ active: $route.path.includes('settings') }">
                                    <font-awesome-icon icon="warehouse" /> {{ $t("registry") }}
                                </router-link>
                            </li>-->

                            <li>
                                <button class="dropdown-item" @click="scanFolder">
                                    <font-awesome-icon icon="arrows-rotate" /> {{ $t("scanFolder") }}
                                </button>
                            </li>

                            <li>
                                <router-link to="/settings/general" class="dropdown-item" :class="{ active: $route.path.includes('settings') }">
                                    <font-awesome-icon icon="cog" /> {{ $t("Settings") }}
                                </router-link>
                            </li>

                            <li>
                                <button class="dropdown-item" @click="$root.logout">
                                    <font-awesome-icon icon="sign-out-alt" />
                                    {{ $t("Logout") }}
                                </button>
                            </li>
                        </ul>
                    </div>
                </li>
            </ul>
        </header>

        <main>
            <div v-if="$root.socketIO.connecting" class="container mt-5">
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
import { compareVersions } from "compare-versions";
import { ALL_ENDPOINTS } from "../../../common/util-common";

export default {

    components: {
        Login,
        CommandOverlay,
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
                { id: "nav:/", label: this.$t("home"), meta: this.$t("palette.go") },
                { id: "nav:/console", label: this.$t("console"), meta: this.$t("palette.go") },
                { id: "nav:/settings/general", label: this.$t("Settings"), meta: this.$t("palette.go") },
                { id: "cmd:scan", label: this.$t("scanFolder"), meta: this.$t("palette.action") },
            ];
            for (const stack of Object.values(this.$root.completeStackList)) {
                items.push({ id: "nav:/compose/" + stack.name, label: stack.name, meta: this.$t("palette.stack") });
                if (!stack.endpoint) {
                    items.push({ id: "nav:/stack/" + stack.name + "/explorer", label: stack.name, meta: this.$t("palette.files") });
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

    watch: {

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

<style lang="scss" scoped>
@import "../styles/vars.scss";

/* VS Code-ish title bar: compact, token-colored, tab-like nav entries */
header {
    background-color: var(--color-surface);
    border-bottom: 1px solid var(--color-line) !important;

    .title {
        font-size: 0.9375rem;
        font-weight: 600;
        color: var(--color-ink);
        letter-spacing: 0.2px;
    }
}

.nav-pills .nav-link {
    border-radius: var(--radius-row);
    color: var(--color-muted);
    font-size: 0.84375rem;
    padding: 0.35rem 0.7rem;
    transition: background-color 0.12s ease, color 0.12s ease;

    &:hover {
        color: var(--color-ink);
        background-color: var(--color-hover);
    }
}

.dark .nav-pills .nav-link.active,
.dark .nav-pills .show > .nav-link,
.nav-pills .nav-link.active,
.nav-pills .show > .nav-link {
    color: var(--color-ink);
    background: var(--color-raised);
    box-shadow: inset 0 -2px 0 var(--color-accent);

    &:hover {
        background: var(--color-raised);
    }
}

.nav-link {
    &.status-page {
        background-color: rgba(255, 255, 255, 0.1);
    }
}

.bottom-nav {
    z-index: 1000;
    position: fixed;
    bottom: 0;
    height: calc(60px + env(safe-area-inset-bottom));
    width: 100%;
    left: 0;
    background-color: #fff;
    box-shadow: 0 15px 47px 0 rgba(0, 0, 0, 0.05), 0 5px 14px 0 rgba(0, 0, 0, 0.05);
    text-align: center;
    white-space: nowrap;
    padding: 0 10px env(safe-area-inset-bottom);

    a {
        text-align: center;
        width: 25%;
        display: inline-block;
        height: 100%;
        padding: 8px 10px 0;
        font-size: 13px;
        color: #c1c1c1;
        overflow: hidden;
        text-decoration: none;

        &.router-link-exact-active, &.active {
            color: $primary;
            font-weight: bold;
        }

        div {
            font-size: 20px;
        }
    }
}

main {
    min-height: calc(100vh - 160px);
}

.title {
    font-weight: bold;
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

// Profile Pic Button with Dropdown
.dropdown-profile-pic {
    user-select: none;

    .nav-link {
        cursor: pointer;
        display: flex;
        gap: 6px;
        align-items: center;
        background-color: var(--color-field);
        border: 1px solid var(--color-line);
        border-radius: var(--radius-row);
        padding: 0.3rem 0.7rem;
        color: var(--color-subtle);

        &:hover {
            background-color: var(--color-hover);
            color: var(--color-ink);
        }
    }

    .dropdown-menu {
        transition: all 0.2s;
        padding-left: 0;
        padding-bottom: 0;
        margin-top: 0.375rem !important;
        border-radius: var(--radius-menu);
        border: 1px solid var(--color-line);
        overflow: hidden;

        background-color: var(--color-surface);
        color: var(--color-ink);

        .dropdown-divider {
            margin: 4px 0;
            border-top: 1px solid var(--color-line);
            background-color: transparent;
            opacity: 1;
        }

        .dropdown-item-text {
            font-size: 0.78125rem;
            color: var(--color-ink-muted);
            padding: 0.4rem 1rem 0.6rem;
        }

        .dropdown-item {
            display: flex;
            align-items: center;
            gap: 8px;
            width: 100%;
            text-align: left;
            padding: 0.55rem 1rem;
            font-size: 0.84375rem;
            color: var(--color-ink);
            background-color: transparent;
            border: 0;

            &:hover,
            &:focus {
                background-color: var(--color-hover);
                color: var(--color-ink);
            }

            &.active {
                background-color: var(--color-raised);
                color: var(--color-accent);
            }
        }
    }

    .profile-pic {
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--color-on-accent);
        background-color: var(--color-accent);
        width: 24px;
        height: 24px;
        margin-right: 5px;
        border-radius: 50rem;
        font-weight: bold;
        font-size: 10px;
    }
}

.dark {
    .bottom-nav {
        background-color: var(--color-surface);
    }
}

.nav {
    margin-right: 8px;
}
</style>
