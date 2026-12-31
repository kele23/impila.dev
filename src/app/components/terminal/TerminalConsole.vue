<template>
    <div ref="rootRef" class="term-console" :class="'term-console-' + mode">
        <div ref="hostRef" class="term-host"></div>
        <div
            v-if="completionPopup"
            ref="completionRef"
            :id="completionListId"
            class="term-completion"
            role="listbox"
            :aria-label="t('completion.listLabel')"
            :title="t('completion.hint')"
            :style="completionStyle"
            @mousedown.prevent
        >
            <div
                v-for="(suggestion, index) in completionPopup.suggestions"
                :id="completionOptionId(index)"
                :key="suggestion.value"
                class="term-completion-item"
                :class="{ 'is-selected': index === completionPopup.selectedIndex }"
                role="option"
                :aria-selected="index === completionPopup.selectedIndex ? 'true' : 'false'"
                @mousedown.prevent="acceptCompletion(index)"
                @mouseenter="hoverCompletion(index)"
            >
                <span class="term-completion-row">
                    <span class="term-completion-label">{{ suggestion.label || suggestion.value }}</span>
                    <span class="term-completion-kind">{{ completionKindLabel(suggestion.kind) }}</span>
                </span>
                <span v-if="suggestion.description" class="term-completion-desc">{{ suggestion.description }}</span>
            </div>
        </div>
        <div v-if="isCompletionMode()" class="term-completion-live" role="status" aria-live="polite">
            {{ completionAnnouncement }}
        </div>
        <div v-if="state === 'idle' || state === 'joining'" class="term-overlay term-overlay-connecting" role="status">
            <BaseSpinner size="sm" />
            <span>{{ t("terminalView.status.connecting") }}</span>
        </div>
        <div v-if="state === 'ended' || state === 'error' || state === 'disabled'" class="term-overlay term-overlay-ended" role="status">
            <span class="term-overlay-text">{{ statusText }}</span>
            <BaseButton size="sm" icon="rotate" @click="reconnect">{{
                state === "disabled" ? t("consolePage.retry") : t("terminalView.actions.reconnect")
            }}</BaseButton>
        </div>
        <TerminalSearchBar v-if="searchOpen" @find="handleFind" @close="closeSearch" />
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import type { IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import BaseButton from "../ui/BaseButton.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import TerminalSearchBar from "./TerminalSearchBar.vue";
import { copyText } from "./clipboard";
import { getTerminalTheme } from "./terminal-theme";
import type { ConsoleCheckRes, SearchPayload, TerminalJoinRes, TerminalMode, TerminalState } from "./terminal-types";
import { translateMessage, useI18n } from "../../lib/i18n";
import { agent, agentAck, connection, onAgentEvent, onEvent } from "../../lib/socket";
import { notifyAck } from "../../stores/toasts";
import { theme } from "../../stores/theme";
import type { BaseRes } from "../../lib/types";
import type { TerminalSuggestionKind, TerminalSuggestResponse } from "../../../../common/terminal-suggest";
import {
    applyTerminalInput,
    createTerminalInputLine,
    invalidateTerminalInputLine,
    type TerminalInputLine,
} from "../../lib/terminal-input-line";
import {
    clampCompletionSelection,
    completionSnapshot,
    isCurrentCompletionRequest,
    moveCompletionSelection,
    planSuggestionAccept,
    positionCompletionPopup,
    resolveCompletionKey,
    resolveCompletionResponse,
    type CompletionPopup,
    type CompletionRequest,
} from "../../lib/terminal-completion";
import { applyTerminalOutput, createTerminalOutputState, type TerminalOutputState } from "../../lib/terminal-output-modes";
import "./terminal.css";

const props = withDefaults(
    defineProps<{
        name: string;
        endpoint?: string;
        mode?: TerminalMode;
        stackName?: string;
        serviceName?: string;
        shell?: string;
        follow?: boolean;
        fontSize?: number;
        outputLabel?: string;
    }>(),
    {
        endpoint: "",
        mode: "logs",
        stackName: "",
        serviceName: "",
        shell: "bash",
        follow: true,
        fontSize: 12,
        outputLabel: "",
    },
);

const emit = defineEmits<{
    (e: "state", state: TerminalState): void;
    (e: "exit", exitCode: number | null): void;
    (e: "followOff"): void;
}>();

const { t } = useI18n();

const hostRef = ref<HTMLDivElement | null>(null);
const rootRef = ref<HTMLDivElement | null>(null);
const completionRef = ref<HTMLDivElement | null>(null);
const state = ref<TerminalState>("idle");
const errorText = ref("");
const exitCode = ref<number | null>(null);
const searchOpen = ref(false);
const completionPopup = ref<CompletionPopup | null>(null);
const completionLoading = ref(false);
const completionStyle = ref<Record<string, string>>({ left: "0px", top: "0px", visibility: "hidden" });

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let resizeFrame: number | null = null;
let connectTimer: number | null = null;
let contextMenuTarget: HTMLElement | null = null;
let mounted = false;
let active = false;
let sessionSeq = 0;
let lastRows = -1;
let lastCols = -1;
let lastInputErrorAt = 0;
let joinedLogs: { endpoint: string; stackName: string } | null = null;
const disposables: IDisposable[] = [];
let offWrite: (() => void) | null = null;
let offExit: (() => void) | null = null;
let offConnect: (() => void) | null = null;
let offDisconnect: (() => void) | null = null;
let lineTracker: TerminalInputLine = createTerminalInputLine();
let completionRequestSeq = 0;
let activeCompletionRequest: CompletionRequest | null = null;
const completionInstanceId = useId();
const completionOptionPrefix = `term-completion-${completionInstanceId}`;
const completionListId = `${completionOptionPrefix}-list`;
const suppressedRepeatKeys = new Set<string>();
let outputState: TerminalOutputState = createTerminalOutputState();
let terminalJoinedOnce = false;

const sessionKey = computed(() =>
    JSON.stringify([props.name, props.endpoint, props.mode, props.stackName, props.serviceName, props.shell]),
);

const statusText = computed(() => {
    if (state.value === "disabled") {
        return errorText.value || t("consolePage.disabledSettings");
    }
    if (state.value === "error") {
        return errorText.value || t("terminalView.status.joinFailed");
    }
    if (props.mode === "logs") {
        return t("terminalView.status.logsEnded");
    }
    if (exitCode.value !== null) {
        return t("terminalView.status.endedWithCode", { code: exitCode.value });
    }
    return t("terminalView.status.ended");
});

const completionAnnouncement = computed(() => {
    const popup = completionPopup.value;
    if (!popup) {
        return completionLoading.value ? t("completion.loading") : "";
    }
    const suggestion = popup.suggestions[popup.selectedIndex];
    if (!suggestion) {
        return "";
    }
    return t("completion.selected", {
        label: suggestion.label || suggestion.value,
        kind: completionKindLabel(suggestion.kind),
        position: popup.selectedIndex + 1,
        count: popup.suggestions.length,
    });
});

function completionOptionId(index: number): string {
    return `${completionOptionPrefix}-${index}`;
}

function completionKindLabel(kind: TerminalSuggestionKind): string {
    return t(`completion.kind.${kind}`);
}

function isInputMode(): boolean {
    return props.mode === "interactive" || props.mode === "console";
}

function isCompletionMode(): boolean {
    return props.mode === "console";
}

function consoleDisabledMessage(reason: string | undefined): string {
    return reason === "env-disabled" ? t("consolePage.disabledEnv") : t("consolePage.disabledSettings");
}

function canComplete(): boolean {
    return isCompletionMode() && active && connection.connected && state.value === "ready" && !!terminal && !outputState.alternateScreen;
}

function syncCompletionAria(): void {
    const textarea = terminal?.textarea;
    if (!textarea) {
        return;
    }
    const popup = completionPopup.value;
    if (!popup) {
        textarea.removeAttribute("aria-controls");
        textarea.removeAttribute("aria-owns");
        textarea.removeAttribute("aria-activedescendant");
        return;
    }
    textarea.setAttribute("aria-controls", completionListId);
    textarea.setAttribute("aria-owns", completionListId);
    if (popup.suggestions[popup.selectedIndex]) {
        textarea.setAttribute("aria-activedescendant", completionOptionId(popup.selectedIndex));
    } else {
        textarea.removeAttribute("aria-activedescendant");
    }
}

function absorbTerminalOutput(data: string): void {
    const wasAlternate = outputState.alternateScreen;
    outputState = applyTerminalOutput(outputState, data);
    if (outputState.alternateScreen !== wasAlternate) {
        lineTracker = invalidateTerminalInputLine(lineTracker);
    }
}

function handleHostKeyUp(event: KeyboardEvent): void {
    suppressedRepeatKeys.delete(event.key);
}

function clearSuppressedRepeatKeys(): void {
    suppressedRepeatKeys.clear();
}

function dismissCompletion(): void {
    if (completionPopup.value) {
        completionPopup.value = null;
        syncCompletionAria();
    }
}

function cancelCompletion(): void {
    activeCompletionRequest = null;
    completionLoading.value = false;
    completionPopup.value = null;
    syncCompletionAria();
}

function scrollCompletionOption(): void {
    const popup = completionPopup.value;
    const container = completionRef.value;
    if (!popup || !container) {
        return;
    }
    const option = container.children.item(popup.selectedIndex);
    if (!(option instanceof HTMLElement)) {
        return;
    }
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < container.scrollTop) {
        container.scrollTop = top;
    } else if (bottom > container.scrollTop + container.clientHeight) {
        container.scrollTop = bottom - container.clientHeight;
    }
}

