<template>
    <transition ref="tableContainer" name="slide-fade" appear>
        <div v-if="$route.name === 'DashboardHome'">
            <h1 class="mb-3 text-lg font-semibold">
                {{ $t("home") }}
            </h1>

            <div class="home-grid">
                <!-- Left -->
                <div class="min-w-0">
                    <!-- Stats -->
                    <div class="card text-center mb-4">
                        <div class="flex flex-wrap">
                            <div class="min-w-0 flex-1">
                                <h3>{{ $t("active") }}</h3>
                                <span class="num active">{{ activeNum }}</span>
                            </div>
                            <div class="min-w-0 flex-1">
                                <h3>{{ $t("exited") }}</h3>
                                <span class="num exited">{{ exitedNum }}</span>
                            </div>
                            <div class="min-w-0 flex-1">
                                <h3>{{ $t("inactive") }}</h3>
                                <span class="num inactive">{{ inactiveNum }}</span>
                            </div>
                        </div>
                    </div>

                    <!-- Host resources (docker stats, local endpoint) -->
                    <div class="res-card">
                        <div class="res-title">{{ $t("resources.title") }}</div>

                        <div class="res-row">
                            <div class="res-head">
                                <span>{{ $t("resources.cpu") }}</span>
                                <span class="res-val">{{ cpuText }}</span>
                            </div>
                            <div class="res-bar">
                                <div class="res-fill" :style="{ width: cpuWidth }"></div>
                            </div>
                        </div>

                        <div class="res-row">
                            <div class="res-head">
                                <span>{{ $t("resources.memory") }}</span>
                                <span class="res-val">{{ memText }}</span>
                            </div>
                            <div class="res-bar">
                                <div class="res-fill" :style="{ width: memWidth }"></div>
                            </div>
                        </div>

                        <div class="res-head">
                            <span>{{ $t("resources.containers") }}</span>
                            <span class="res-val">{{ hostStats.containerCount }}</span>
                        </div>
                    </div>
                </div>
                <!-- Right -->
                <div class="min-w-0">
                    <!-- Agent List -->
                    <div class="card">
                        <h4 class="mb-3">{{ $tc("dockgeAgent", 2) }} <span class="chip beta-chip">beta</span></h4>

                        <div v-for="(agentItem, endpoint) in $root.agentList" :key="endpoint" class="mb-3 agent">
                            <!-- Agent Status -->
                            <template v-if="$root.agentStatusList[endpoint]">
                                <span v-if="$root.agentStatusList[endpoint] === 'online'" class="chip agent-chip online me-2">{{ $t("agentOnline") }}</span>
                                <span v-else-if="$root.agentStatusList[endpoint] === 'offline'" class="chip agent-chip offline me-2">{{ $t("agentOffline") }}</span>
                                <span v-else class="chip agent-chip neutral me-2">{{ $t($root.agentStatusList[endpoint]) }}</span>
                            </template>

                            <!-- Agent Display Name -->
                            <template v-if="$root.agentStatusList[endpoint]">
                                <span v-if="endpoint === '' && agentItem.name === ''" class="chip agent-chip neutral me-2">Current</span>
                                <span v-else-if="agentItem.name === ''" :href="agentItem.url" class="me-2">{{ endpoint }}</span>
                                <span v-else :href="agentItem.url" class="me-2">{{ agentItem.name }}</span>
                            </template>

                            <!-- Edit Name  -->
                            <font-awesome-icon v-if="agentItem.name !== ''" icon="pen-to-square" @click="showEditAgentNameDialog[agentItem.name] = !showEditAgentNameDialog[agentItem.Name]" />

                            <!-- Edit Dialog -->
                            <DModal v-model="showEditAgentNameDialog[agentItem.name]" :title="$t('Update Name')">
                                <label for="updatedName" class="field-label">Current value: {{ agentItem.name }}</label>
                                <input id="updatedName" v-model="agentItem.updatedName" type="text" class="input">
                                <template #footer>
                                    <button type="button" class="btn action-btn is-primary" @click="updateName(agentItem.url, agentItem.updatedName); showEditAgentNameDialog[agentItem.name] = false">{{ $t("Update Name") }}</button>
                                    <button type="button" class="btn action-btn" @click="showEditAgentNameDialog[agentItem.name] = false">{{ $t("cancel") }}</button>
                                </template>
                            </DModal>

                            <!-- Remove Button -->
                            <font-awesome-icon v-if="endpoint !== ''" class="ms-2 remove-agent" icon="trash" @click="showRemoveAgentDialog[agentItem.url] = !showRemoveAgentDialog[agentItem.url]" />

                            <!-- Remove Agent Dialog -->
                            <DModal v-model="showRemoveAgentDialog[agentItem.url]" :title="$t('removeAgent')">
                                <p>{{ agentItem.url }}</p>
                                {{ $t("removeAgentMsg") }}
                                <template #footer>
                                    <button type="button" class="btn action-btn is-danger" @click="removeAgent(agentItem.url); showRemoveAgentDialog[agentItem.url] = false">{{ $t("removeAgent") }}</button>
                                    <button type="button" class="btn action-btn" @click="showRemoveAgentDialog[agentItem.url] = false">{{ $t("cancel") }}</button>
                                </template>
                            </DModal>
                        </div>

                        <button v-if="!showAgentForm" class="btn action-btn" @click="showAgentForm = !showAgentForm">{{ $t("addAgent") }}</button>

                        <!-- Add Agent Form -->
                        <form v-if="showAgentForm" @submit.prevent="addAgent">
                            <div class="mb-3">
                                <label for="url" class="field-label">{{ $t("dockgeURL") }}</label>
                                <input id="url" v-model="agent.url" type="url" class="input" required placeholder="http://">
                            </div>

                            <div class="mb-3">
                                <label for="username" class="field-label">{{ $t("Username") }}</label>
                                <input id="username" v-model="agent.username" type="text" class="input" required>
                            </div>

                            <div class="mb-3">
                                <label for="password" class="field-label">{{ $t("Password") }}</label>
                                <input id="password" v-model="agent.password" type="password" class="input" required autocomplete="new-password">
                            </div>

                            <div class="mb-3">
                                <label for="name" class="field-label">{{ $t("Friendly Name") }}</label>
                                <input id="name" v-model="agent.name" type="text" class="input" optional>
                            </div>

                            <button type="submit" class="btn action-btn is-primary" :disabled="connectingAgent">
                                <template v-if="connectingAgent">{{ $t("connecting") }}</template>
                                <template v-else>{{ $t("connect") }}</template>
                            </button>
                        </form>
                    </div>
                </div>
            </div>
        </div>
    </transition>
    <router-view ref="child" />
