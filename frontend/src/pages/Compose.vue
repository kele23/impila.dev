<template>
    <transition name="slide-fade" appear>
        <div>
            <div class="stack-head mb-3">
                <h1 v-if="isAdd" class="mb-0 text-lg font-semibold">{{ $t("compose") }}</h1>
                <h1 v-else class="mb-0 text-lg font-semibold flex items-center gap-2">
                    <Uptime :stack="globalStack" :pill="true" /> {{ stack.name }}
                    <span v-if="$root.agentCount > 1 && endpoint !== ''" class="agent-name">
                        ({{ endpointDisplay }})
                    </span>
                </h1>

                <div v-if="stack.isManagedByDockge" class="stack-actions">
                    <button class="action-btn is-primary" :disabled="processing" @click="deployStack()">
                        <font-awesome-icon icon="rocket" class="me-1" />
                        {{ $t("deployStack") }}
                    </button>

                    <DDropdown align="right" variant="is-sm is-icon" icon="wrench" :disabled="processing">
                        <template #default="{ close }">
                            <button
                                type="button"
                                class="menu-item"
                                :title="$t('deployStackBuildHint')"
                                @click="close(); deployStack(true)"
                            >
                                {{ $t("deployStackBuild") }}
                            </button>
                        </template>
                    </DDropdown>

                    <!-- Stop the compose operation that is currently running
                         (deploy, deploy --build, start, update, ...). Ctrl-C in
                         the terminal below does the same thing. -->
                    <button
                        v-if="operationRunning"
                        class="action-btn is-danger"
                        :disabled="stopping"
                        :title="$t('stopOperationHint')"
                        @click="stopOperation"
                    >
                        <font-awesome-icon icon="stop" class="me-1" />
                        {{ $t("stopOperation") }}
                    </button>

                    <button v-if="isEditMode" class="action-btn" :disabled="processing" @click="saveStack">
                        <font-awesome-icon icon="save" class="me-1" />
                        {{ $t("saveStackDraft") }}
                    </button>

                    <button v-if="isEditMode" class="action-btn" :disabled="processing" @click="formatNow">
                        <font-awesome-icon icon="magic" class="me-1" />
                        {{ $t("composeDiff.format") }}
                    </button>

                    <router-link v-if="!isAdd && !stack.endpoint" class="action-btn" :to="explorerUrl">
                        <font-awesome-icon icon="folder-tree" class="me-1" />
                        {{ $t("explorer.files") }}
                    </router-link>

                    <button v-if="!isEditMode && !active" class="action-btn is-primary" :disabled="processing" @click="startStack">
                        <font-awesome-icon icon="play" class="me-1" />
                        {{ $t("startStack") }}
                    </button>

                    <button v-if="!isEditMode && active" class="action-btn" :disabled="processing" @click="restartStack">
                        <font-awesome-icon icon="rotate" class="me-1" />
                        {{ $t("restartStack") }}
                    </button>

                    <button v-if="!isEditMode" class="action-btn" :disabled="processing" @click="updateStack">
                        <font-awesome-icon icon="cloud-arrow-down" class="me-1" />
                        {{ $t("updateStack") }}
                    </button>

                    <button v-if="!isEditMode && active" class="action-btn" :disabled="processing" @click="stopStack">
                        <font-awesome-icon icon="stop" class="me-1" />
                        {{ $t("stopStack") }}
                    </button>

                    <DDropdown align="right" variant="is-sm is-icon">
                        <template #default="{ close }">
                            <button type="button" class="menu-item" @click="close(); downStack()">
                                <font-awesome-icon icon="stop" />
                                {{ $t("downStack") }}
                            </button>
                        </template>
                    </DDropdown>

                    <button v-if="isEditMode && !isAdd" class="action-btn" :disabled="processing" @click="discardStack">{{ $t("discardStack") }}</button>

                    <button v-if="!isEditMode" class="action-btn is-danger" :disabled="processing" @click="$refs.confirmDelete.show()">
                        <font-awesome-icon icon="trash" class="me-1" />
                        {{ $t("deleteStack") }}
                    </button>
                </div>
            </div>

            <!-- URLs -->
            <div v-if="urls.length > 0" class="mb-3">
                <a v-for="(urlItem, index) in urls" :key="index" target="_blank" :href="urlItem.url">
                    <span class="url-chip">{{ urlItem.display }}</span>
                </a>
            </div>

            <!-- Progress Terminal: the compose operation runs as a real
                 terminal, so its output stays readable and Ctrl-C interrupts it -->
            <transition name="slide-fade" appear>
                <div v-show="showProgressTerminal || operationRunning" class="mb-3">
                    <div v-if="operationCommand" class="terminal-header">
                        <code class="terminal-command">
                            <span class="terminal-prompt">$</span> {{ operationCommand }}
                        </code>
                        <span class="terminal-hint">
                            {{ operationRunning ? $t("terminalStopHint") : "" }}
                        </span>
                    </div>
                    <Terminal
                        ref="progressTerminal"
                        class="terminal"
                        mode="stackOps"
                        :name="terminalName"
                        :endpoint="endpoint"
                        :rows="progressTerminalRows"
                        @has-data="showProgressTerminal = true; submitted = true;"
                    ></Terminal>
                </div>
            </transition>

            <div v-if="stack.isManagedByDockge" class="compose-grid">
                <div class="min-w-0">
                    <!-- General -->
                    <div v-if="isAdd">
                        <h4 class="mb-3">{{ $t("general") }}</h4>
                        <div class="card mb-3">
                            <!-- Stack Name -->
                            <div>
                                <label for="name" class="field-label">{{ $t("stackName") }}</label>
                                <input id="name" v-model="stack.name" type="text" class="input" required @blur="stackNameToLowercase">
                                <div class="form-text">{{ $t("Lowercase only") }}</div>
                            </div>

                            <!-- Endpoint -->
                            <div class="mt-3">
                                <label for="name" class="field-label">{{ $t("dockgeAgent") }}</label>
                                <select v-model="stack.endpoint" class="select">
                                    <option v-for="(agent, agentEndpoint) in $root.agentList" :key="agentEndpoint" :value="agentEndpoint" :disabled="$root.agentStatusList[agentEndpoint] != 'online'">
                                        ({{ $root.agentStatusList[agentEndpoint] }}) {{ (agent.name !== '') ? agent.name : agent.url || $t("Current") }}
                                    </option>
                                </select>
                            </div>
                        </div>
                    </div>

                    <!-- Parse/validation errors for the generated compose file -->
                    <div v-if="yamlError" class="mb-3 text-err">{{ yamlError }}</div>

                    <!-- Containers -->
                    <h4 class="mb-3">{{ $tc("container", 2) }}</h4>

                    <div v-if="isEditMode" class="mb-3 flex gap-2">
                        <input
                            v-model="newContainerName"
                            :placeholder="$t(`New Container Name...`)"
                            class="input"
                            @keyup.enter="addContainer"
                        />
                        <button class="action-btn is-primary" @click="addContainer">
                            {{ $t("addContainer") }}
                        </button>
                    </div>

                    <div ref="containerList" class="svc-grid">
                        <Container
                            v-for="(service, name) in jsonConfig.services"
                            :key="name"
                            :name="name"
                            :is-edit-mode="isEditMode"
                            :first="name === Object.keys(jsonConfig.services)[0]"
                            :serviceStatus="serviceStatusList[name]"
                            :dockerStats="dockerStats"
                            @start-service="startService"
                            @stop-service="stopService"
                            @restart-service="restartService"
                        />
                    </div>

                    <button v-if="false && isEditMode && jsonConfig.services && Object.keys(jsonConfig.services).length > 0" class="btn btn-normal mb-3" @click="addContainer">{{ $t("addContainer") }}</button>

                    <!-- General -->
                    <div v-if="isEditMode">
                        <h4 class="mb-3">{{ $t("extra") }}</h4>
                        <div class="card mb-3">
                            <!-- URLs -->
                            <div class="mb-4">
                                <label class="field-label">
                                    {{ $tc("url", 2) }}
                                </label>
                                <ArrayInput name="urls" :display-name="$t('url')" placeholder="https://" object-type="x-dockge" />
                            </div>
                        </div>
                    </div>

                    <!-- Combined Terminal Output -->
                    <div v-show="!isEditMode">
                        <h4 class="mb-3">{{ $t("terminal") }}</h4>
                        <Terminal
                            ref="combinedTerminal"
                            class="mb-3 terminal"
                            :name="combinedTerminalName"
                            :endpoint="endpoint"
                            :rows="combinedTerminalRows"
                            :cols="combinedTerminalCols"
                            style="height: 315px;"
                        ></Terminal>
                    </div>
                </div>
            </div>

            <div v-if="!stack.isManagedByDockge && !processing">
                {{ $t("stackNotManagedByDockgeMsg") }}
            </div>

            <!-- Delete Dialog -->
            <Confirm ref="confirmDelete" btn-style="is-danger" :yes-text="$t('deleteStack')" :no-text="$t('cancel')" @yes="deleteDialog">
                {{ $t("deleteStackMsg") }}
            </Confirm>

            <!-- Deploy diff preview (P3 step 4) -->
            <ComposeDiffModal
                v-if="showDiffBeforeDeploy"
                :original="diffOriginal"
                :modified="diffModified"
                @cancel="cancelDeployDiff"
                @confirm="confirmDeployDiff"
            />
        </div>
    </transition>