function moveCompletionSelectionBy(delta: number): void {
    const popup = completionPopup.value;
    if (!popup) {
        return;
    }
    popup.selectedIndex = moveCompletionSelection(popup.selectedIndex, delta, popup.suggestions.length);
    syncCompletionAria();
    void nextTick(() => {
        scrollCompletionOption();
    });
}

function hoverCompletion(index: number): void {
    const popup = completionPopup.value;
    if (!popup || popup.suggestions.length === 0) {
        return;
    }
    popup.selectedIndex = clampCompletionSelection(index, popup.suggestions.length);
    syncCompletionAria();
}

function positionCompletionPopupDom(): void {
    const popup = completionPopup.value;
    const term = terminal;
    const root = rootRef.value;
    const host = hostRef.value;
    const popupEl = completionRef.value;
    if (!popup || !term || !root || !host || !popupEl) {
        dismissCompletion();
        return;
    }
    const container = root.getBoundingClientRect();
    const screen = host.querySelector<HTMLElement>(".xterm-screen");
    const grid = (screen ?? host).getBoundingClientRect();
    if (container.width <= 0 || container.height <= 0 || grid.width <= 0 || grid.height <= 0) {
        dismissCompletion();
        return;
    }
    const buffer = term.buffer.active;
    const placement = positionCompletionPopup({
        cursorX: buffer.cursorX,
        cursorY: buffer.cursorY,
        cols: term.cols,
        rows: term.rows,
        screenLeft: grid.left - container.left,
        screenTop: grid.top - container.top,
        screenWidth: grid.width,
        screenHeight: grid.height,
        containerWidth: container.width,
        containerHeight: container.height,
        popupWidth: popupEl.offsetWidth,
        popupHeight: popupEl.offsetHeight,
    });
    completionStyle.value = {
        left: `${placement.left}px`,
        top: `${placement.top}px`,
        visibility: "visible",
    };
}

