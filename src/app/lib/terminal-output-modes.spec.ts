import { describe, expect, it } from "vitest";
import { applyTerminalOutput, createTerminalOutputState } from "./terminal-output-modes";

function feed(chunks: string[]) {
    return chunks.reduce((state, chunk) => applyTerminalOutput(state, chunk), createTerminalOutputState());
}

describe("alternate screen output tracking", () => {
    it("starts outside the alternate screen", () => {
        expect(createTerminalOutputState()).toEqual({ alternateScreen: false, tail: "" });
    });

    it("ignores ordinary output and unrelated CSI sequences", () => {
        for (const chunk of [
            "root@host:/opt/stacks# ",
            "dc logs\r\n",
            "\x1b[?25l",
            "\x1b[?2004h",
            "\x1b[31mred\x1b[0m",
            "\x1b]0;title\x07",
        ]) {
            expect(feed([chunk]).alternateScreen, JSON.stringify(chunk)).toBe(false);
        }
    });

    it("enters and leaves with 1049, 47 and 1047", () => {
        for (const mode of ["1049", "47", "1047"]) {
            expect(feed([`\x1b[?${mode}h`]).alternateScreen).toBe(true);
            expect(feed([`\x1b[?${mode}h`, `\x1b[?${mode}l`]).alternateScreen).toBe(false);
        }
        expect(feed(["\x1b[?1049;25h"]).alternateScreen).toBe(true);
        expect(feed(["\x1b[?1049;25l"]).alternateScreen).toBe(false);
    });

    it("reassembles escape sequences split across output chunks", () => {
        expect(feed(["\x1b[?10", "49h"]).alternateScreen).toBe(true);
        expect(feed(["\x1b", "[?1049", "l"]).alternateScreen).toBe(false);
        expect(feed(["\x1b[?1049h\x1b[?10", "49l"]).alternateScreen).toBe(false);
        expect(feed(["\x1b[?1049", "h"]).alternateScreen).toBe(true);
    });

    it("uses the last mode switch when several arrive together", () => {
        expect(feed(["\x1b[?1049h\x1b[?1049l"]).alternateScreen).toBe(false);
        expect(feed(["\x1b[?1049l\x1b[?1049h"]).alternateScreen).toBe(true);
    });

    it("keeps the state across chunks without a tail", () => {
        const entered = applyTerminalOutput(createTerminalOutputState(), "\x1b[?1049h");
        expect(entered.alternateScreen).toBe(true);
        const after = applyTerminalOutput(entered, "plain text");
        expect(after.alternateScreen).toBe(true);
        expect(after.tail).toBe("");
    });
});