</template>

<script>
import ComposeDiffModal from "../components/ComposeDiffModal.vue";
import { parseDocument, Document } from "yaml";

import { FontAwesomeIcon } from "@fortawesome/vue-fontawesome";
import {
    COMBINED_TERMINAL_COLS,
    COMBINED_TERMINAL_ROWS,
    copyYAMLComments, envsubstYAML,
    getCombinedTerminalName,
    getComposeTerminalName,
    PROGRESS_TERMINAL_ROWS,
    RUNNING
} from "../../../common/util-common";
import Confirm from "../components/Confirm.vue";
import DDropdown from "../components/DDropdown.vue";
import dotenv from "dotenv";

const template = `
services:
  nginx:
    image: nginx:latest
    restart: unless-stopped
    ports:
      - "8080:80"
`;
const envDefault = "# VARIABLE=value #comment";

let yamlErrorTimeout = null;

let serviceStatusTimeout = null;
let dockerStatsTimeout = null;

export default {
    components: {
        ComposeDiffModal,
        FontAwesomeIcon,
        Confirm,
        DDropdown,
    },
    beforeRouteUpdate(to, from, next) {
        this.exitConfirm(next);
    },
    beforeRouteLeave(to, from, next) {
        this.exitConfirm(next);
    },
    yamlDoc: null,  // For keeping the yaml comments
    operationWatchInterval: null,  // Polls the running compose command
    data() {
        return {
            jsonConfig: {},
            envsubstJSONConfig: {},
            yamlError: "",
            processing: true,
            showProgressTerminal: false,
            progressTerminalRows: PROGRESS_TERMINAL_ROWS,
            combinedTerminalRows: COMBINED_TERMINAL_ROWS,
            combinedTerminalCols: COMBINED_TERMINAL_COLS,
            stack: {

            },
            serviceStatusList: {},
            dockerStats: {},
            isEditMode: false,
            submitted: false,
            showDiffBeforeDeploy: false,
            deployDiffConfirmed: false,
            pendingBuild: false,
            diffOriginal: "",
            diffModified: "",
            newContainerName: "",
            stopServiceStatusTimeout: false,
            stopDockerStatsTimeout: false,
            // A compose command (deploy/build/start/...) is running for this
            // stack: its terminal is live and can be interrupted.
            operating: false,
            stopping: false,
            // True when this page started the command and holds its callback;
            // false when we merely re-attached to a running one.
            localOperation: false,
            // Consecutive polls that saw no running command. Locally started
            // operations wait for their callback, but not forever.
            emptyPolls: 0,
        };
    },
    computed: {
        endpointDisplay() {
            return this.$root.endpointDisplayFunction(this.endpoint);
        },

        urls() {
            if (!this.envsubstJSONConfig["x-dockge"] || !this.envsubstJSONConfig["x-dockge"].urls || !Array.isArray(this.envsubstJSONConfig["x-dockge"].urls)) {
                return [];
            }

            let urls = [];
            for (const url of this.envsubstJSONConfig["x-dockge"].urls) {
                let display;
                try {
                    let obj = new URL(url);
                    let pathname = obj.pathname;
                    if (pathname === "/") {
                        pathname = "";
                    }
                    display = obj.host + pathname + obj.search;
                } catch (e) {
                    display = url;
                }

                urls.push({
                    display,
                    url,
                });
            }
            return urls;
        },

        isAdd() {
            return this.$route.path === "/compose" && !this.submitted;
        },

        /**
         * Get the stack from the global stack list, because it may contain more real-time data like status
         * @return {*}
         */
        globalStack() {
            return this.$root.completeStackList[this.stack.name + "_" + this.endpoint];
        },

        status() {
            return this.globalStack?.status;
        },

        active() {
            return this.status === RUNNING;
        },

        terminalName() {
            if (!this.stack.name) {
                return "";
            }
            return getComposeTerminalName(this.endpoint, this.stack.name);
        },

        combinedTerminalName() {
            if (!this.stack.name) {
                return "";
            }
            return getCombinedTerminalName(this.endpoint, this.stack.name);
        },

        /** True while a compose command runs, whoever started it. */
        operationRunning() {
            return this.operating || !!this.operationState;
        },

        /** Server-side state of the running command (null when idle). */
        operationState() {
            return this.stack?.operation ?? null;
        },

        /** Command line of the running operation, shown above its terminal. */
        operationCommand() {
            return this.operationState?.command ?? "";
        },

        networks() {
            return this.jsonConfig.networks;
        },

        endpoint() {
            return this.stack.endpoint || this.$route.params.endpoint || "";
        },

        url() {
            if (this.stack.endpoint) {
                return `/compose/${this.stack.name}/${this.stack.endpoint}`;
            } else {
                return `/compose/${this.stack.name}`;
            }
        },

        explorerUrl() {
            return `/stack/${this.stack.name}/explorer`;
        },
    },
    watch: {
        jsonConfig: {
            handler() {
                console.debug("jsonConfig changed");

                let doc = new Document(this.jsonConfig);

                // Stick back the yaml comments
                if (this.yamlDoc) {
                    copyYAMLComments(doc, this.yamlDoc);
                }

                this.stack.composeYAML = doc.toString();
                this.yamlDoc = doc;
            },
            deep: true,
        },

        $route(to, from) {

        }
    },
    mounted() {
        if (this.isAdd) {
            this.processing = false;
            this.isEditMode = true;

            let composeYAML;
            let composeENV;

            if (this.$root.composeTemplate) {
                composeYAML = this.$root.composeTemplate;
                this.$root.composeTemplate = "";
            } else {
                composeYAML = template;
            }
            if (this.$root.envTemplate) {
                composeENV = this.$root.envTemplate;
                this.$root.envTemplate = "";
            } else {
                composeENV = envDefault;
            }

            // Default Values
            this.stack = {
                name: "",
                composeYAML,
                composeENV,
                isManagedByDockge: true,
                endpoint: "",
            };

            this.yamlCodeChange();

        } else {
            this.stack.name = this.$route.params.stackName;
            this.loadStack();
        }

        this.requestServiceStatus();
        this.requestDockerStats();
    },
    unmounted() {

    },
    methods: {
        startServiceStatusTimeout() {
            clearTimeout(serviceStatusTimeout);
            serviceStatusTimeout = setTimeout(async () => {
                this.requestServiceStatus();
            }, 5000);
        },

        startDockerStatsTimeout() {
            clearTimeout(dockerStatsTimeout);
            dockerStatsTimeout = setTimeout(async () => {
                this.requestDockerStats();
            }, 5000);
        },

        requestServiceStatus() {
            // Do not request if it is add mode
            if (this.isAdd) {
                return;
            }

            this.$root.emitAgent(this.endpoint, "serviceStatusList", this.stack.name, (res) => {
                if (res.ok) {
                    this.serviceStatusList = res.serviceStatusList;
                }
                if (!this.stopServiceStatusTimeout) {
                    this.startServiceStatusTimeout();
                }
            });
        },

        requestDockerStats() {
            this.$root.emitAgent(this.endpoint, "dockerStats", (res) => {
                if (res.ok) {
                    this.dockerStats = res.dockerStats;
                }
                if (!this.stopDockerStatsTimeout) {
                    this.startDockerStatsTimeout();
                }
            });
        },

        exitConfirm(next) {
            if (this.isEditMode) {
                if (confirm(this.$t("confirmLeaveStack"))) {
                    this.exitAction();
                    next();
                } else {
                    next(false);
                }
            } else {
                this.exitAction();
                next();
            }
        },

        exitAction() {
            console.log("exitAction");
            this.stopServiceStatusTimeout = true;
            this.stopDockerStatsTimeout = true;
            clearTimeout(serviceStatusTimeout);
            clearTimeout(dockerStatsTimeout);
            this.stopOperationWatch();

            // Leave Combined Terminal
            console.debug("leaveCombinedTerminal", this.endpoint, this.stack.name);
            this.$root.emitAgent(this.endpoint, "leaveCombinedTerminal", this.stack.name, () => {});
        },

        bindTerminal() {
            this.$refs.progressTerminal?.bind(this.endpoint, this.terminalName);
        },

        /** Mark the stack as busy with a compose command. */
        beginOperation() {
            this.operating = true;
            this.stopping = false;
            this.localOperation = true;
            this.emptyPolls = 0;
            this.startOperationWatch();
        },

        /** The compose command exited (or was stopped): unlock the actions. */
        endOperation() {
            this.operating = false;
            this.stopping = false;
            this.localOperation = false;
            this.stopOperationWatch();
        },

        /**
         * Track the operation through the server instead of a single callback:
         * the command outlives a page reload (and the client that started it),
         * so the UI must be able to notice its end and offer Stop either way.
         */
        startOperationWatch() {
            this.stopOperationWatch();
            this.operationWatchInterval = setInterval(() => this.refreshOperationState(), 2000);
        },

        stopOperationWatch() {
            if (this.operationWatchInterval) {
                clearInterval(this.operationWatchInterval);
                this.operationWatchInterval = null;
            }
        },

        refreshOperationState() {
            if (!this.stack.name) {
                return;
            }

            this.$root.emitAgent(this.endpoint, "getStackOperation", this.stack.name, (res) => {
                if (!res || !res.ok) {
                    return;
                }

                this.stack.operation = res.operation;

                if (res.operation) {
                    this.emptyPolls = 0;
                    return;
                }

                // When this page started the command, its own callback closes
                // the operation: an empty poll right after the click only means
                // the server has not spawned the terminal yet. Give up on it
                // after a few polls so a lost callback cannot pin the UI.
                this.emptyPolls++;
                if (!this.localOperation || this.emptyPolls >= 5) {
                    this.processing = false;
                    this.endOperation();
                }
            });
        },

        /** Send SIGINT (then SIGKILL) to the running compose command. */
        stopOperation() {
            this.stopping = true;
            this.$root.emitAgent(this.endpoint, "stopStackOperation", this.stack.name, (res) => {
                this.$root.toastRes(res);

                if (!res.ok) {
                    this.stopping = false;
                }
            });
        },

        loadStack() {
            this.processing = true;
            this.$root.emitAgent(this.endpoint, "getStack", this.stack.name, (res) => {
                if (res.ok) {
                    this.stack = res.stack;
                    this.yamlCodeChange();
                    this.processing = false;
                    this.bindTerminal();

                    if (this.stack.operation) {
                        // A command is still running (started before a reload or
                        // from another client): re-attach and keep it stoppable.
                        this.operating = true;
                        this.localOperation = false;
                        this.processing = true;
                        this.showProgressTerminal = true;
                        this.startOperationWatch();
                    }
                } else {
                    this.$root.toastRes(res);
                }
            });
        },

        /** Fetch the stack again without UI side effects; used before deploying. */
        refreshStack() {
            return new Promise((resolve) => {
                const guard = setTimeout(resolve, 6000);
                this.$root.emitAgent(this.endpoint, "getStack", this.stack.name, (res) => {
                    clearTimeout(guard);
                    if (res && res.ok && res.stack) {
                        this.stack = res.stack;
                        this.yamlCodeChange();
                    }
                    resolve();
                });
            });
        },

        /** Format the current compose text with prettier, best-effort (P3 step 4). */
        async formatDocument() {
            const text = this.stack.composeYAML;
            if (typeof text !== "string" || !text.trim()) {
                return;
            }
            try {
                const { formatComposeText } = await import("../compose/format");
                const res = await formatComposeText(text);
                if (res.ok && res.changed) {
                    this.stack.composeYAML = res.text;
                }
            } catch {
                // Formatter chunk unavailable: keep the document as typed.
            }
        },

        async formatNow() {
            await this.formatDocument();
            this.$root.toastSuccess(this.$t("composeDiff.formatted"));
        },

        /** Read the on-disk compose file for the diff gate; null when not comparable. */
        readDeployedCompose() {
            if (this.isAdd || this.stack.endpoint || !this.stack.name) {
                return Promise.resolve(null);
            }
            const socket = this.$root.getSocket();
            const names = [ "compose.yaml", "docker-compose.yml" ];
            return new Promise((resolve) => {
                const attempt = (i) => {
                    if (i >= names.length) {
                        resolve(null);
                        return;
                    }
                    socket.emit("readStackFile", this.stack.name, names[i], (res) => {
                        if (res && res.ok) {
                            resolve(res.content);
                        } else {
                            attempt(i + 1);
                        }
                    });
                };
                attempt(0);
            });
        },

        cancelDeployDiff() {
            this.showDiffBeforeDeploy = false;
            this.deployDiffConfirmed = false;
            this.pendingBuild = false;
        },

        confirmDeployDiff() {
            this.showDiffBeforeDeploy = false;
            this.deployDiffConfirmed = true;
            this.deployStack(this.pendingBuild);
        },

        async deployStack(build = false) {
            // Remember the requested mode across the diff gate: the modal
            // confirm re-enters deployStack() without arguments.
            this.pendingBuild = build;

            // Format first so the diff shows exactly what will be deployed;
            // then gate non-first deploys behind a diff-vs-disk preview.
            if (!this.deployDiffConfirmed) {
                // The files may have been edited in Files while this page stayed
                // open: refresh the text so a deploy ships the current disk state.
                if (!this.isAdd && !this.stack.endpoint) {
                    await this.refreshStack();
                }
                if (this.isEditMode) {
                    await this.formatDocument();
                }
                const original = await this.readDeployedCompose();
                if (original !== null && original !== this.stack.composeYAML) {
                    this.diffOriginal = original;
                    this.diffModified = this.stack.composeYAML;
                    this.showDiffBeforeDeploy = true;
                    return;
                }
            }
            this.deployDiffConfirmed = false;
            this.processing = true;

            if (!this.jsonConfig.services) {
                this.$root.toastError("No services found in compose.yaml");
                this.processing = false;
                return;
            }

            // Check if services is object
            if (typeof this.jsonConfig.services !== "object") {
                this.$root.toastError("Services must be an object");
                this.processing = false;
                return;
            }

            let serviceNameList = Object.keys(this.jsonConfig.services);

            // Set the stack name if empty, use the first container name
            if (!this.stack.name && serviceNameList.length > 0) {
                let serviceName = serviceNameList[0];
                let service = this.jsonConfig.services[serviceName];

                if (service && service.container_name) {
                    this.stack.name = service.container_name;
                } else {
                    this.stack.name = serviceName;
                }
            }

            this.bindTerminal();
            this.beginOperation();

            const deployWithBuild = this.pendingBuild;
            this.pendingBuild = false;
            this.$root.emitAgent(this.stack.endpoint, "deployStack", this.stack.name, this.stack.composeYAML, this.stack.composeENV, this.isAdd, deployWithBuild, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);

                if (res.ok) {
                    this.isEditMode = false;
                    this.$router.push(this.url);
                }
            });
        },

        async saveStack() {
            await this.formatDocument();
            this.processing = true;

            this.$root.emitAgent(this.stack.endpoint, "saveStack", this.stack.name, this.stack.composeYAML, this.stack.composeENV, this.isAdd, (res) => {
                this.processing = false;
                this.$root.toastRes(res);

                if (res.ok) {
                    this.isEditMode = false;
                    this.$router.push(this.url);
                }
            });
        },

        startStack() {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "startStack", this.stack.name, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);
            });
        },

        stopStack() {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "stopStack", this.stack.name, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);
            });
        },

        downStack() {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "downStack", this.stack.name, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);
            });
        },

        restartStack() {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "restartStack", this.stack.name, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);
            });
        },

        updateStack() {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "updateStack", this.stack.name, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);
            });
        },

        deleteDialog() {
            this.$root.emitAgent(this.endpoint, "deleteStack", this.stack.name, (res) => {
                this.$root.toastRes(res);
                if (res.ok) {
                    this.$router.push("/");
                }
            });
        },

        discardStack() {
            this.loadStack();
            this.isEditMode = false;
        },

        yamlToJSON(yaml) {
            let doc = parseDocument(yaml);
            if (doc.errors.length > 0) {
                throw doc.errors[0];
            }

            const config = doc.toJS() ?? {};

            // Check data types
            // "services" must be an object
            if (!config.services) {
                config.services = {};
            }

            if (Array.isArray(config.services) || typeof config.services !== "object") {
                throw new Error("Services must be an object");
            }

            return {
                config,
                doc,
            };
        },

        yamlCodeChange() {
            try {
                let { config, doc } = this.yamlToJSON(this.stack.composeYAML);

                this.yamlDoc = doc;
                this.jsonConfig = config;

                let env = dotenv.parse(this.stack.composeENV);
                let envYAML = envsubstYAML(this.stack.composeYAML, env);
                this.envsubstJSONConfig = this.yamlToJSON(envYAML).config;

                clearTimeout(yamlErrorTimeout);
                this.yamlError = "";
            } catch (e) {
                clearTimeout(yamlErrorTimeout);

                if (this.yamlError) {
                    this.yamlError = e.message;

                } else {
                    yamlErrorTimeout = setTimeout(() => {
                        this.yamlError = e.message;
                    }, 3000);
                }
            }
        },

        enableEditMode() {
            this.isEditMode = true;
        },

        checkYAML() {

        },

        addContainer() {
            this.checkYAML();

            if (this.jsonConfig.services[this.newContainerName]) {
                this.$root.toastError("Container name already exists");
                return;
            }

            if (!this.newContainerName) {
                this.$root.toastError("Container name cannot be empty");
                return;
            }

            this.jsonConfig.services[this.newContainerName] = {
                restart: "unless-stopped",
            };
            this.newContainerName = "";
            let element = this.$refs.containerList.lastElementChild;
            element.scrollIntoView({
                block: "start",
                behavior: "smooth"
            });
        },

        stackNameToLowercase() {
            this.stack.name = this.stack?.name?.toLowerCase();
        },

        startService(serviceName) {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "startService", this.stack.name, serviceName, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);

                if (res.ok) {
                    this.requestServiceStatus(); // Refresh service status
                }
            });
        },

        stopService(serviceName) {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "stopService", this.stack.name, serviceName, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);

                if (res.ok) {
                    this.requestServiceStatus(); // Refresh service status
                }
            });
        },

        restartService(serviceName) {
            this.processing = true;
            this.beginOperation();

            this.$root.emitAgent(this.endpoint, "restartService", this.stack.name, serviceName, (res) => {
                this.processing = false;
                this.endOperation();
                this.$root.toastRes(res);

                if (res.ok) {
                    this.requestServiceStatus(); // Refresh service status
                }
            });
        },
    }
};
</script>

