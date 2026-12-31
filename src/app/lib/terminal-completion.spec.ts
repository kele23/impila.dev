import { describe, expect, it } from "vitest";
import type { TerminalSuggestion, TerminalSuggestResponse } from "../../../common/terminal-suggest";
import { applyTerminalInput, type TerminalInputLine } from "./terminal-input-line";
import {
    buildSuggestionEditKeys,
    clampCompletionSelection,
    completionSnapshot,
    isCompletionStale,
    isCurrentCompletionRequest,
    moveCompletionSelection,
    planSuggestionAccept,
    positionCompletionPopup,
    resolveCompletionKey,
    resolveCompletionResponse,
    shouldAppendCompletionSpace,
    type CompletionPopup,
    type CompletionRequest,
} from "./terminal-completion";

const logs: TerminalSuggestion = { value: "logs", label: "logs", kind: "subcommand", description: "Show logs" };
const ps: TerminalSuggestion = { value: "ps", label: "ps", kind: "subcommand" };
const web: TerminalSuggestion = { value: "web", label: "web", kind: "service", description: "Web service" };

function lineState(line: string, cursor = line.length, valid = true, revision = 1, continuation = false): TerminalInputLine {
    return { line, cursor, valid, revision, pending: "", continuation };
}

function snapshotOf(state: TerminalInputLine): { line: string; cursor: number; revision: number } {
    return completionSnapshot(state);
}

function makeRequest(id: number, state: TerminalInputLine): CompletionRequest {
    return { id, snapshot: snapshotOf(state) };
}

function makeResponse(overrides: Partial<TerminalSuggestResponse> = {}): TerminalSuggestResponse {
    return {
        ok: true,
        suggestions: [logs],
        start: 3,
        end: 5,
        fallback: false,
        source: "dockge",
        ...overrides,
    };
}

function makePopup(overrides: Partial<CompletionPopup> = {}): CompletionPopup {
    const state = lineState("dc lo", 5);
    return {
        requestId: 1,
        snapshot: snapshotOf(state),
        start: 3,
        end: 5,
        suggestions: [logs],
        selectedIndex: 0,
        ...overrides,
    };
}

function key(keyName: string, overrides: Record<string, unknown> = {}) {
    return {
        key: keyName,
        repeat: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        ...overrides,
    };
}

describe("completion response resolution", () => {
    it("shows suggestions and keeps the backend range", () => {
        const state = lineState("dc lo", 5);
        const request = makeRequest(7, state);
        const resolution = resolveCompletionResponse(request, makeResponse({ start: 3, end: 5 }), state);
        expect(resolution).toEqual({
            kind: "show",
            popup: {
                requestId: 7,
                snapshot: { line: "dc lo", cursor: 5, revision: 1 },
                start: 3,
                end: 5,
                suggestions: [logs],
                selectedIndex: 0,
            },
        });
    });

    it("ignores stale replies once the line, cursor or revision changed", () => {
        const state = lineState("dc lo", 5);
        const request = makeRequest(1, state);
        const response = makeResponse();
        expect(resolveCompletionResponse(request, response, lineState("dc lo", 6))).toEqual({ kind: "ignore" });
        expect(resolveCompletionResponse(request, response, lineState("dc lox", 6))).toEqual({ kind: "ignore" });
        expect(resolveCompletionResponse(request, response, lineState("dc lo", 5, true, 2))).toEqual({ kind: "ignore" });
        expect(resolveCompletionResponse(request, response, lineState("dc lo", 5, false))).toEqual({ kind: "ignore" });
        expect(resolveCompletionResponse(request, response, lineState("dc lo", 5, true, 1, true))).toEqual({ kind: "ignore" });
        expect(isCompletionStale(request, lineState("dc lo", 5, true, 2))).toBe(true);
        expect(isCompletionStale(request, lineState("dc lo", 5, true, 1, true))).toBe(true);
        expect(isCompletionStale(request, state)).toBe(false);
    });

    it("falls back on errors, explicit fallback, empty results and invalid ranges", () => {
        const state = lineState("dc lo", 5);
        const request = makeRequest(1, state);
        expect(resolveCompletionResponse(request, null, state)).toEqual({ kind: "fallback", reason: "error" });
        expect(resolveCompletionResponse(request, makeResponse({ ok: false }), state)).toEqual({
            kind: "fallback",
            reason: "error",
        });
        expect(resolveCompletionResponse(request, makeResponse({ fallback: true }), state)).toEqual({
            kind: "fallback",
            reason: "fallback",
        });
        expect(resolveCompletionResponse(request, makeResponse({ suggestions: [] }), state)).toEqual({
            kind: "fallback",
            reason: "empty",
        });
        for (const range of [
            { start: -1, end: 1 },
            { start: 4, end: 3 },
            { start: 0, end: 6 },
            { start: Number.NaN, end: 2 },
        ]) {
            expect(resolveCompletionResponse(request, makeResponse(range), state), JSON.stringify(range)).toEqual({
                kind: "fallback",
                reason: "invalid",
            });
        }
    });

    it("rejects ranges that split a surrogate pair", () => {
        const state = lineState("dc 😀", 5);
        const request = makeRequest(1, state);
        expect(resolveCompletionResponse(request, makeResponse({ start: 3, end: 4 }), state)).toEqual({
            kind: "fallback",
            reason: "invalid",
        });
        expect(resolveCompletionResponse(request, makeResponse({ start: 3, end: 5 }), state).kind).toBe("show");
    });

    it("treats only the latest non-cancelled request as current", () => {
        const state = lineState("dc lo", 5);
        const request = makeRequest(1, state);
        expect(isCurrentCompletionRequest(request, request)).toBe(true);
        expect(isCurrentCompletionRequest(null, request)).toBe(false);
        expect(isCurrentCompletionRequest(makeRequest(2, state), request)).toBe(false);
    });
});

