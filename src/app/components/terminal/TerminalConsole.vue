<template>
    <div class="term-console" :class="'term-console-' + mode">
        <div ref="hostRef" class="term-host"></div>
        <div v-if="state === 'idle' || state === 'joining'" class="term-overlay term-overlay-connecting" role="status">
            <BaseSpinner size="sm" />
            <span>{{ t("terminalView.status.connecting") }}</span>
        </div>
        <div v-if="state === 'ended' || state === 'error'" class="term-overlay term-overlay-ended" role="status">
            <span class="term-overlay-text">{{ statusText }}</span>
            <BaseButton size="sm" icon="rotate" @click="reconnect">{{ t("terminalView.actions.reconnect") }}</BaseButton>
        </div>
        <TerminalSearchBar v-if="searchOpen" @find="handleFind" @close="closeSearch" />
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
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
import type { SearchPayload, TerminalJoinRes, TerminalMode, TerminalState } from "./terminal-types";
import { translateMessage, useI18n } from "../../lib/i18n";
import { agent, agentAck, connection, onAgentEvent, onEvent } from "../../lib/socket";
import { notifyAck } from "../../stores/toasts";
import { theme } from "../../stores/theme";
import type { BaseRes } from "../../lib/types";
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
const state = ref<TerminalState>("idle");
const errorText = ref("");
const exitCode = ref<number | null>(null);
const searchOpen = ref(false);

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

const sessionKey = computed(() =>
    JSON.stringify([props.name, props.endpoint, props.mode, props.stackName, props.serviceName, props.shell]),
);

const statusText = computed(() => {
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
    terminal.options.theme = getTerminalTheme(theme.resolvedMode, props.mode !== "interactive");
}

function applyModeOptions(): void {
    const term = terminal;
    if (!term) {
        return;
    }
    const interactive = props.mode === "interactive";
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

function sendInput(data: string): void {
    if (!active || !connection.connected || !data) {
        return;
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
    if (props.mode !== "interactive") {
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
    if (event.type !== "keydown") {
        return true;
    }
    if (isCopyGesture(event)) {
        return !copySelection();
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
        openSearch();
        return false;
    }
    if (props.mode === "interactive" && event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "v") {
        void pasteFromClipboard();
        return false;
    }
    return true;
}

function handleContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (hasSelection()) {
        copySelection();
    } else if (props.mode === "interactive") {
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
    writeOutput(data);
}

function handleExit(...args: unknown[]): void {
    const [name, code] = args;
    if (name !== props.name) {
        return;
    }
    active = false;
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
        active = true;
        const buffer = typeof joined.buffer === "string" ? joined.buffer : "";
        if (buffer) {
            writeOutput(buffer);
        }
        lastRows = -1;
        lastCols = -1;
        fitAndResize(true);
        exitCode.value = null;
        updateState("ready");
        if (mode === "interactive") {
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
    const interactive = props.mode === "interactive";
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
            if (props.mode === "interactive") {
                sendInput(data);
            }
        }),
    );
    disposables.push(
        instance.onScroll((viewportY) => {
            if (props.follow && viewportY < instance.buffer.active.baseY) {
                emit("followOff");
            }
        }),
    );

    contextMenuTarget = host;
    host.addEventListener("contextmenu", handleContextMenu);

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
}
</style>