function forwardTab(): void {
    sendInput("\t");
}

async function requestCompletion(): Promise<void> {
    if (!canComplete()) {
        return;
    }
    cancelCompletion();
    const snapshot = completionSnapshot(lineTracker);
    const request: CompletionRequest = { id: ++completionRequestSeq, snapshot };
    activeCompletionRequest = request;
    completionLoading.value = true;
    const response = await ackWithTimeout<TerminalSuggestResponse>(
        props.endpoint,
        "terminalSuggest",
        [props.name, snapshot.line, snapshot.cursor],
        1500,
    );
    if (!isCurrentCompletionRequest(activeCompletionRequest, request)) {
        return;
    }
    activeCompletionRequest = null;
    completionLoading.value = false;
    if (!mounted || !canComplete()) {
        return;
    }
    const resolution = resolveCompletionResponse(request, response, lineTracker);
    if (resolution.kind === "ignore") {
        return;
    }
    if (resolution.kind === "fallback") {
        forwardTab();
        return;
    }
    completionPopup.value = resolution.popup;
    syncCompletionAria();
    completionStyle.value = { left: "0px", top: "0px", visibility: "hidden" };
    void nextTick(() => {
        if (completionPopup.value?.requestId === resolution.popup.requestId) {
            positionCompletionPopupDom();
        }
    });
}