describe("completion selection navigation", () => {
    it("moves and wraps in both directions", () => {
        expect(moveCompletionSelection(0, 1, 3)).toBe(1);
        expect(moveCompletionSelection(2, 1, 3)).toBe(0);
        expect(moveCompletionSelection(0, -1, 3)).toBe(2);
        expect(moveCompletionSelection(0, 0, 3)).toBe(0);
        expect(moveCompletionSelection(0, 1, 1)).toBe(0);
        expect(moveCompletionSelection(0, 1, 0)).toBe(0);
        expect(moveCompletionSelection(Number.NaN, 1, 3)).toBe(1);
        expect(moveCompletionSelection(1, Number.NaN, 3)).toBe(1);
    });

    it("clamps click targets to the available suggestions", () => {
        expect(clampCompletionSelection(1, 3)).toBe(1);
        expect(clampCompletionSelection(-2, 3)).toBe(0);
        expect(clampCompletionSelection(9, 3)).toBe(2);
        expect(clampCompletionSelection(1, 0)).toBe(0);
    });
});

describe("completion key and repeat resolution", () => {
    const baseContext = {
        popupOpen: false,
        pending: false,
        suppressed: false,
        canComplete: true,
        lineValid: true,
        lineContinuation: false,
    };
    it("maps popup navigation keys and leaves typing to the terminal", () => {
        const popup = { ...baseContext, popupOpen: true };
        expect(resolveCompletionKey(key("Tab"), popup)).toEqual({ kind: "accept" });
        expect(resolveCompletionKey(key("Enter"), popup)).toEqual({ kind: "accept" });
        expect(resolveCompletionKey(key("Tab", { shiftKey: true }), popup)).toEqual({ kind: "select", delta: -1 });
        expect(resolveCompletionKey(key("ArrowDown"), popup)).toEqual({ kind: "select", delta: 1 });
        expect(resolveCompletionKey(key("ArrowUp"), popup)).toEqual({ kind: "select", delta: -1 });
        expect(resolveCompletionKey(key("Escape"), popup)).toEqual({ kind: "close" });
        expect(resolveCompletionKey(key("a"), popup)).toEqual({ kind: "pass", dismissPopup: true });
        expect(resolveCompletionKey(key("Tab", { ctrlKey: true }), popup)).toEqual({ kind: "pass", dismissPopup: true });
    });

    it("ignores repeat keydowns while the popup is open", () => {
        const popup = { ...baseContext, popupOpen: true };
        for (const keyName of ["Tab", "Enter", "ArrowDown", "ArrowUp", "Escape"]) {
            expect(resolveCompletionKey(key(keyName, { repeat: true }), popup), keyName).toEqual({ kind: "consume" });
        }
    });

    it("consumes held keys after a completion key was handled", () => {
        const suppressed = { ...baseContext, suppressed: true };
        expect(resolveCompletionKey(key("Tab", { repeat: true }), suppressed)).toEqual({ kind: "consume" });
        expect(resolveCompletionKey(key("Enter", { repeat: true }), suppressed)).toEqual({ kind: "consume" });
        expect(resolveCompletionKey(key("Tab"), suppressed)).toEqual({ kind: "consume" });
    });

    it("queries Tab only for a valid non-continuation line", () => {
        expect(resolveCompletionKey(key("Tab"), baseContext)).toEqual({ kind: "query" });
        expect(resolveCompletionKey(key("Tab"), { ...baseContext, lineValid: false })).toEqual({ kind: "fallback-tab" });
        expect(resolveCompletionKey(key("Tab"), { ...baseContext, lineContinuation: true })).toEqual({
            kind: "fallback-tab",
        });
        expect(resolveCompletionKey(key("Tab"), { ...baseContext, canComplete: false })).toEqual({
            kind: "pass",
            dismissPopup: false,
        });
        expect(resolveCompletionKey(key("Tab", { shiftKey: true }), baseContext)).toEqual({
            kind: "pass",
            dismissPopup: false,
        });
    });

    it("closes a pending request on Escape and keeps ordinary shell repeats", () => {
        expect(resolveCompletionKey(key("Escape"), { ...baseContext, pending: true })).toEqual({ kind: "close" });
        expect(resolveCompletionKey(key("Escape"), baseContext)).toEqual({ kind: "pass", dismissPopup: false });
        expect(resolveCompletionKey(key("ArrowUp", { repeat: true }), baseContext)).toEqual({
            kind: "pass",
            dismissPopup: false,
        });
        expect(resolveCompletionKey(key("Enter", { repeat: true }), baseContext)).toEqual({
            kind: "pass",
            dismissPopup: false,
        });
    });
});