</template>

<script>
import { statusNameShort } from "../../../common/util-common";
import { aggregateDockerStats, formatBytes } from "../util-hoststats";

/** Poll handle for the host stats card; module-level so it stays non-reactive. */
let hostStatsTimer = null;

export default {
    components: {

    },
    props: {
        calculatedHeight: {
            type: Number,
            default: 0
        }
    },
    data() {
        return {
            page: 1,
            perPage: 25,
            initialPerPage: 25,
            paginationConfig: {
                hideCount: true,
                chunksNavigation: "scroll",
            },
            importantHeartBeatListLength: 0,
            displayedRecords: [],
            hostStats: { cpuPercent: 0,
                memUsedBytes: 0,
                memLimitBytes: 0,
                containerCount: 0 },
            showAgentForm: false,
            showRemoveAgentDialog: {},
            showEditAgentNameDialog: {},
            connectingAgent: false,
            agent: {
                url: "http://",
                username: "",
                password: "",
                name: "",
                updatedName: "",
            }
        };
    },

    computed: {
        activeNum() {
            return this.getStatusNum("active");
        },
        inactiveNum() {
            return this.getStatusNum("inactive");
        },
        exitedNum() {
            return this.getStatusNum("exited");
        },
        cpuText() {
            return this.hostStats.cpuPercent.toFixed(1) + "%";
        },
        memText() {
            if (this.hostStats.memLimitBytes <= 0) {
                return this.$t("notAvailableShort");
            }
            return formatBytes(this.hostStats.memUsedBytes) + " / " + formatBytes(this.hostStats.memLimitBytes);
        },
        cpuWidth() {
            return Math.min(100, this.hostStats.cpuPercent) + "%";
        },
        memWidth() {
            if (this.hostStats.memLimitBytes <= 0) {
                return "0%";
            }
            return Math.min(100, this.hostStats.memUsedBytes / this.hostStats.memLimitBytes * 100) + "%";
        },
    },

    watch: {
        perPage() {
            this.$nextTick(() => {
                this.getImportantHeartbeatListPaged();
            });
        },

        page() {
            this.getImportantHeartbeatListPaged();
        },
    },

    mounted() {
        this.initialPerPage = this.perPage;

        window.addEventListener("resize", this.updatePerPage);
        this.updatePerPage();

        this.refreshHostStats();
        hostStatsTimer = setInterval(() => this.refreshHostStats(), 5000);
    },

    beforeUnmount() {
        window.removeEventListener("resize", this.updatePerPage);

        if (hostStatsTimer !== null) {
            clearInterval(hostStatsTimer);
            hostStatsTimer = null;
        }
    },

    methods: {

        addAgent() {
            this.connectingAgent = true;
            this.$root.getSocket().emit("addAgent", this.agent, (res) => {
                this.$root.toastRes(res);

                if (res.ok) {
                    this.showAgentForm = false;
                    this.agent = {
                        url: "http://",
                        username: "",
                        password: "",
                    };
                }

                this.connectingAgent = false;
            });
        },

        removeAgent(url) {
            this.$root.getSocket().emit("removeAgent", url, (res) => {
                if (res.ok) {
                    this.$root.toastRes(res);

                    let urlObj = new URL(url);
                    let endpoint = urlObj.host;

                    // Remove the stack list and status list of the removed agent
                    delete this.$root.allAgentStackList[endpoint];
                }
            });
        },

        updateName(url, updatedName) {
            this.$root.getSocket().emit("updateAgent", url, updatedName, (res) => {
                this.$root.toastRes(res);

                if (res.ok) {
                    this.showAgentForm = false;
                    this.agent = {
                        updatedName: "",
                    };
                }
            });
        },

        getStatusNum(statusName) {
            let num = 0;

            for (let stackName in this.$root.completeStackList) {
                const stack = this.$root.completeStackList[stackName];
                if (statusNameShort(stack.status) === statusName) {
                    num += 1;
                }
            }
            return num;
        },

        refreshHostStats() {
            this.$root.emitAgent("", "dockerStats", (res) => {
                if (res.ok && res.dockerStats) {
                    this.hostStats = aggregateDockerStats(res.dockerStats);
                }
            });
        },

        /**
         * Updates the displayed records when a new important heartbeat arrives.
         * @param {object} heartbeat - The heartbeat object received.
         * @returns {void}
         */
        onNewImportantHeartbeat(heartbeat) {
            if (this.page === 1) {
                this.displayedRecords.unshift(heartbeat);
                if (this.displayedRecords.length > this.perPage) {
                    this.displayedRecords.pop();
                }
                this.importantHeartBeatListLength += 1;
            }
        },

        /**
         * Retrieves the length of the important heartbeat list for all monitors.
         * @returns {void}
         */
        getImportantHeartbeatListLength() {
            this.$root.getSocket().emit("monitorImportantHeartbeatListCount", null, (res) => {
                if (res.ok) {
                    this.importantHeartBeatListLength = res.count;
                    this.getImportantHeartbeatListPaged();
                }
            });
        },

        /**
         * Retrieves the important heartbeat list for the current page.
         * @returns {void}
         */
        getImportantHeartbeatListPaged() {
            const offset = (this.page - 1) * this.perPage;
            this.$root.getSocket().emit("monitorImportantHeartbeatListPaged", null, offset, this.perPage, (res) => {
                if (res.ok) {
                    this.displayedRecords = res.data;
                }
            });
        },

        /**
         * Updates the number of items shown per page based on the available height.
         * @returns {void}
         */
        updatePerPage() {
            const tableContainer = this.$refs.tableContainer;
            const tableContainerHeight = tableContainer.offsetHeight;
            const availableHeight = window.innerHeight - tableContainerHeight;
            const additionalPerPage = Math.floor(availableHeight / 58);

            if (additionalPerPage > 0) {
                this.perPage = Math.max(this.initialPerPage, this.perPage + additionalPerPage);
            } else {
                this.perPage = this.initialPerPage;
            }

        },
    }
};
</script>