function acceptCompletion(index: number): void {
    const popup = completionPopup.value;
    if (!popup) {
        return;
    }
    const plan = planSuggestionAccept(popup, index, lineTracker);
    cancelCompletion();
    if (!plan) {
        forwardTab();
        return;
    }
    if (!active || !connection.connected) {
        return;
    }
    const nextTracker = applyTerminalInput(lineTracker, plan.keys);
    if (!nextTracker.valid || nextTracker.line !== plan.line || nextTracker.cursor !== plan.cursor) {
        forwardTab();
        return;
    }
    lineTracker = nextTracker;
    sendRawInput(plan.keys);
}

function handleCompletionKeyDown(event: KeyboardEvent): boolean | null {
    if (!isCompletionMode()) {
        return null;
    }
    const action = resolveCompletionKey(event, {
        popupOpen: completionPopup.value !== null,
        pending: activeCompletionRequest !== null,
        suppressed: suppressedRepeatKeys.has(event.key),
        canComplete: canComplete(),
        lineValid: lineTracker.valid,
        lineContinuation: lineTracker.continuation,
    });
    switch (action.kind) {
        case "pass":
            if (action.dismissPopup) {
                cancelCompletion();
            }
            return null;
        case "consume":
            event.preventDefault();
            return false;
        case "close":
            event.preventDefault();
            suppressedRepeatKeys.add(event.key);
            cancelCompletion();
            return false;
        case "accept": {
            event.preventDefault();
            suppressedRepeatKeys.add(event.key);
            const popup = completionPopup.value;
            if (popup) {
                acceptCompletion(popup.selectedIndex);
            }
            return false;
        }
        case "select":
            event.preventDefault();
            suppressedRepeatKeys.add(event.key);
            moveCompletionSelectionBy(action.delta);
            return false;
        case "query":
            event.preventDefault();
            suppressedRepeatKeys.add(event.key);
            void requestCompletion();
            return false;
        case "fallback-tab":
            event.preventDefault();
            suppressedRepeatKeys.add(event.key);
            forwardTab();
            return false;
    }
    return null;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
        window.setTimeout(resolve, ms);
    });
}

function updateState(next: TerminalState): void {
    if (state.value === next) {
        return;
    }
    state.value = next;
    emit("state", next);
}

function errorMessage(res: BaseRes, fallback: string): string {
    if (res.msg) {
        return translateMessage(res.msg, res.msgi18n === true);
    }
    return fallback;
}

function ackWithTimeout<T extends BaseRes>(endpoint: string, event: string, args: unknown[], timeoutMs: number): Promise<T | null> {
    return new Promise<T | null>((resolve) => {
        if (!connection.connected) {
            resolve(null);
            return;
        }
        let settled = false;
        const timer = window.setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(null);
        }, timeoutMs);
        void agentAck<T>(endpoint, event, ...args).then((res) => {
            if (settled) {
                return;
            }
            settled = true;
            window.clearTimeout(timer);
            resolve(res ?? null);
        });
    });
}

function applyTheme(): void {
    if (!terminal) {
        return;
    }
    terminal.options.theme = getTerminalTheme(theme.resolvedMode, !isInputMode());
}

function applyModeOptions(): void {
    const term = terminal;
    if (!term) {
        return;
    }
    const interactive = isInputMode();
    if (!isCompletionMode() && (completionPopup.value || activeCompletionRequest)) {
        cancelCompletion();
    }
    term.options.disableStdin = !interactive;
    term.options.cursorBlink = interactive;
    term.options.cursorInactiveStyle = interactive ? "outline" : "none";
    applyTheme();
}

function writeOutput(data: string): void {
    if (!terminal) {
        return;
    }
    terminal.write(data, () => {
        if (props.follow) {
            terminal?.scrollToBottom();
        }
    });
}

function fitAndResize(force = false): void {
    const term = terminal;
    const host = hostRef.value;
    if (!term || !host) {
        return;
    }
    const rect = host.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) {
        return;
    }
    if (isCompletionMode() && (completionPopup.value || activeCompletionRequest)) {
        cancelCompletion();
    }
    try {
        fitAddon?.fit();
    } catch {
        return;
    }
    if (!connection.connected || !props.name) {
        return;
    }
    if (force || term.rows !== lastRows || term.cols !== lastCols) {
        lastRows = term.rows;
        lastCols = term.cols;
        agent(props.endpoint, "terminalResize", props.name, term.rows, term.cols);
    }
}

