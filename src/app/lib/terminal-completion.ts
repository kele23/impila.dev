import { isSafeTerminalSuggestionValue, type TerminalSuggestion, type TerminalSuggestResponse } from "../../../common/terminal-suggest";
import { countCodePoints, isCodePointBoundary, type TerminalInputLine } from "./terminal-input-line";

/** What the user had typed when a Tab completion request was sent. */
export interface CompletionSnapshot {
    line: string;
    cursor: number;
    revision: number;
}

export interface CompletionRequest {
    id: number;
    snapshot: CompletionSnapshot;
}

/** A resolved (non-fallback) suggestion list for the current input line. */
export interface CompletionPopup {
    requestId: number;
    snapshot: CompletionSnapshot;
    /** Replacement range submitted by the backend, UTF-16 offsets. */
    start: number;
    end: number;
    suggestions: TerminalSuggestion[];
    selectedIndex: number;
}

export type CompletionFallbackReason = "error" | "fallback" | "empty" | "invalid";

export type CompletionResolution =
    | { kind: "ignore" }
    | { kind: "fallback"; reason: CompletionFallbackReason }
    | { kind: "show"; popup: CompletionPopup };

export interface SuggestionAcceptPlan {
    /** Shell input bytes that replace the tracked range and move the cursor. */
    keys: string;
    /** Input line after applying the replacement. */
    line: string;
    /** Cursor offset after applying the replacement, UTF-16 units. */
    cursor: number;
}

export interface CompletionPopupGeometry {
    cursorX: number;
    cursorY: number;
    cols: number;
    rows: number;
    /** Terminal grid origin relative to the popup's container. */
    screenLeft: number;
    screenTop: number;
    screenWidth: number;
    screenHeight: number;
    containerWidth: number;
    containerHeight: number;
    popupWidth: number;
    popupHeight: number;
    gap?: number;
    margin?: number;
}

export interface CompletionPopupPlacement {
    left: number;
    top: number;
    side: "below" | "above";
    maxWidth: number;
    maxHeight: number;
}

export function completionSnapshot(state: TerminalInputLine): CompletionSnapshot {
    return { line: state.line, cursor: state.cursor, revision: state.revision };
}

/** True while a response still belongs to the active (non-cancelled) request. */
export function isCurrentCompletionRequest(active: CompletionRequest | null, request: CompletionRequest): boolean {
    return active !== null && active.id === request.id;
}

export function isCompletionStale(request: CompletionRequest, current: TerminalInputLine): boolean {
    return (
        !current.valid ||
        current.continuation ||
        request.snapshot.revision !== current.revision ||
        request.snapshot.line !== current.line ||
        request.snapshot.cursor !== current.cursor
    );
}

/**
 * Turn a backend reply into a popup, a native-Tab fallback, or an ignore when
 * the line changed while the request was in flight.
 */
export function resolveCompletionResponse(
    request: CompletionRequest,
    response: TerminalSuggestResponse | null,
    current: TerminalInputLine,
): CompletionResolution {
    if (isCompletionStale(request, current)) {
        return { kind: "ignore" };
    }
    if (!response || response.ok !== true) {
        return { kind: "fallback", reason: "error" };
    }
    if (response.fallback) {
        return { kind: "fallback", reason: "fallback" };
    }
    if (!Array.isArray(response.suggestions) || response.suggestions.length === 0) {
        return { kind: "fallback", reason: "empty" };
    }
    const start = Number.isFinite(response.start) ? Math.trunc(response.start) : Number.NaN;
    const end = Number.isFinite(response.end) ? Math.trunc(response.end) : Number.NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > current.line.length) {
        return { kind: "fallback", reason: "invalid" };
    }
    if (!isCodePointBoundary(current.line, start) || !isCodePointBoundary(current.line, end)) {
        return { kind: "fallback", reason: "invalid" };
    }
    return {
        kind: "show",
        popup: {
            requestId: request.id,
            snapshot: request.snapshot,
            start,
            end,
            suggestions: response.suggestions,
            selectedIndex: 0,
        },
    };
}

