/**
 * Raw pass-through input plumbing for the xterm.js Terminal component.
 *
 * Every keystroke goes to the server-side PTY untouched: line editing,
 * history (↑↓, Ctrl-R) and Tab completion are then provided by the shell's
 * own readline. This replaces a previous client-side emulation that swallowed
 * Tab and the arrow keys, which is why the console felt dead (PLAN: P1).
 *
 * Mixed into components exposing: terminal (xterm), endpoint, name, mode.
 */
export default {
    methods: {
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