function sendRawInput(data: string): boolean {
    if (!active || !connection.connected || !data) {
        return false;
    }
    // A successful terminalInput has no ack by contract; only error acks resolve.
    void agentAck<BaseRes>(props.endpoint, "terminalInput", props.name, data).then((res) => {
        if (res && !res.ok) {
            const now = Date.now();
            if (now - lastInputErrorAt > 2000) {
                lastInputErrorAt = now;
                notifyAck(res);
            }
        }
    });
    return true;
}

function sendInput(data: string): boolean {
    if (!active || !connection.connected || !data) {
        return false;
    }
    if (isCompletionMode()) {
        if (!outputState.alternateScreen) {
            lineTracker = applyTerminalInput(lineTracker, data);
        }
        cancelCompletion();
    }
    return sendRawInput(data);
}

function hasSelection(): boolean {
    return (terminal?.getSelection().length ?? 0) > 0;
}

function copySelection(): boolean {
    const term = terminal;
    const selection = term?.getSelection();
    if (!term || !selection) {
        return false;
    }
    void copyText(selection).then((ok) => {
        if (!ok) {
            console.error("Failed to copy the terminal selection");
        }
        term.focus();
    });
    return true;
}

function isCopyGesture(event: KeyboardEvent): boolean {
    if (event.key.toLowerCase() !== "c") {
        return false;
    }
    if (event.shiftKey && (event.ctrlKey || event.metaKey)) {
        return true;
    }
    if (event.metaKey && !event.ctrlKey && !event.shiftKey) {
        return true;
    }
    if (event.ctrlKey && !event.metaKey && !event.shiftKey) {
        return hasSelection();
    }
    return false;
}

async function pasteFromClipboard(): Promise<void> {
    if (!isInputMode()) {
        return;
    }
    try {
        const text = await navigator.clipboard.readText();
        if (text) {
            sendInput(text);
        }
    } catch (error) {
        console.error("Failed to read from the clipboard:", error);
    }
}

function onKeyDown(event: KeyboardEvent): boolean {
    if (event.type === "keyup") {
        if (isCompletionMode()) {
            suppressedRepeatKeys.delete(event.key);
        }
        return true;
    }
    if (event.type !== "keydown") {
        return true;
    }
    if (isCopyGesture(event)) {
        if (isCompletionMode()) {
            cancelCompletion();
        }
        return !copySelection();
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
        if (isCompletionMode()) {
            cancelCompletion();
        }
        openSearch();
        return false;
    }
    if (isInputMode() && event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "v") {
        if (isCompletionMode()) {
            cancelCompletion();
        }
        void pasteFromClipboard();
        return false;
    }
    if (isCompletionMode()) {
        const handled = handleCompletionKeyDown(event);
        if (handled !== null) {
            return handled;
        }
    }
    return true;
}

function handleContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (isCompletionMode()) {
        cancelCompletion();
    }
    if (hasSelection()) {
        copySelection();
    } else if (isInputMode()) {
        void pasteFromClipboard();
    }
}

function handleWrite(...args: unknown[]): void {
    const [name, data] = args;
    if (typeof name !== "string" || name !== props.name || !active || !terminal) {
        return;
    }
    if (typeof data !== "string" || data.length === 0) {
        return;
    }
    if (isCompletionMode()) {
        absorbTerminalOutput(data);
        cancelCompletion();
    }
    writeOutput(data);
}

function handleExit(...args: unknown[]): void {
    const [name, code] = args;
    if (name !== props.name) {
        return;
    }
    active = false;
    if (isCompletionMode()) {
        cancelCompletion();
        lineTracker = invalidateTerminalInputLine(lineTracker);
    }
    exitCode.value = typeof code === "number" ? code : null;
    updateState("ended");
    emit("exit", exitCode.value);
}

function leaveLogs(): void {
    if (!joinedLogs) {
        return;
    }
    if (connection.connected) {
        void agentAck(joinedLogs.endpoint, "leaveCombinedTerminal", joinedLogs.stackName);
    }
    joinedLogs = null;
}

