/**
 * Raw pass-through input plumbing for the xterm.js Terminal component.
 *
 * Every keystroke goes to the server-side PTY untouched: line editing,
 * history (↑↓, Ctrl-R) and Tab completion are then provided by the shell's
 * own readline. This replaces a previous client-side emulation that swallowed
 * Tab and the arrow keys, which is why the console felt dead (PLAN: P1).
 *
 * Clipboard: xterm only implements selection, copying is up to the host page.
 * copyText() falls back to execCommand("copy") when the async Clipboard API is
 * unavailable (plain-HTTP LAN origins are not secure contexts), which is why
 * copying used to fail silently. Copy gestures, available in every mode:
 *   - Ctrl+Shift+C (Windows/Linux), Cmd+C (macOS)
 *   - Ctrl+C when a selection exists (VS Code-style; otherwise SIGINT passes)
 *   - right-click while text is selected
 * displayOnly terminals (combined logs, deploy progress) receive no input but
 * keep copy shortcuts and Ctrl+F search.
 *
 * Mixed into components exposing: terminal (xterm), endpoint, name, mode.
 */
import { copyText } from "./clipboard";

export default {
    methods: {
        /** Install keyboard + context-menu handling. Safe for every mode. */
        rawPassThroughConfig() {
            this.terminal.attachCustomKeyEventHandler((e) => {
                if (e.type !== "keydown") {
                    return true;
                }

                // Copy gestures only win over the shell when something is
                // selected; with an empty selection Ctrl+C must stay SIGINT.
                if (this.isCopyGesture(e)) {
                    return !this.copySelection();
                }

                // Ctrl/Cmd+F opens the output search overlay and must never
                // reach the shell.
                if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
                    this.openSearch();
                    return false;
                }

                // Log viewers are read-only: keyboard stays with the page.
                if (this.mode === "displayOnly") {
                    return true;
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

            if (this.mode !== "displayOnly") {
                this.terminal.onKey(e => {
                    this.$root.emitAgent(this.endpoint, "terminalInput", this.name, e.key, (res) => {
                        if (!res.ok) {
                            this.$root.toastRes(res);
                        }
                    });
                });
            }
        },

        /** @returns {boolean} True for a copy shortcut (Ctrl+C alone only with a selection). */
        isCopyGesture(event) {
            if (event.key.toLowerCase() !== "c") {
                return false;
            }

            // Ctrl+Shift+C / Cmd+Shift+C: explicit terminal copy binding.
            if (event.shiftKey && (event.ctrlKey || event.metaKey)) {
                return true;
            }

            // Cmd+C on macOS.
            if (event.metaKey && !event.ctrlKey && !event.shiftKey) {
                return true;
            }

            // Ctrl+C with a selection copies, like VS Code's integrated terminal;
            // without a selection it falls through to the shell as SIGINT.
            if (event.ctrlKey && !event.metaKey && !event.shiftKey) {
                return this.hasSelection();
            }

            return false;
        },

        /** @returns {boolean} True when the terminal currently has text selected. */
        hasSelection() {
            return this.terminal.getSelection().length > 0;
        },

        /**
         * Copy the current selection (no-op when nothing is selected).
         * @returns {boolean} True when there was a selection to copy.
         */
        copySelection() {
            const selection = this.terminal.getSelection();
            if (!selection) {
                return false;
            }

            copyText(selection).then((ok) => {
                if (!ok) {
                    console.error("Failed to copy the terminal selection to the clipboard");
                }
                // The legacy fallback focuses a hidden textarea: bring focus
                // back so typing keeps reaching the shell.
                this.terminal.focus();
            });
            return true;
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
         * Handle right-click context menu: copy the selection when there is
         * one, otherwise keep the fast paste path for interactive consoles.
         */
        handleContextMenu(event) {
            event.preventDefault();

            if (this.hasSelection()) {
                this.copySelection();
            } else if (this.mode !== "displayOnly") {
                this.handlePaste();
            }
        },
    }
};