describe("suggestion replacement", () => {
    it("replaces a partial token at the end of the line and appends a space", () => {
        const state = lineState("dc lo", 5);
        const plan = planSuggestionAccept(makePopup(), 0, state);
        expect(plan).toEqual({ keys: "\x7f\x7flogs ", line: "dc logs ", cursor: 8 });
        const applied = applyTerminalInput(state, plan?.keys ?? "");
        expect(applied).toMatchObject({ line: "dc logs ", cursor: 8, valid: true });
        expect(plan?.keys).not.toMatch(/[\r\n]/);
    });

    it("replaces inside the line without adding a space", () => {
        const state = lineState("dc lo ps", 5);
        const popup = makePopup({
            snapshot: snapshotOf(state),
            suggestions: [logs],
        });
        const plan = planSuggestionAccept(popup, 0, state);
        expect(plan).toEqual({ keys: "\x7f\x7flogs", line: "dc logs ps", cursor: 7 });
        expect(applyTerminalInput(state, plan?.keys ?? "")).toMatchObject({ line: "dc logs ps", cursor: 7 });
    });

    it("moves back from a cursor after the token and preserves quotes", () => {
        const state = lineState('dc "we"', 7);
        const popup = makePopup({ snapshot: snapshotOf(state), start: 4, end: 6, suggestions: [web] });
        const plan = planSuggestionAccept(popup, 0, state);
        expect(plan).toEqual({ keys: "\x1b[D\x7f\x7fweb", line: 'dc "web"', cursor: 7 });
        expect(applyTerminalInput(state, plan?.keys ?? "")).toMatchObject({ line: 'dc "web"', cursor: 7 });
    });

    it("moves right when the cursor is before the replacement range", () => {
        const state = lineState("dc logs", 0);
        const popup = makePopup({ snapshot: snapshotOf(state), start: 3, end: 7, suggestions: [ps] });
        const plan = planSuggestionAccept(popup, 0, state);
        expect(plan).toEqual({
            keys: "\x1b[C\x1b[C\x1b[C\x1b[C\x1b[C\x1b[C\x1b[C\x7f\x7f\x7f\x7fps ",
            line: "dc ps ",
            cursor: 6,
        });
        expect(applyTerminalInput(state, plan?.keys ?? "")).toMatchObject({ line: "dc ps ", cursor: 6 });
    });

    it("keeps surrogate pairs intact when deleting and moving", () => {
        const state = lineState("dc 😀", 5);
        const popup = makePopup({ snapshot: snapshotOf(state), start: 3, end: 5, suggestions: [web] });
        const plan = planSuggestionAccept(popup, 0, state);
        expect(plan).toEqual({ keys: "\x7fweb ", line: "dc web ", cursor: 7 });
        expect(applyTerminalInput(state, plan?.keys ?? "")).toMatchObject({ line: "dc web ", cursor: 7 });

        const before = lineState("dc 😀", 3);
        const popupBefore = makePopup({ snapshot: snapshotOf(before), start: 3, end: 5, suggestions: [web] });
        const planBefore = planSuggestionAccept(popupBefore, 0, before);
        expect(planBefore).toEqual({ keys: "\x1b[C\x7fweb ", line: "dc web ", cursor: 7 });
        expect(applyTerminalInput(before, planBefore?.keys ?? "")).toMatchObject({ line: "dc web ", cursor: 7 });
    });

    it("appends a space only for a completed token at the end and never for paths", () => {
        expect(shouldAppendCompletionSpace("dc lo", 5, logs)).toBe(true);
        expect(shouldAppendCompletionSpace("dc lo ps", 5, logs)).toBe(false);
        expect(shouldAppendCompletionSpace("dc ", 3, logs)).toBe(true);
        expect(shouldAppendCompletionSpace("dc lo", 5, { ...logs, kind: "path", value: "alpha/compose.yaml" })).toBe(false);
        expect(buildSuggestionEditKeys("dc ", 3, 3, 3, { value: "ps", label: "ps", kind: "subcommand" })).toBe("ps ");
        expect(buildSuggestionEditKeys("dc ", 3, 3, 3, { value: "alpha/", label: "alpha/", kind: "path" })).toBe("alpha/");
    });

    it("refuses stale trackers, bad ranges, missing suggestions and unsafe values", () => {
        const state = lineState("dc lo", 5);
        const popup = makePopup();
        expect(planSuggestionAccept(popup, 0, lineState("dc lo", 5, true, 2))).toBeNull();
        expect(planSuggestionAccept(popup, 0, lineState("dc lox", 6))).toBeNull();
        expect(planSuggestionAccept(popup, 0, lineState("dc lo", 4))).toBeNull();
        expect(planSuggestionAccept(popup, 0, lineState("dc lo", 5, false))).toBeNull();
        expect(planSuggestionAccept(popup, 0, lineState("dc lo", 5, true, 1, true))).toBeNull();
        expect(planSuggestionAccept(popup, 1, state)).toBeNull();
        expect(planSuggestionAccept(makePopup({ start: 4, end: 3 }), 0, state)).toBeNull();
        expect(planSuggestionAccept(makePopup({ end: 99 }), 0, state)).toBeNull();

        const unsafe = makePopup({
            suggestions: [{ value: "x\r\nrm -rf /", label: "x", kind: "command" }],
        });
        expect(planSuggestionAccept(unsafe, 0, state)).toBeNull();
        expect(buildSuggestionEditKeys("dc lo", 5, 3, 5, { value: "two words", label: "", kind: "value" })).toBeNull();
        const splitPair = lineState("dc 😀", 5);
        expect(
            planSuggestionAccept(makePopup({ snapshot: snapshotOf(splitPair), start: 3, end: 4, suggestions: [web] }), 0, splitPair),
        ).toBeNull();
    });

    it("does not include command execution bytes", () => {
        const state = lineState("dc lo", 5);
        const plan = planSuggestionAccept(makePopup(), 0, state);
        expect(plan?.keys).not.toContain("\r");
        expect(plan?.keys).not.toContain("\n");
        expect(plan?.keys).not.toContain("\x03");
    });
});