<style scoped lang="scss">
@import "../styles/vars.scss";

/* Section headings read as panel titles, not marketing h4s */
h4 {
    font-size: 0.9375rem;
    font-weight: 600;
    margin-bottom: 0.75rem;
}

/* Services as compact cards; the terminal keeps the vertical space */
.svc-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(26.875rem, 1fr));
    gap: 0.75rem;
    margin-bottom: 1rem;
}

.stack-head {
    display: flex;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
}

.stack-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
}

.terminal {
    height: 200px;
}

/* Terminal chrome: the command line being run, as in a real shell */
.terminal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    padding: 0.375rem 0.625rem;
    border: 1px solid var(--color-line);
    border-bottom: none;
    border-radius: var(--radius-tab) var(--radius-tab) 0 0;
    background-color: var(--color-raised);
    font-size: 0.75rem;
}

.terminal-command {
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.75rem;
    color: var(--color-ink);
    overflow-wrap: anywhere;
}

.terminal-prompt {
    color: var(--color-accent);
    margin-right: 0.25rem;
}

.terminal-hint {
    color: var(--color-ink-muted);
    font-size: 0.6875rem;
}

/* Single column: compose/.env are edited from the stack explorer (Files) */
.compose-grid {
    display: block;
}

.url-chip {
    display: inline-block;
    margin-right: 0.5rem;
    padding: 0.25em 0.6em;
    font-size: 0.6875rem;
    border: 1px solid var(--color-line);
    border-radius: var(--radius-tab);
    background-color: var(--color-field);
    color: var(--color-ink-muted);
}

.agent-name {
    font-size: 13px;
    color: $dark-font-color3;
}
</style>
