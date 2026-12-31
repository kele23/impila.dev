/**
 * Tracks terminal output modes that matter to completion safety.
 *
 * A full-screen program (vim, less, top, ...) switches xterm to the alternate
 * screen via CSI ?1049h, ?47h or ?1047h and leaves with the matching l final
 * byte. While the alternate screen is active, the cursor is not on a shell
 * prompt, so completion must not query or replace anything.
 */

export interface TerminalOutputState {
    alternateScreen: boolean;
    /** Incomplete trailing escape sequence carried to the next chunk. */
    tail: string;
}

const ALTERNATE_SCREEN_MODES = new Set(["47", "1047", "1049"]);
const MAX_ESCAPE_TAIL = 64;

export function createTerminalOutputState(): TerminalOutputState {
    return { alternateScreen: false, tail: "" };
}

export function applyTerminalOutput(state: TerminalOutputState, data: string): TerminalOutputState {
    if (data.length === 0) {
        return state;
    }
    const input = state.tail + data;
    let alternateScreen = state.alternateScreen;
    let tail = "";
    let index = 0;

    while (index < input.length) {
        const escape = input.indexOf("\x1b", index);
        if (escape === -1) {
            break;
        }
        if (escape + 1 >= input.length) {
            tail = input.slice(escape);
            break;
        }
        if (input.charAt(escape + 1) !== "[") {
            index = escape + 1;
            continue;
        }
        let cursor = escape + 2;
        while (cursor < input.length) {
            const code = input.charCodeAt(cursor);
            if (code >= 0x40 && code <= 0x7e) {
                break;
            }
            cursor += 1;
        }
        if (cursor >= input.length) {
            tail = input.slice(escape);
            break;
        }
        const final = input.charAt(cursor);
        const params = input.slice(escape + 2, cursor);
        if ((final === "h" || final === "l") && params.startsWith("?")) {
            for (const mode of params.slice(1).split(";")) {
                if (ALTERNATE_SCREEN_MODES.has(mode.trim())) {
                    alternateScreen = final === "h";
                }
            }
        }
        index = cursor + 1;
    }

    if (tail.length > MAX_ESCAPE_TAIL) {
        tail = tail.slice(-MAX_ESCAPE_TAIL);
    }
    return { alternateScreen, tail };
}