/** Move the highlighted completion, wrapping at both ends. */
export function moveCompletionSelection(selectedIndex: number, delta: number, count: number): number {
    if (count <= 0) {
        return 0;
    }
    const base = Number.isFinite(selectedIndex) ? Math.trunc(selectedIndex) : 0;
    const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
    return (((base + step) % count) + count) % count;
}

export function clampCompletionSelection(index: number, count: number): number {
    if (count <= 0) {
        return 0;
    }
    const value = Number.isFinite(index) ? Math.trunc(index) : 0;
    return Math.max(0, Math.min(count - 1, value));
}

export interface CompletionKeyEvent {
    key: string;
    repeat?: boolean;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
}

export interface CompletionKeyContext {
    popupOpen: boolean;
    pending: boolean;
    /** True while a completion-sensitive key is held down after being handled. */
    suppressed: boolean;
    canComplete: boolean;
    lineValid: boolean;
    lineContinuation: boolean;
}

export type CompletionKeyAction =
    | { kind: "pass"; dismissPopup: boolean }
    | { kind: "consume" }
    | { kind: "close" }
    | { kind: "accept" }
    | { kind: "select"; delta: number }
    | { kind: "query" }
    | { kind: "fallback-tab" };

/**
 * Decide how a keydown should be handled before xterm sees it. Repeat
 * keydowns are ignored while the popup is open and after a completion key was
 * handled, so holding Tab cannot immediately accept a freshly opened popup and
 * holding Enter after an acceptance cannot submit the line.
 */
export function resolveCompletionKey(event: CompletionKeyEvent, context: CompletionKeyContext): CompletionKeyAction {
    const noModifiers = !event.ctrlKey && !event.metaKey && !event.altKey;
    if (context.suppressed) {
        return { kind: "consume" };
    }
    if (context.popupOpen) {
        if (event.repeat) {
            return { kind: "consume" };
        }
        if (event.key === "Escape") {
            return { kind: "close" };
        }
        if (event.key === "Tab" && event.shiftKey && noModifiers) {
            return { kind: "select", delta: -1 };
        }
        if (event.key === "Tab" && noModifiers) {
            return { kind: "accept" };
        }
        if (event.key === "Enter" && noModifiers) {
            return { kind: "accept" };
        }
        if (event.key === "ArrowDown" && noModifiers) {
            return { kind: "select", delta: 1 };
        }
        if (event.key === "ArrowUp" && noModifiers) {
            return { kind: "select", delta: -1 };
        }
        return { kind: "pass", dismissPopup: true };
    }
    if (event.key === "Escape" && context.pending) {
        return { kind: "close" };
    }
    if (event.key === "Tab" && noModifiers && !event.shiftKey) {
        if (!context.canComplete) {
            return { kind: "pass", dismissPopup: false };
        }
        if (!context.lineValid || context.lineContinuation) {
            return { kind: "fallback-tab" };
        }
        return { kind: "query" };
    }
    return { kind: "pass", dismissPopup: false };
}

/** A completed token at the end of the line gets a trailing space, except paths. */
export function shouldAppendCompletionSpace(line: string, end: number, suggestion: TerminalSuggestion): boolean {
    if (suggestion.kind === "path") {
        return false;
    }
    if (end !== line.length) {
        return false;
    }
    return !suggestion.value.endsWith(" ");
}

function cursorMovementKeys(from: number, to: number, line: string): string {
    if (to < from) {
        return "\x1b[D".repeat(countCodePoints(line.slice(to, from)));
    }
    if (to > from) {
        return "\x1b[C".repeat(countCodePoints(line.slice(from, to)));
    }
    return "";
}

/**
 * Shell bytes replacing [start, end) with the suggestion. The cursor moves to
 * the end of the range, deletes it with backspaces (never Ctrl+U), then types
 * the value. Values are re-checked against the safe-token pattern so a bad
 * reply can never emit control characters or execute a command.
 */