async function startSession(): Promise<void> {
    const seq = ++sessionSeq;
    active = false;
    if (isCompletionMode()) {
        cancelCompletion();
        lineTracker = createTerminalInputLine();
    }
    if (!mounted || !terminal || !props.name) {
        return;
    }
    if (!connection.connected) {
        updateState("idle");
        return;
    }

    const endpoint = props.endpoint;
    const mode = props.mode;
    const name = props.name;
    const stackName = props.stackName;
    const serviceName = props.serviceName;
    const shell = props.shell || "bash";

    errorText.value = "";
    updateState("joining");

    for (let attempt = 0; attempt < 5; attempt++) {
        if (seq !== sessionSeq || !mounted || !connection.connected) {
            return;
        }
        if (mode === "logs") {
            if (!stackName) {
                errorText.value = t("terminalView.status.logsJoinFailed");
                updateState("error");
                return;
            }
            const prepared = await ackWithTimeout<BaseRes>(endpoint, "getStack", [stackName], 2500);
            if (seq !== sessionSeq || !mounted) {
                return;
            }
            if (!prepared) {
                await wait(250 + attempt * 200);
                continue;
            }
            if (!prepared.ok) {
                errorText.value = errorMessage(prepared, t("terminalView.status.logsJoinFailed"));
                updateState("error");
                return;
            }
            joinedLogs = {
                endpoint,
                stackName,
            };
        } else if (mode === "console") {
            const status = await ackWithTimeout<ConsoleCheckRes>(endpoint, "checkMainTerminal", [], 2500);
            if (seq !== sessionSeq || !mounted) {
                return;
            }
            if (!status) {
                await wait(250 + attempt * 200);
                continue;
            }
            if (!status.ok) {
                if (status.msg) {
                    errorText.value = errorMessage(status, t("terminalView.status.joinFailed"));
                    updateState("error");
                } else {
                    errorText.value = consoleDisabledMessage(status.reason);
                    updateState("disabled");
                }
                return;
            }
            // Allow time for the step-up modal when opening the host console.
            const created = await ackWithTimeout<BaseRes>(endpoint, "mainTerminal", [], 30000);
            if (seq !== sessionSeq || !mounted) {
                return;
            }
            if (!created) {
                await wait(250 + attempt * 200);
                continue;
            }
            if (!created.ok) {
                errorText.value = errorMessage(created, t("terminalView.status.joinFailed"));
                updateState("error");
                return;
            }
        } else {
            if (!stackName || !serviceName) {
                errorText.value = t("terminalView.status.joinFailed");
                updateState("error");
                return;
            }
            // Allow time for the step-up modal when opening a new interactive terminal.
            const created = await ackWithTimeout<BaseRes>(endpoint, "interactiveTerminal", [stackName, serviceName, shell], 30000);
            if (seq !== sessionSeq || !mounted) {
                return;
            }
            if (!created) {
                await wait(250 + attempt * 200);
                continue;
            }
            if (!created.ok) {
                errorText.value = errorMessage(created, t("terminalView.status.joinFailed"));
                updateState("error");
                return;
            }
        }

        const joined = await ackWithTimeout<TerminalJoinRes>(endpoint, "terminalJoin", [name], 2500);
        if (seq !== sessionSeq || !mounted) {
            return;
        }
        if (!joined) {
            await wait(200 + attempt * 150);
            continue;
        }
        if (!joined.ok) {
            errorText.value = errorMessage(joined, t("terminalView.status.joinFailed"));
            updateState("error");
            return;
        }

        terminal.reset();
        if (isCompletionMode()) {
            outputState = createTerminalOutputState();
            lineTracker = createTerminalInputLine();
        }
        active = true;
        const buffer = typeof joined.buffer === "string" ? joined.buffer : "";
        if (isCompletionMode()) {
            const hadPriorContent = buffer.length > 0 || terminalJoinedOnce;
            if (buffer) {
                absorbTerminalOutput(buffer);
                writeOutput(buffer);
            }
            if (hadPriorContent) {
                lineTracker = invalidateTerminalInputLine(lineTracker);
            }
            terminalJoinedOnce = true;
        } else if (buffer) {
            writeOutput(buffer);
        }
        lastRows = -1;
        lastCols = -1;
        fitAndResize(true);
        exitCode.value = null;
        updateState("ready");
        if (mode !== "logs") {
            window.requestAnimationFrame(() => {
                terminal?.focus();
            });
        }
        return;
    }

    if (seq === sessionSeq && mounted) {
        errorText.value = t("terminalView.status.connectionFailed");
        updateState("error");
    }
}

function restartSession(): void {
    if (!mounted) {
        return;
    }
    leaveLogs();
    sessionSeq++;
    active = false;
    exitCode.value = null;
    errorText.value = "";
    searchOpen.value = false;
    searchAddon?.clearDecorations();
    terminal?.reset();
    if (isCompletionMode()) {
        terminalJoinedOnce = false;
    }
    lastRows = -1;
    lastCols = -1;
    void startSession();
}

