<template>
    <div>
        <template v-if="settingsLoaded">
            <h5 class="my-4 settings-subheading">{{ $t("consoleSettings.title") }}</h5>

            <div v-if="envDisabled" class="alert alert-secondary py-2">
                {{ $t("consoleSettings.envDisabledHint") }}
            </div>

            <div class="my-3 flex flex-wrap items-center gap-2">
                <input
                    id="console-allow"
                    v-model="settings.consoleAllow"
                    type="checkbox"
                    class="switch-input"
                    :disabled="envDisabled"
                    @change="saveSettings()"
                >
                <label class="text-[0.875rem] text-ink" for="console-allow">{{ $t("consoleSettings.allow") }}</label>
                <div class="form-text">{{ $t("consoleSettings.allowHint") }}</div>
            </div>

            <div class="my-3 flex flex-wrap items-center gap-2">
                <input
                    id="console-audit"
                    v-model="settings.consoleAudit"
                    type="checkbox"
                    class="switch-input"
                    @change="saveSettings()"
                >
                <label class="text-[0.875rem] text-ink" for="console-audit">{{ $t("consoleSettings.audit") }}</label>
                <div class="form-text">{{ $t("consoleSettings.auditHint") }}</div>
            </div>

            <h5 class="my-4 settings-subheading">{{ $t("consoleSettings.logTitle") }}</h5>

            <div v-if="auditError" class="alert alert-danger py-2">{{ auditError }}</div>

            <div class="overflow-x-auto">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>{{ $t("consoleSettings.colWhen") }}</th>
                            <th>{{ $t("consoleSettings.colWho") }}</th>
                            <th>{{ $t("consoleSettings.colEvent") }}</th>
                            <th>{{ $t("consoleSettings.colCommand") }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in auditList" :key="row.id">
                            <td class="text-nowrap">{{ formatTime(row.created) }}</td>
                            <td>{{ row.username || ("#" + row.user_id) }}</td>
                            <td>
                                <span class="chip audit-chip">{{ eventLabel(row) }}</span>
                            </td>
                            <td>
                                <code v-if="row.command" class="text-xs">{{ row.command }}</code>
                                <span v-else class="text-ink-muted">—</span>
                            </td>
                        </tr>
                        <tr v-if="auditList.length === 0">
                            <td colspan="4" class="text-ink-muted">{{ $t("consoleSettings.logEmpty") }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="mb-4 flex gap-2">
                <button type="button" class="btn action-btn is-sm is-icon" :disabled="offset === 0" @click="loadPage(offset - limit)">
                    {{ $t("consoleSettings.prev") }}
                </button>
                <button type="button" class="btn action-btn is-sm is-icon" :disabled="offset + limit >= total" @click="loadPage(offset + limit)">
                    {{ $t("consoleSettings.next") }}
                </button>
                <span class="small text-muted align-self-center">{{ offset + 1 }}–{{ Math.min(offset + limit, total) }} / {{ total }}</span>
            </div>
        </template>
    </div>
</template>

<script>
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Web-terminal permissions: runtime on/off for the privileged host console,
 * audit switch, and the audit trail reader. The deployment env var remains
 * the hard master switch (envDisabled reflects it and locks the toggle).
 */
export default {
    data() {
        return {
            auditList: [],
            total: 0,
            offset: 0,
            limit: 20,
            auditError: "",
            envDisabled: false,
        };
    },
    computed: {
        settings() {
            return this.$parent.$parent.$parent.settings;
        },
        saveSettings() {
            return this.$parent.$parent.$parent.saveSettings;
        },
        settingsLoaded() {
            return this.$parent.$parent.$parent.settingsLoaded;
        },
    },
    watch: {
        settingsLoaded: {
            immediate: true,
            handler(loaded) {
                if (loaded) {
                    // Unset settings behave as "on" server-side; mirror that
                    // in the checkboxes before the user touches them.
                    if (this.settings.consoleAllow === undefined) {
                        this.settings.consoleAllow = true;
                    }
                    if (this.settings.consoleAudit === undefined) {
                        this.settings.consoleAudit = true;
                    }
                }
            },
        },
    },
    mounted() {
        this.$root.emitAgent("", "checkMainTerminal", (res) => {
            this.envDisabled = res.reason === "env-disabled";
        });
        this.loadPage(0);
    },
    methods: {
        loadPage(offset) {
            this.auditError = "";
            this.$root.getSocket().emit("getConsoleAuditLog", this.limit, offset, (res) => {
                if (res.ok) {
                    this.auditList = res.list;
                    this.total = res.total;
                    this.offset = offset;
                } else {
                    this.auditError = res.msg;
                }
            });
        },
        formatTime(created) {
            return dayjs.utc(created).local().format("YYYY-MM-DD HH:mm:ss");
        },
        eventLabel(row) {
            const base = {
                "open-console": this.$t("consoleSettings.eventOpenConsole"),
                "open-exec": this.$t("consoleSettings.eventOpenExec"),
                command: this.$t("consoleSettings.eventCommand"),
            }[row.event] ?? row.event;

            if (row.event === "open-exec" && row.stack) {
                return this.$t("consoleSettings.eventOpenExecWith", {
                    stack: row.stack,
                    service: row.service,
                });
            }
            return base;
        },
    },
};
</script>