export function buildSuggestionEditKeys(
    line: string,
    cursor: number,
    start: number,
    end: number,
    suggestion: TerminalSuggestion,
): string | null {
    if (!isSafeTerminalSuggestionValue(suggestion.value)) {
        return null;
    }
    if (!isCodePointBoundary(line, cursor) || !isCodePointBoundary(line, start) || !isCodePointBoundary(line, end)) {
        return null;
    }
    if (start < 0 || end < start || end > line.length) {
        return null;
    }
    const replacement = shouldAppendCompletionSpace(line, end, suggestion) ? suggestion.value + " " : suggestion.value;
    const move = cursorMovementKeys(cursor, end, line);
    const backspaces = "\x7f".repeat(countCodePoints(line.slice(start, end)));
    return move + backspaces + replacement;
}

/** Plan accepting a suggestion, or null when the tracked line no longer matches. */
export function planSuggestionAccept(
    popup: CompletionPopup,
    selectedIndex: number,
    current: TerminalInputLine,
): SuggestionAcceptPlan | null {
    if (!current.valid || isCompletionStale({ id: popup.requestId, snapshot: popup.snapshot }, current)) {
        return null;
    }
    const suggestion = popup.suggestions[selectedIndex];
    if (!suggestion) {
        return null;
    }
    const line = current.line;
    const keys = buildSuggestionEditKeys(line, current.cursor, popup.start, popup.end, suggestion);
    if (keys === null) {
        return null;
    }
    const replacement = shouldAppendCompletionSpace(line, popup.end, suggestion) ? suggestion.value + " " : suggestion.value;
    return {
        keys,
        line: line.slice(0, popup.start) + replacement + line.slice(popup.end),
        cursor: popup.start + replacement.length,
    };
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

/**
 * Anchor the popup at the xterm cursor cell, flip above when there is no room
 * below, and clamp inside the terminal container so no teleport is needed.
 */
export function positionCompletionPopup(geometry: CompletionPopupGeometry): CompletionPopupPlacement {
    const margin = Math.max(0, geometry.margin ?? 8);
    const gap = Math.max(0, geometry.gap ?? 4);
    const cols = Math.max(1, geometry.cols);
    const rows = Math.max(1, geometry.rows);
    const maxWidth = Math.max(0, geometry.containerWidth - margin * 2);
    const maxHeight = Math.max(0, geometry.containerHeight - margin * 2);
    const width = Math.min(Math.max(0, geometry.popupWidth), maxWidth);
    const height = Math.min(Math.max(0, geometry.popupHeight), maxHeight);
    const cellWidth = geometry.screenWidth / cols;
    const cellHeight = geometry.screenHeight / rows;
    const cursorX = clamp(geometry.cursorX, 0, cols);
    const cursorY = clamp(geometry.cursorY, 0, rows);
    const anchorLeft = geometry.screenLeft + cursorX * cellWidth;
    const anchorTop = geometry.screenTop + cursorY * cellHeight;
    const left = clamp(anchorLeft, margin, Math.max(margin, geometry.containerWidth - margin - width));
    const belowTop = anchorTop + cellHeight + gap;
    const aboveTop = anchorTop - height - gap;
    let side: "below" | "above" = "below";
    let top = belowTop;
    if (belowTop + height > geometry.containerHeight - margin) {
        const aboveSpace = anchorTop - gap - margin;
        const belowSpace = geometry.containerHeight - margin - belowTop;
        if (aboveTop >= margin || aboveSpace > belowSpace) {
            side = "above";
            top = Math.max(margin, aboveTop);
        } else {
            top = Math.max(margin, Math.min(belowTop, geometry.containerHeight - margin - height));
        }
    }
    top = clamp(top, margin, Math.max(margin, geometry.containerHeight - margin - height));
    return { left, top, side, maxWidth, maxHeight };
}
