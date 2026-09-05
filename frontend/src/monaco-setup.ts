/// <reference types="vite/client" />
/**
 * Monaco bootstrap (P7): self-hosted ESM build with local workers and the
 * dockge-dark theme derived from the DESIGN tokens in style.css. Import
 * this module for its side effects through MonacoEditor.vue so the editor
 * stays inside the lazy chunks of the pages that actually use it.
 */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

type WorkerCtor = new () => Worker;

const languageWorkers : Record<string, WorkerCtor> = {
    json: JsonWorker,
    css: CssWorker,
    scss: CssWorker,
    less: CssWorker,
    html: HtmlWorker,
    handlebars: HtmlWorker,
    razor: HtmlWorker,
    typescript: TsWorker,
    javascript: TsWorker,
};

(globalThis as { MonacoEnvironment ?: monaco.Environment }).MonacoEnvironment = {
    getWorker(_workerId : string, label : string) : Worker {
        const Ctor = languageWorkers[label] ?? EditorWorker;
        return new Ctor();
    },
};

// Token colors are the DESIGN palette without the leading # (monaco format).
monaco.editor.defineTheme("dockge-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
        { token: "comment",
            foreground: "64748b",
            fontStyle: "italic" },
        { token: "key",
            foreground: "38bdf8" },
        { token: "string",
            foreground: "a5d6ff" },
        { token: "number",
            foreground: "f59e0b" },
        { token: "type",
            foreground: "4ade80" },
        { token: "constant",
            foreground: "4ade80" },
    ],
    colors: {
        "editor.background": "#0b0f14",
        "editor.foreground": "#e2e8f0",
        "editorLineNumber.foreground": "#3c4c63",
        "editorLineNumber.activeForeground": "#8fa0b3",
        "editor.lineHighlightBackground": "#131c28",
        "editor.selectionBackground": "#38bdf833",
        "editor.wordHighlightBackground": "#22304555",
        "editorCursor.foreground": "#38bdf8",
        "editorWidget.background": "#131c28",
        "editorWidget.border": "#223045",
        "editorSuggestWidget.background": "#131c28",
        "editorSuggestWidget.selectedBackground": "#1a2534",
        "editorSuggestWidget.border": "#223045",
        "editor.findWidgetBackground": "#1a2534",
        "editorGutter.background": "#0b0f14",
        "minimap.background": "#0b0f14",
        "editorIndentGuide.background1": "#223045",
        "editorError.foreground": "#f87171",
        "editorWarning.foreground": "#fbbf24",
        "diffEditor.insertedTextBackground": "#22c55e22",
        "diffEditor.removedTextBackground": "#ef444422",
    },
});

monaco.editor.setTheme("dockge-dark");

export { monaco };
