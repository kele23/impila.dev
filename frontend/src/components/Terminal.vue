<template>
    <div class="shadow-box terminal-container">
        <div v-pre ref="terminal" class="main-terminal"></div>

        <div v-if="showSearch" class="terminal-search">
            <input
                ref="searchInput"
                v-model="searchTerm"
                type="text"
                class="form-control form-control-sm"
                :placeholder="$t('search.placeholder')"
                @keydown.enter.prevent="findNext(true)"
                @keydown.esc.prevent="closeSearch"
            >
            <div class="btn-group btn-group-sm" role="group">
                <button type="button" class="btn btn-normal" :title="$t('search.previous')" @click="findNext(false)">
                    <font-awesome-icon icon="chevron-up" />
                </button>
                <button type="button" class="btn btn-normal" :title="$t('search.next')" @click="findNext(true)">
                    <font-awesome-icon icon="chevron-down" />
                </button>
                <button type="button" class="btn btn-normal" :title="$t('search.close')" @click="closeSearch">
                    <font-awesome-icon icon="times" />
                </button>
            </div>
        </div>
    </div>
</template>

<script>
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { TERMINAL_COLS, TERMINAL_ROWS } from "../../../common/util-common";
import { terminalTheme } from "../terminal-theme";

export default {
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
            searchTerm: "",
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
         * Forward every keystroke to the server-side PTY untouched.
         *
         * The previous implementation emulated line editing in JavaScript
         * (local buffer, manual backspace/redraw) and swallowed Tab and the
         * arrow keys. That disabled bash's own readline: no completion, no
         * history, no Ctrl-R. With raw pass-through plus a valid TERM
         * (xterm-256color) and bash-completion installed in the image, the
         * console behaves like a real terminal.
         */
        rawPassThroughConfig() {
            this.terminal.attachCustomKeyEventHandler((e) => {
                if (e.type !== "keydown") {
                    return true;
                }

                // Ctrl/Cmd+F opens the output search overlay and must never
                // reach the shell.
                if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
                    this.openSearch();
                    return false;
                }

                // In a raw terminal Ctrl+V sends XOFF (pauses output); use it
                // for clipboard paste instead. Ctrl+Shift+V is left to xterm
                // as the conventional terminal-paste binding.
                if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
                    this.handlePaste();
                    return false;
                }

                return true;
            });

            this.terminal.onKey(e => {
                this.$root.emitAgent(this.endpoint, "terminalInput", this.name, e.key, (res) => {
                    if (!res.ok) {
                        this.$root.toastRes(res);
                    }
                });
            });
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
            this.$nextTick(() => {
                this.$refs.searchInput?.focus();
            });
        },

        closeSearch() {
            this.showSearch = false;
            this.searchAddon.clearDecorations();
            this.terminal.focus();
        },

        findNext(forward) {
            if (!this.searchTerm) {
                return;
            }

            const options = {
                incremental: false,
                decorations: {
                    activeMatchColorOverviewRuler: "#38bdf8",
                },
            };

            if (forward) {
                this.searchAddon.findNext(this.searchTerm, options);
            } else {
                this.searchAddon.findPrevious(this.searchTerm, options);
            }
        },

        /**
         * Handle clipboard paste operation
         */
        async handlePaste() {
            if (this.mode === "displayOnly") {
                return;
            }

            try {
                const text = await navigator.clipboard.readText();
                if (text) {
                    this.pasteText(text);
                }
            } catch (error) {
                console.error("Failed to read from clipboard:", error);
            }
        },

        /**
         * Paste text into the terminal: with raw pass-through the server-side
         * shell handles it exactly like a physical paste would.
         */
        pasteText(text) {
            this.$root.emitAgent(this.endpoint, "terminalInput", this.name, text, (res) => {
                if (!res.ok) {
                    this.$root.toastRes(res);
                }
            });
        },

        /**
         * Handle right-click context menu for paste operation
         */
        handleContextMenu(event) {
            // Prevent default context menu
            event.preventDefault();

            if (this.mode !== "displayOnly") {
                this.handlePaste();
            }
        },

        /**
         * Handle text selection in terminal - copy to clipboard
         */
        handleSelection() {
            const selectedText = this.terminal.getSelection();
            if (selectedText && selectedText.length > 0) {
                this.copyToClipboard(selectedText);
            }
        },

        /**
         * Copy text to clipboard
         */
        async copyToClipboard(text) {
            try {
                await navigator.clipboard.writeText(text);
                console.debug("Text copied to clipboard:", text);
            } catch (error) {
                console.error("Failed to copy to clipboard:", error);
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

.terminal-search {
    position: absolute;
    top: 10px;
    right: 14px;
    z-index: 5;
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 8px;
    background: rgba(11, 15, 20, 0.92);
    border: 1px solid #223045;
    border-radius: 8px;

    input {
        width: 240px;
    }
}
</style>

<style lang="scss">
.terminal {
    background-color: #0b0f14 !important;
    height: 100%;
}
</style>
