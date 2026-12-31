/**
 * Tracks the shell input line from terminal data sent by this client.
 *
 * xterm.js only renders the remote shell and exposes no readline state, so the
 * completion popup needs its own conservative model of the current line. Every
 * edit whose effect on the shell buffer is not known invalidates the line;
 * completion then falls back to the native shell Tab until the next fresh
 * prompt (Enter or Ctrl+C). All offsets are UTF-16 code units, matching the
 * backend `terminalSuggest` contract.
 */

import { isShellContinuation } from "../../../common/terminal-continuation";

const MAX_PENDING_INPUT_LENGTH = 64 * 1024;

export interface TerminalInputLine {
    /** Current input line. */
    line: string;
    /** Cursor offset in UTF-16 code units. */
    cursor: number;
    /** False once the client can no longer model the shell input line. */
    valid: boolean;
    /** Incremented by every applied input event; discards stale RPC replies. */
    revision: number;
    /** Previous lines of a continued multi-line command (PS2 / heredoc body). */
    pending: string;
    /** True when completion must wait for the next fresh prompt (continuation or incomplete syntax). */
    continuation: boolean;
}

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export function createTerminalInputLine(): TerminalInputLine {
    return { line: "", cursor: 0, valid: true, revision: 0, pending: "", continuation: false };
}

/** Mark the line unusable until the next fresh prompt without guessing its contents. */
export function invalidateTerminalInputLine(state: TerminalInputLine): TerminalInputLine {
    return { ...state, valid: false, revision: state.revision + 1 };
}

function previousCodePointIndex(text: string, index: number): number {
    if (index <= 0) {
        return 0;
    }
    const last = text.charCodeAt(index - 1);
    if (last >= 0xdc00 && last <= 0xdfff && index >= 2) {
        const previous = text.charCodeAt(index - 2);
        if (previous >= 0xd800 && previous <= 0xdbff) {
            return index - 2;
        }
    }
    return index - 1;
}

function nextCodePointIndex(text: string, index: number): number {
    if (index >= text.length) {
        return text.length;
    }
    const first = text.charCodeAt(index);
    if (first >= 0xd800 && first <= 0xdbff && index + 1 < text.length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
            return index + 2;
        }
    }
    return index + 1;
}

/** True when an offset does not split a UTF-16 surrogate pair. */
export function isCodePointBoundary(text: string, index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index > text.length) {
        return false;
    }
    if (index === 0 || index === text.length) {
        return true;
    }
    const next = text.charCodeAt(index);
    const previous = text.charCodeAt(index - 1);
    return !(next >= 0xdc00 && next <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff);
}

/** Number of Unicode code points in a string. */
export function countCodePoints(text: string): number {
    let count = 0;
    for (let index = 0; index < text.length;) {
        index = nextCodePointIndex(text, index);
        count += 1;
    }
    return count;
}

/**
 * Apply terminal input bytes that this client sent to the shell.
 * Unknown escape sequences and control keys invalidate the line.
 */