<style lang="scss" scoped>
@import "../styles/vars";

.num {
    font-size: 30px;

    font-weight: bold;
    display: block;

    &.active {
        color: $primary;
    }

    &.exited {
        color: $danger;
    }
}

table {
    font-size: 14px;

    tr {
        transition: all ease-in-out 0.2ms;
    }

    @media (max-width: 550px) {
        table-layout: fixed;
        overflow-wrap: break-word;
    }
}

/* Host resources card (P4): token surfaces, rem sizing, mono values */
.res-card {
    background-color: var(--color-surface);
    border: 1px solid var(--color-line); /* hairline: 1 device pixel */
    border-radius: var(--radius-card);
    padding: 1rem;
    margin-bottom: 1.5rem;
    font-size: 0.8125rem;
    color: var(--color-ink-muted);
}

.res-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-ink);
    margin-bottom: 0.75rem;
}

.res-row {
    margin-bottom: 0.75rem;
}

.res-head {
    display: flex;
    justify-content: space-between;
    margin-bottom: 0.25rem;
}

.res-val {
    font-family: var(--font-mono);
    color: var(--color-ink);
}

.res-bar {
    height: 0.375rem;
    border-radius: var(--radius-pill); /* intentional pill */
    background-color: var(--color-field);
    overflow: hidden;
}

.res-fill {
    height: 100%;
    width: 0;
    background-color: var(--color-accent);
    border-radius: var(--radius-pill);
    transition: width 0.4s ease;
}

.remove-agent {
    cursor: pointer;
    color: rgba(255, 255, 255, 0.3);
}

.agent {
    a {
        text-decoration: none;
    }
}

/* 7/5 split like the old col-md grid, ours now */
.home-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.25rem;
}

@media (min-width: 768px) {
    .home-grid {
        grid-template-columns: 7fr 5fr;
    }
}

.beta-chip {
    background: var(--color-warn);
    color: #291a02;
    font-size: 0.75rem;
    vertical-align: 0.125rem;
}

.agent-chip.online {
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
}

.agent-chip.offline {
    background: rgba(244, 63, 94, 0.15);
    color: #fda4af;
}

.agent-chip.neutral {
    background: var(--color-raised);
    color: var(--color-ink-muted);
}
</style>
