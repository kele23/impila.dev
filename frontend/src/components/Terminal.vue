<template>
    <div class="shadow-box terminal-container">
        <div v-pre ref="terminal" class="main-terminal"></div>

        <TerminalSearchBar
            v-if="showSearch"
            @find="findNext"
            @close="closeSearch"
        ></TerminalSearchBar>
    </div>
</template>

<script>
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { TERMINAL_COLS, TERMINAL_ROWS } from "../../../common/util-common";
import { terminalTheme } from "../terminal-theme";
import TerminalSearchBar from "./TerminalSearchBar.vue";
import terminalPassthrough from "../mixins/terminalPassthrough";

export default {
    components: {
        TerminalSearchBar
    },
    mixins: [ terminalPassthrough ],
    /**
     * @type {Terminal}
     */
    terminal: null,
    props: {
        name: {
            type: String,
            required: true,
        },

        endpoint: {
            type: String,
            required: true,
        },

        // Require if mode is interactive
        stackName: {
            type: String,
            default: "",
        },

        // Require if mode is interactive
        serviceName: {
            type: String,
            default: "",
        },

        // Require if mode is interactive
        shell: {
            type: String,
            default: "bash",
        },

        rows: {
            type: Number,
            default: TERMINAL_ROWS,
        },

        cols: {
            type: Number,
            default: TERMINAL_COLS,
        },

        // Mode
        // displayOnly: Only display terminal output
        // mainTerminal: Interactive shell of the Dockge host, raw pass-through
        // interactive: Interactive shell inside a container, raw pass-through
        mode: {
            type: String,
            default: "displayOnly",
        }
    },
    emits: [ "has-data" ],
    data() {
        return {
            first: true,
            showSearch: false,
            lastRows: 0,
            lastCols: 0,
        };
    },
    mounted() {
        this.terminal = new Terminal({
            fontSize: 14,
            fontFamily: "'JetBrains Mono', monospace",
            cursorBlink: this.mode !== "displayOnly",
            cols: this.cols,
            rows: this.rows,
            scrollback: 1000,
            theme: terminalTheme,
        });

        this.fitAddon = new FitAddon();
        this.searchAddon = new SearchAddon();

        this.terminal.loadAddon(this.fitAddon);
        this.terminal.loadAddon(new WebLinksAddon());
        this.terminal.loadAddon(this.searchAddon);

        if (this.mode !== "displayOnly") {
            this.rawPassThroughConfig();
        }

        // Bind to a div
        this.terminal.open(this.$refs.terminal);
        this.terminal.focus();

        // Add right-click context menu handler for paste
        this.$refs.terminal.addEventListener("contextmenu", this.handleContextMenu);

        // Add selection handler for copy to clipboard
        this.terminal.onSelectionChange(() => {
            this.handleSelection();
        });

        // Notify parent component when data is received
        this.terminal.onCursorMove(() => {
            console.debug("onData triggered");
            if (this.first) {
                this.$emit("has-data");
                this.first = false;
            }
        });

        this.bind();

        // Create a new Terminal
        if (this.mode === "mainTerminal") {
            this.$root.emitAgent(this.endpoint, "mainTerminal", this.name, (res) => {
                if (!res.ok) {
                    this.$root.toastRes(res);
                }
            });
        } else if (this.mode === "interactive") {
            console.debug("Create Interactive terminal:", this.name);
            this.$root.emitAgent(this.endpoint, "interactiveTerminal", this.stackName, this.serviceName, this.shell, (res) => {
                if (!res.ok) {
                    this.$root.toastRes(res);
                }
            });
        }

        this.fitAndResize();

        // Refit on any layout change (window resize, sidebar collapse, …),
        // not just window resize events.
        this.resizeObserver = new ResizeObserver(() => {
            this.fitAndResize();
        });
        this.resizeObserver.observe(this.$refs.terminal);
    },

    unmounted() {
        this.resizeObserver?.disconnect();
        this.$root.unbindTerminal(this.name);
        this.terminal.dispose();
        this.$refs.terminal?.removeEventListener("contextmenu", this.handleContextMenu);
    },

    methods: {
        bind(endpoint, name) {
            // Workaround: normally this.name should be set, but it is not sometimes, so we use the parameter, but eventually this.name and name must be the same name
            if (name) {
                this.$root.unbindTerminal(name);
                this.$root.bindTerminal(endpoint, name, this.terminal);
                console.debug("Terminal bound via parameter: " + name);
            } else if (this.name) {
                this.$root.unbindTerminal(this.name);
                this.$root.bindTerminal(this.endpoint, this.name, this.terminal);
                console.debug("Terminal bound: " + this.name);
            } else {
                console.debug("Terminal name not set");
            }
        },

        /**
         * Fit the terminal to its container and notify the server about the
         * new size (only when it actually changed, to avoid PTY resize spam).
         */
        fitAndResize() {
            this.fitAddon.fit();

            const rows = this.terminal.rows;
            const cols = this.terminal.cols;

            if (rows !== this.lastRows || cols !== this.lastCols) {
                this.lastRows = rows;
                this.lastCols = cols;
                this.$root.emitAgent(this.endpoint, "terminalResize", this.name, rows, cols);
            }
        },

        openSearch() {
            this.showSearch = true;
        },

        closeSearch() {
            this.showSearch = false;
            this.searchAddon.clearDecorations();
            this.terminal.focus();
        },

        findNext(payload) {
            if (!payload.term) {
                return;
            }

            const options = {
                incremental: false,
                decorations: {
                    activeMatchColorOverviewRuler: "#38bdf8",
                },
            };

            if (payload.forward) {
                this.searchAddon.findNext(payload.term, options);
            } else {
                this.searchAddon.findPrevious(payload.term, options);
            }
        },
    }
};
</script>

<style scoped lang="scss">
.terminal-container {
    position: relative;
}

.main-terminal {
    height: 100%;
}
</style>

<style lang="scss">
.terminal {
    background-color: #0b0f14 !important;
    height: 100%;
}
</style>
