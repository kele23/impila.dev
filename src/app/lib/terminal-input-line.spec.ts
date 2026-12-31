import { describe, expect, it } from "vitest";
import {
    applyTerminalInput,
    countCodePoints,
    createTerminalInputLine,
    invalidateTerminalInputLine,
    isCodePointBoundary,
    type TerminalInputLine,
} from "./terminal-input-line";

function typeInput(state: TerminalInputLine, ...chunks: string[]): TerminalInputLine {
    return chunks.reduce((current, chunk) => applyTerminalInput(current, chunk), state);
}

describe("terminal input line tracker", () => {
    it("starts empty, valid and at revision zero", () => {
        expect(createTerminalInputLine()).toEqual({
            line: "",
            cursor: 0,
            valid: true,
            revision: 0,
            pending: "",
            continuation: false,
        });
    });

    it("inserts printable text and advances the UTF-16 cursor", () => {
        const state = typeInput(createTerminalInputLine(), "dc lo", "gs");
        expect(state.line).toBe("dc logs");
        expect(state.cursor).toBe(7);
        expect(state.valid).toBe(true);
        expect(state.revision).toBe(2);
    });

    it("inserts at the cursor and steps over surrogate pairs", () => {
        let state = typeInput(createTerminalInputLine(), "ab");
        state = typeInput(state, "\x1b[D", "X");
        expect(state.line).toBe("aXb");
        expect(state.cursor).toBe(2);

        state = typeInput(createTerminalInputLine(), "😀a");
        expect(state.cursor).toBe(3);
        state = typeInput(state, "\x1b[D", "\x1b[D");
        expect(state.cursor).toBe(0);
        state = typeInput(state, "\x1b[C");
        expect(state.cursor).toBe(2);
        state = typeInput(state, "x");
        expect(state.line).toBe("😀xa");
        expect(state.cursor).toBe(3);
    });

    it("handles backspace and Delete key by code point", () => {
        let state = typeInput(createTerminalInputLine(), "abc");
        state = typeInput(state, "\x7f");
        expect(state).toMatchObject({ line: "ab", cursor: 2, valid: true, revision: 2, continuation: false });
        state = typeInput(state, "\x08");
        expect(state.line).toBe("a");
        state = typeInput(state, "\x7f");
        expect(state.line).toBe("");
        expect(state.cursor).toBe(0);

        state = typeInput(createTerminalInputLine(), "😀a");
        state = typeInput(state, "\x7f");
        expect(state.line).toBe("😀");
        expect(state.cursor).toBe(2);
        state = typeInput(state, "\x7f");
        expect(state.line).toBe("");
        expect(state.cursor).toBe(0);

        state = typeInput(createTerminalInputLine(), "😀a");
        state = typeInput(state, "\x01", "\x1b[3~");
        expect(state.line).toBe("a");
        expect(state.cursor).toBe(0);
        state = typeInput(state, "\x1b[3~");
        expect(state.line).toBe("");
        state = typeInput(state, "\x1b[3~");
        expect(state.line).toBe("");
    });

    it("moves the cursor with arrows, Home/End and Ctrl+A/Ctrl+E", () => {
        const base = typeInput(createTerminalInputLine(), "dc logs");
        expect(typeInput(base, "\x1b[D").cursor).toBe(6);
        expect(typeInput(base, "\x1b[C").cursor).toBe(7);
        expect(typeInput(base, "\x1b[H").cursor).toBe(0);
        expect(typeInput(base, "\x1b[F").cursor).toBe(7);
        expect(typeInput(base, "\x1bOH").cursor).toBe(0);
        expect(typeInput(base, "\x1bOF").cursor).toBe(7);
        expect(typeInput(base, "\x1b[1~").cursor).toBe(0);
        expect(typeInput(base, "\x1b[4~").cursor).toBe(7);
        expect(typeInput(base, "\x01").cursor).toBe(0);
        expect(typeInput(base, "\x05").cursor).toBe(7);

        const emoji = typeInput(createTerminalInputLine(), "😀");
        expect(typeInput(emoji, "\x1b[D").cursor).toBe(0);
        expect(typeInput(emoji, "\x1b[D").cursor).toBe(0);
        expect(typeInput(emoji, "\x01").cursor).toBe(0);
        expect(typeInput(typeInput(emoji, "\x01"), "\x1b[C").cursor).toBe(2);
    });

    it("models Ctrl+U, Ctrl+W and Ctrl+K", () => {
        const partial = typeInput(createTerminalInputLine(), "dc lo", "\x1b[D", "\x1b[D");
        expect(partial.cursor).toBe(3);
        const afterU = typeInput(partial, "\x15");
        expect(afterU.line).toBe("lo");
        expect(afterU.cursor).toBe(0);

        const words = typeInput(createTerminalInputLine(), "dc logs we", "\x17");
        expect(words.line).toBe("dc logs ");
        expect(words.cursor).toBe(8);

        const spaced = typeInput(createTerminalInputLine(), "dc logs   ", "\x17");
        expect(spaced.line).toBe("dc ");
        expect(spaced.cursor).toBe(3);

        const afterK = typeInput(createTerminalInputLine(), "dc logs", "\x01", "\x1b[C", "\x1b[C", "\x0b");
        expect(afterK.line).toBe("dc");
        expect(afterK.cursor).toBe(2);
    });

    it("resets on Enter (including CRLF) and Ctrl+C", () => {
        let state = typeInput(createTerminalInputLine(), "echo hi", "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, revision: 2, pending: "", continuation: false });

        state = typeInput(createTerminalInputLine(), "echo hi", "\r\n");
        expect(state.line).toBe("");
        expect(state.cursor).toBe(0);

        state = typeInput(createTerminalInputLine(), "echo hi", "\x03");
        expect(state.line).toBe("");
        expect(state.cursor).toBe(0);
        expect(state.valid).toBe(true);
    });

    it("handles single-line paste, bracketed paste and multi-line paste", () => {
        const pasted = typeInput(createTerminalInputLine(), "dc ");
        const afterPaste = typeInput(pasted, "\x1b[200~logs\x1b[201~");
        expect(afterPaste).toMatchObject({ line: "dc logs", cursor: 7, valid: true });

        const wrapped = typeInput(createTerminalInputLine(), "dc ", "\x1b[200~logs\x1b[201~", " ps");
        expect(wrapped.line).toBe("dc logs ps");
        expect(wrapped.valid).toBe(true);

        const multiLine = typeInput(createTerminalInputLine(), "\x1b[200~echo a\nlogs\x1b[201~");
        expect(multiLine.valid).toBe(false);

        const unterminated = typeInput(createTerminalInputLine(), "\x1b[200~logs");
        expect(unterminated.valid).toBe(false);

        const plainPaste = typeInput(createTerminalInputLine(), "echo a\rnext");
        expect(plainPaste.line).toBe("next");
        expect(plainPaste.cursor).toBe(4);
        expect(plainPaste.valid).toBe(true);

        const crlf = typeInput(createTerminalInputLine(), "a\r\nb");
        expect(crlf.line).toBe("b");
        expect(crlf.cursor).toBe(1);
    });

    it("invalidates on history recall, Tab and unknown escape or control sequences", () => {
        const base = typeInput(createTerminalInputLine(), "dc");
        for (const data of [
            "\x1b[A",
            "\x1b[B",
            "\x1bOA",
            "\x1bOB",
            "\x1b[Z",
            "\x1b[5~",
            "\x1b[1;5D",
            "\x1bx",
            "\t",
            "\x04",
            "\x0c",
            "\x1a",
        ]) {
            const state = applyTerminalInput(base, data);
            expect(state.valid, JSON.stringify(data)).toBe(false);
            expect(state.line).toBe("dc");
        }
    });

    it("stays invalid on edits until Enter or Ctrl+C, then tracks the fresh line", () => {
        let state = applyTerminalInput(typeInput(createTerminalInputLine(), "dc"), "\x1b[A");
        for (const data of ["x", "\x7f", "\x1b[D", "\x15", "\x17", "\t", "\x1b[3~"]) {
            state = applyTerminalInput(state, data);
            expect(state.valid, JSON.stringify(data)).toBe(false);
            expect(state.line).toBe("dc");
        }
        state = applyTerminalInput(state, "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true });
        state = applyTerminalInput(state, "ls");
        expect(state).toMatchObject({ line: "ls", cursor: 2, valid: true });

        const interrupted = applyTerminalInput(typeInput(createTerminalInputLine(), "dc", "\x1b[A"), "\x03");
        expect(interrupted).toMatchObject({ line: "", cursor: 0, valid: true });
        expect(applyTerminalInput(interrupted, "up").line).toBe("up");
    });

    it("ignores printable text after an unknown escape inside the same chunk", () => {
        const state = applyTerminalInput(typeInput(createTerminalInputLine(), "a"), "\x1b[Ab");
        expect(state.line).toBe("a");
        expect(state.valid).toBe(false);
    });

    it("increments revision on applied input and keeps it on empty input", () => {
        const start = createTerminalInputLine();
        expect(applyTerminalInput(start, "")).toBe(start);
        const once = applyTerminalInput(start, "a");
        expect(once.revision).toBe(1);
        const invalid = applyTerminalInput(once, "\x1b[A");
        expect(invalid.revision).toBe(2);
        expect(invalidateTerminalInputLine(once)).toEqual({
            line: "a",
            cursor: 1,
            valid: false,
            revision: 2,
            pending: "",
            continuation: false,
        });
    });

    it("disables completion while the current line is syntactically incomplete", () => {
        let state = typeInput(createTerminalInputLine(), 'echo "hi');
        expect(state.valid).toBe(true);
        expect(state.continuation).toBe(true);
        state = typeInput(state, ' there"');
        expect(state.continuation).toBe(false);
        expect(state.valid).toBe(true);

        state = typeInput(createTerminalInputLine(), "echo hi\\");
        expect(state.continuation).toBe(true);
        state = typeInput(state, "x");
        expect(state.continuation).toBe(false);
    });

    it("keeps unclosed quotes and heredocs in a multi-line buffer across Enter", () => {
        let state = typeInput(createTerminalInputLine(), 'echo "hi', "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: true, pending: 'echo "hi\n' });
        state = typeInput(state, 'there"', "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: false, pending: "" });

        state = typeInput(createTerminalInputLine(), "echo hi\\", "\r");
        expect(state.continuation).toBe(true);
        expect(state.pending).toBe("echo hi\\\n");
        state = typeInput(state, "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: false, pending: "" });

        state = typeInput(createTerminalInputLine(), "cat <<EOF", "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: true, pending: "cat <<EOF\n" });
        state = typeInput(state, "hello", "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: true });
        expect(state.pending).toBe("cat <<EOF\nhello\n");
        state = typeInput(state, "EOFX", "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: true });
        state = typeInput(state, "EOF", "\r");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: false, pending: "" });
    });

    it("recovers from continuation with Ctrl+C and stays conservative when invalid", () => {
        let state = typeInput(createTerminalInputLine(), "cat <<EOF", "\r");
        expect(state.continuation).toBe(true);
        state = applyTerminalInput(state, "\x1b[A");
        expect(state.valid).toBe(false);
        expect(state.continuation).toBe(true);
        state = applyTerminalInput(state, "\r");
        expect(state.valid).toBe(false);
        expect(state.continuation).toBe(true);
        state = applyTerminalInput(state, "\x03");
        expect(state).toMatchObject({ line: "", cursor: 0, valid: true, continuation: false, pending: "" });
        state = typeInput(state, "dc");
        expect(state).toMatchObject({ line: "dc", cursor: 2, valid: true, continuation: false });
    });

    it("detects UTF-16 boundaries and counts code points", () => {
        expect(isCodePointBoundary("😀", 0)).toBe(true);
        expect(isCodePointBoundary("😀", 1)).toBe(false);
        expect(isCodePointBoundary("😀", 2)).toBe(true);
        expect(isCodePointBoundary("😀", 3)).toBe(false);
        expect(countCodePoints("a😀b")).toBe(3);
        expect(countCodePoints("")).toBe(0);
    });
});