export function applyTerminalInput(state: TerminalInputLine, data: string): TerminalInputLine {
    if (data.length === 0) {
        return state;
    }
    let line = state.line;
    let cursor = state.cursor;
    let valid = state.valid;
    let pending = state.pending;
    let continuation = state.continuation;

    const reset = (): void => {
        line = "";
        cursor = 0;
        valid = true;
        pending = "";
        continuation = false;
    };
    const insert = (text: string): void => {
        if (!valid || text.length === 0) {
            return;
        }
        line = line.slice(0, cursor) + text + line.slice(cursor);
        cursor += text.length;
    };
    const backspace = (): void => {
        if (!valid || cursor <= 0) {
            return;
        }
        const previous = previousCodePointIndex(line, cursor);
        line = line.slice(0, previous) + line.slice(cursor);
        cursor = previous;
    };
    const deleteForward = (): void => {
        if (!valid || cursor >= line.length) {
            return;
        }
        const next = nextCodePointIndex(line, cursor);
        line = line.slice(0, cursor) + line.slice(next);
    };
    const moveLeft = (): void => {
        if (valid) {
            cursor = previousCodePointIndex(line, cursor);
        }
    };
    const moveRight = (): void => {
        if (valid) {
            cursor = nextCodePointIndex(line, cursor);
        }
    };
    const moveHome = (): void => {
        if (valid) {
            cursor = 0;
        }
    };
    const moveEnd = (): void => {
        if (valid) {
            cursor = line.length;
        }
    };
    const clearBeforeCursor = (): void => {
        if (!valid) {
            return;
        }
        line = line.slice(cursor);
        cursor = 0;
    };
    const clearAfterCursor = (): void => {
        if (!valid) {
            return;
        }
        line = line.slice(0, cursor);
    };
    const deleteWordBeforeCursor = (): void => {
        if (!valid) {
            return;
        }
        let start = cursor;
        while (start > 0 && /\s/.test(line.charAt(start - 1))) {
            start -= 1;
        }
        while (start > 0 && !/\s/.test(line.charAt(start - 1))) {
            start -= 1;
        }
        line = line.slice(0, start) + line.slice(cursor);
        cursor = start;
    };

    const historyRecall = (): void => {
        valid = false;
    };

    const escapeActions: Array<[string, () => void]> = [
        ["\x1b[A", historyRecall],
        ["\x1b[B", historyRecall],
        ["\x1bOA", historyRecall],
        ["\x1bOB", historyRecall],
        ["\x1b[D", moveLeft],
        ["\x1b[C", moveRight],
        ["\x1bOD", moveLeft],
        ["\x1bOC", moveRight],
        ["\x1b[H", moveHome],
        ["\x1b[F", moveEnd],
        ["\x1bOH", moveHome],
        ["\x1bOF", moveEnd],
        ["\x1b[1~", moveHome],
        ["\x1b[4~", moveEnd],
        ["\x1b[7~", moveHome],
        ["\x1b[8~", moveEnd],
        ["\x1b[3~", deleteForward],
        ["\x1b[Z", historyRecall],
    ];

    let index = 0;
    while (index < data.length) {
        const remainder = data.slice(index);
        if (remainder.startsWith(BRACKETED_PASTE_START)) {
            const end = data.indexOf(BRACKETED_PASTE_END, index + BRACKETED_PASTE_START.length);
            if (end === -1) {
                valid = false;
                index = data.length;
                continue;
            }
            const content = data.slice(index + BRACKETED_PASTE_START.length, end);
            if (content.includes("\r") || content.includes("\n") || CONTROL_PATTERN.test(content)) {
                // A multi-line bracketed paste leaves the single-line model.
                valid = false;
            } else {
                insert(content);
            }
            index = end + BRACKETED_PASTE_END.length;
            continue;
        }
        if (remainder.startsWith("\x1b")) {
            let matched = false;
            for (const [sequence, action] of escapeActions) {
                if (remainder.startsWith(sequence)) {
                    action();
                    index += sequence.length;
                    matched = true;
                    break;
                }
            }
            if (matched) {
                continue;
            }
            valid = false;
            index += 1;
            continue;
        }

        const character = data.charAt(index);
        if (character === "\r") {
            if (data.charAt(index + 1) === "\n") {
                index += 1;
            }
            if (valid) {
                const candidate = pending + line;
                if (isShellContinuation(candidate)) {
                    pending = candidate + "\n";
                    line = "";
                    cursor = 0;
                    continuation = true;
                    if (pending.length > MAX_PENDING_INPUT_LENGTH) {
                        pending = "";
                        valid = false;
                        continuation = true;
                    }
                } else {
                    reset();
                }
            } else if (!continuation && pending.length === 0) {
                // Unknown edit on a normal prompt: Enter submits and returns to a fresh prompt.
                reset();
            }
            index += 1;
            continue;
        }
        if (character === "\n") {
            if (valid) {
                const candidate = pending + line;
                if (isShellContinuation(candidate)) {
                    pending = candidate + "\n";
                    line = "";
                    cursor = 0;
                    continuation = true;
                    if (pending.length > MAX_PENDING_INPUT_LENGTH) {
                        pending = "";
                        valid = false;
                        continuation = true;
                    }
                } else {
                    reset();
                }
            } else if (!continuation && pending.length === 0) {
                reset();
            }
            index += 1;
            continue;
        }
        if (character === "\x7f" || character === "\x08") {
            backspace();
            index += 1;
            continue;
        }
        if (character === "\x03") {
            reset();
            index += 1;
            continue;
        }
        if (character === "\x01") {
            moveHome();
            index += 1;
            continue;
        }
        if (character === "\x05") {
            moveEnd();
            index += 1;
            continue;
        }
        if (character === "\x15") {
            clearBeforeCursor();
            index += 1;
            continue;
        }
        if (character === "\x17") {
            deleteWordBeforeCursor();
            index += 1;
            continue;
        }
        if (character === "\x0b") {
            clearAfterCursor();
            index += 1;
            continue;
        }
        if (character === "\t") {
            valid = false;
            index += 1;
            continue;
        }
        const code = data.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) {
            valid = false;
            index += 1;
            continue;
        }
        insert(character);
        index += 1;
    }

    continuation = valid
        ? pending.length > 0 || isShellContinuation(line)
        : pending.length > 0 || continuation || isShellContinuation(line);
    return { line, cursor, valid, revision: state.revision + 1, pending, continuation };
}