function handleConnect(): void {
    if (!mounted) {
        return;
    }
    if (connectTimer !== null) {
        window.clearTimeout(connectTimer);
    }
    connectTimer = window.setTimeout(() => {
        connectTimer = null;
        if (mounted) {
            void startSession();
        }
    }, 120);
}

function handleDisconnect(): void {
    active = false;
    if (isCompletionMode()) {
        cancelCompletion();
    }
    if (mounted && props.name && (state.value === "ready" || state.value === "joining")) {
        updateState("joining");
    }
}

function openSearch(): void {
    searchOpen.value = true;
}

function closeSearch(): void {
    searchOpen.value = false;
    searchAddon?.clearDecorations();
    terminal?.focus();
}

function handleFind(payload: SearchPayload): void {
    if (!searchAddon) {
        return;
    }
    if (!payload.term) {
        searchAddon.clearDecorations();
        return;
    }
    const options = {
        incremental: false,
        decorations: {
            matchOverviewRuler: theme.resolvedMode === "light" ? "#0a7ea4" : "#4cc2ff",
            activeMatchColorOverviewRuler: theme.resolvedMode === "light" ? "#0a7ea4" : "#4cc2ff",
        },
    };
    if (payload.forward) {
        searchAddon.findNext(payload.term, options);
    } else {
        searchAddon.findPrevious(payload.term, options);
    }
}

function clearView(): void {
    const term = terminal;
    if (!term) {
        return;
    }
    if (isCompletionMode()) {
        cancelCompletion();
    }
    if (props.mode === "logs") {
        term.reset();
    } else {
        term.clear();
        term.focus();
    }
}

function scrollToBottom(): void {
    terminal?.scrollToBottom();
}

function focus(): void {
    terminal?.focus();
}

function getText(): string {
    const term = terminal;
    if (!term) {
        return "";
    }
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index++) {
        const line = buffer.getLine(index);
        if (line) {
            lines.push(line.translateToString(true));
        }
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    return lines.join("\n");
}

async function copyAll(): Promise<boolean> {
    return await copyText(getText());
}

function reconnect(): void {
    if (!mounted || !terminal) {
        return;
    }
    if (!connection.connected) {
        updateState("joining");
        return;
    }
    void startSession();
}

function createTerminal(): void {
    const host = hostRef.value;
    if (!host) {
        return;
    }
    const interactive = isInputMode();
    const instance = new Terminal({
        fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
        fontSize: props.fontSize,
        lineHeight: 1.35,
        cursorBlink: interactive,
        cursorStyle: "bar",
        cursorInactiveStyle: interactive ? "outline" : "none",
        scrollback: 1000,
        disableStdin: !interactive,
        scrollOnUserInput: true,
        // Search decorations (match overview ruler) use the proposed decorations API.
        allowProposedApi: true,
        theme: getTerminalTheme(theme.resolvedMode, !interactive),
    });
    terminal = instance;
    fitAddon = new FitAddon();
    searchAddon = new SearchAddon();
    instance.loadAddon(fitAddon);
    instance.loadAddon(searchAddon);
    instance.loadAddon(new WebLinksAddon());
    instance.open(host);

    if (props.outputLabel) {
        instance.textarea?.setAttribute("aria-label", props.outputLabel);
    }

    instance.attachCustomKeyEventHandler(onKeyDown);
    disposables.push(
        instance.onData((data) => {
            if (isInputMode()) {
                sendInput(data);
            }
        }),
    );
    disposables.push(
        instance.onScroll((viewportY) => {
            if (isCompletionMode()) {
                cancelCompletion();
            }
            if (props.follow && viewportY < instance.buffer.active.baseY) {
                emit("followOff");
            }
        }),
    );

    contextMenuTarget = host;
    host.addEventListener("contextmenu", handleContextMenu);
    if (isCompletionMode()) {
        host.addEventListener("keyup", handleHostKeyUp);
    }

    resizeObserver = new ResizeObserver(() => {
        if (resizeFrame !== null) {
            return;
        }
        resizeFrame = window.requestAnimationFrame(() => {
            resizeFrame = null;
            fitAndResize();
        });
    });
    resizeObserver.observe(host);

    if (interactive) {
        instance.focus();
    }
}