describe("completion popup positioning", () => {
    const baseGeometry = {
        cursorX: 10,
        cursorY: 5,
        cols: 70,
        rows: 20,
        screenLeft: 10,
        screenTop: 10,
        screenWidth: 700,
        screenHeight: 300,
        containerWidth: 800,
        containerHeight: 400,
        popupWidth: 240,
        popupHeight: 120,
        gap: 4,
        margin: 8,
    };

    it("anchors below the cursor cell by default", () => {
        const placement = positionCompletionPopup(baseGeometry);
        expect(placement).toMatchObject({ left: 110, top: 104, side: "below", maxWidth: 784, maxHeight: 384 });
    });

    it("flips above when there is no room below", () => {
        const placement = positionCompletionPopup({ ...baseGeometry, cursorY: 19 });
        expect(placement.side).toBe("above");
        expect(placement.top).toBe(171);
    });

    it("clamps horizontally inside the container", () => {
        const placement = positionCompletionPopup({ ...baseGeometry, cursorX: 69 });
        expect(placement.left).toBe(552);
        expect(placement.side).toBe("below");
    });

    it("clamps both axes inside tiny containers", () => {
        const placement = positionCompletionPopup({
            ...baseGeometry,
            containerWidth: 200,
            containerHeight: 100,
            cursorX: 69,
            cursorY: 19,
        });
        expect(placement).toMatchObject({ left: 8, top: 8, maxWidth: 184, maxHeight: 84 });
    });

    it("accepts cursor coordinates at the cols/rows edge", () => {
        const placement = positionCompletionPopup({ ...baseGeometry, cursorX: 70, cursorY: 20 });
        expect(placement.left).toBe(552);
        expect(placement.side).toBe("above");
        expect(placement.top).toBe(186);
    });
});