onMounted(() => {
    mounted = true;
    createTerminal();
    if (isCompletionMode()) {
        window.addEventListener("blur", clearSuppressedRepeatKeys);
    }
    offWrite = onAgentEvent("terminalWrite", handleWrite);
    offExit = onAgentEvent("terminalExit", handleExit);
    offConnect = onEvent("connect", handleConnect);
    offDisconnect = onEvent("disconnect", handleDisconnect);
    fitAndResize();
    void startSession();
});

onBeforeUnmount(() => {
    mounted = false;
    sessionSeq++;
    active = false;
    if (isCompletionMode()) {
        cancelCompletion();
        clearSuppressedRepeatKeys();
    }
    window.removeEventListener("blur", clearSuppressedRepeatKeys);
    if (connectTimer !== null) {
        window.clearTimeout(connectTimer);
        connectTimer = null;
    }
    if (resizeFrame !== null) {
        window.cancelAnimationFrame(resizeFrame);
        resizeFrame = null;
    }
    offWrite?.();
    offExit?.();
    offConnect?.();
    offDisconnect?.();
    offWrite = null;
    offExit = null;
    offConnect = null;
    offDisconnect = null;
    leaveLogs();
    resizeObserver?.disconnect();
    resizeObserver = null;
    contextMenuTarget?.removeEventListener("contextmenu", handleContextMenu);
    contextMenuTarget?.removeEventListener("keyup", handleHostKeyUp);
    contextMenuTarget = null;
    for (const disposable of disposables) {
        disposable.dispose();
    }
    disposables.length = 0;
    terminal?.dispose();
    terminal = null;
    fitAddon = null;
    searchAddon = null;
});

watch(
    () => theme.resolvedMode,
    () => {
        applyTheme();
    },
);

watch(
    () => props.follow,
    (follow) => {
        if (follow) {
            terminal?.scrollToBottom();
        }
    },
);

watch(
    () => props.mode,
    () => {
        applyModeOptions();
    },
);

watch(sessionKey, () => {
    if (!mounted) {
        return;
    }
    restartSession();
});

defineExpose({
    scrollToBottom,
    clear: clearView,
    copyAll,
    getText,
    openSearch,
    focus,
    reconnect,
});
</script>

<style scoped>
.term-console {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    padding: 8px 10px 6px 12px;
    background: var(--term-bg);
    overflow: hidden;
}

.term-host {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    width: 100%;
}

.term-host :deep(.xterm) {
    width: 100%;
    height: 100%;
}

/* xterm 6 draws its own scrollbar inside .xterm-scrollable-element; the legacy
   .xterm-viewport is an empty sibling whose native scrollbars only add noise. */
.term-host :deep(.xterm-viewport) {
    display: none;
}

.term-overlay {
    position: absolute;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    background: var(--surface);
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.3;
}

.term-overlay-connecting {
    top: 10px;
    right: 12px;
}

.term-overlay-ended {
    left: 12px;
    right: 12px;
    bottom: 10px;
    justify-content: space-between;
    color: var(--ink);
}

.term-overlay-text {
    min-width: 0;
    overflow-wrap: anywhere;
}

.term-completion {
    position: absolute;
    z-index: 5;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 1px;
    width: min(340px, calc(100% - 16px));
    max-height: min(260px, calc(100% - 16px));
    padding: 4px;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface);
    color: var(--ink);
    box-shadow: var(--shadow-dropdown);
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.35;
}

.term-completion-item {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 1px;
    padding: 4px 7px;
    border-radius: var(--radius-control);
    cursor: pointer;
}

.term-completion-item.is-selected {
    background: var(--accent-soft);
    box-shadow: inset 2px 0 0 var(--accent);
}

.term-completion-row {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
}

.term-completion-label {
    min-width: 0;
    overflow: hidden;
    color: var(--ink);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.term-completion-kind {
    flex: none;
    margin-left: auto;
    padding: 0 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius-control);
    color: var(--muted);
    font-size: 9.5px;
    line-height: 1.5;
    letter-spacing: 0.04em;
    text-transform: uppercase;
}

.term-completion-desc {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 10.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.term-completion-live {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
}

@media (max-width: 767px) {
    .term-console {
        padding: 8px 8px 6px;
    }

    .term-overlay-connecting {
        top: 8px;
        right: 8px;
    }

    .term-overlay-ended {
        left: 8px;
        right: 8px;
        bottom: 8px;
    }

    .term-completion {
        width: min(300px, calc(100% - 16px));
        font-size: 12px;
    }

    .term-completion-item {
        padding: 6px 8px;
    }
}
</style>
