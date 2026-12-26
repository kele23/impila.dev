/**
 * Local Monaco bridge for the compose editor: A-style dark/light themes,
 * schema completions, inline diagnostics and pretty-print formatting.
 * Reuses the pure modules in src/compose and the existing monaco-setup.
 */
import { monaco } from "../../../monaco-setup";
import { collectDiagnostics, type ComposeDiagnostic } from "../../../compose/diagnostics";
import { completionsFor, resolveContext, type CompletionOption } from "../../../compose/schema";
import { translate } from "../../lib/i18n";

export { monaco };

const DARK_THEME = "dockge-dark";
const LIGHT_THEME = "dockge-light";
const MARKER_OWNER = "dockge-compose";

const KIND_BY_TYPE: Record<CompletionOption["type"], monaco.languages.CompletionItemKind> = {
    key: monaco.languages.CompletionItemKind.Property,
    value: monaco.languages.CompletionItemKind.Value,
    name: monaco.languages.CompletionItemKind.EnumMember,
};

let initialized = false;

function setUpMonaco(): void {
    if (initialized) {
        return;
    }
    initialized = true;

    // Direction A light palette (tokens from app/styles.css).
    monaco.editor.defineTheme(LIGHT_THEME, {
        base: "vs",
        inherit: true,
        rules: [
            { token: "comment",
                foreground: "6a7b8d",
                fontStyle: "italic" },
            { token: "key",
                foreground: "0b5cad" },
            { token: "string",
                foreground: "1a7f37" },
            { token: "number",
                foreground: "9a6700" },
            { token: "type",
                foreground: "1a7f37" },
            { token: "constant",
                foreground: "1a7f37" },
            { token: "variable",
                foreground: "9a6700" },
            { token: "operator",
                foreground: "4b5c6d" },
        ],
        colors: {
            "editor.background": "#ffffff",
            "editor.foreground": "#0f1720",
            "editorLineNumber.foreground": "#94a3b8",
            "editorLineNumber.activeForeground": "#0f1720",
            "editor.lineHighlightBackground": "#f1f5f9",
            "editor.selectionBackground": "#0a7ea433",
            "editor.inactiveSelectionBackground": "#0a7ea422",
            "editor.wordHighlightBackground": "#d9e1ea55",
            "editorCursor.foreground": "#0a7ea4",
            "editorWidget.background": "#ffffff",
            "editorWidget.border": "#d9e1ea",
            "editorSuggestWidget.background": "#ffffff",
            "editorSuggestWidget.selectedBackground": "#eef2f6",
            "editorSuggestWidget.border": "#d9e1ea",
            "editor.findWidgetBackground": "#eef2f6",
            "editorGutter.background": "#ffffff",
            "minimap.background": "#ffffff",
            "editorIndentGuide.background1": "#e2e8f0",
            "editorError.foreground": "#cf222e",
            "editorWarning.foreground": "#9a6700",
            "scrollbarSlider.background": "#cbd5e166",
            "scrollbarSlider.hoverBackground": "#94a3b844",
            "scrollbarSlider.activeBackground": "#64748b55",
        },
    });

    monaco.languages.registerCompletionItemProvider("yaml", {
        triggerCharacters: [ ":", " ", "-", "\n" ],
        provideCompletionItems(model, position) {
            const text = model.getValue();
            const lineText = model.getLineContent(position.lineNumber);
            const before = lineText.slice(0, position.column - 1);
            if (before.includes("#")) {
                return { suggestions: [] };
            }
            const ctx = resolveContext(text, position.lineNumber - 1, position.column - 1);
            const options = completionsFor(ctx, text);
            if (options.length === 0) {
                return { suggestions: [] };
            }
            const word = model.getWordUntilPosition(position);
            const range = {
                startLineNumber: position.lineNumber,
                endLineNumber: position.lineNumber,
                startColumn: word.startColumn,
                endColumn: word.endColumn,
            };
            return {
                suggestions: options.map((option) => ({
                    label: option.label,
                    kind: KIND_BY_TYPE[option.type],
                    detail: option.detail,
                    insertText: option.type === "value" ? option.label : option.label + ":",
                    range,
                })),
            };
        },
    });
}

export type ComposeEditorThemeMode = "dark" | "light";

/** Apply the matching Monaco theme; dockge-dark comes from monaco-setup. */
export function applyComposeEditorTheme(mode: ComposeEditorThemeMode): void {
    setUpMonaco();
    monaco.editor.setTheme(mode === "light" ? LIGHT_THEME : DARK_THEME);
}

export function makeComposeModelUri(stackName: string, relPath: string): monaco.Uri {
    const path = relPath.split("/").map((part) => encodeURIComponent(part)).join("/");
    return monaco.Uri.parse("inmemory://dockge/" + encodeURIComponent(stackName) + "/" + path);
}

function markersFor(model: monaco.editor.ITextModel, diagnostics: readonly ComposeDiagnostic[]): monaco.editor.IMarkerData[] {
    return diagnostics.map((diagnostic) => {
        const start = model.getPositionAt(Math.min(diagnostic.from, model.getValueLength()));
        const end = model.getPositionAt(Math.min(diagnostic.to, model.getValueLength()));
        return {
            severity: diagnostic.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
            message: translate(diagnostic.messageKey, diagnostic.params),
            startLineNumber: start.lineNumber,
            startColumn: start.column,
            endLineNumber: end.lineNumber,
            endColumn: end.column,
            owner: MARKER_OWNER,
        };
    });
}

export function applyComposeMarkers(model: monaco.editor.ITextModel, diagnostics: readonly ComposeDiagnostic[]): void {
    monaco.editor.setModelMarkers(model, MARKER_OWNER, markersFor(model, diagnostics));
}

export function clearComposeMarkers(model: monaco.editor.ITextModel): void {
    monaco.editor.setModelMarkers(model, MARKER_OWNER, []);
}

export function analyzeCompose(text: string): ComposeDiagnostic[] {
    return collectDiagnostics(text);
}

export interface ComposeFormatOutcome {
    ok: boolean;
    changed: boolean;
    error?: string;
}

/** Format the active YAML model in place as a single undo step (prettier is lazy-loaded). */
export async function formatComposeEditor(editor: monaco.editor.IStandaloneCodeEditor): Promise<ComposeFormatOutcome> {
    const model = editor.getModel();
    if (!model || model.getLanguageId() !== "yaml") {
        return { ok: true,
            changed: false };
    }
    let result;
    try {
        const { formatComposeText } = await import("../../../compose/format");
        result = await formatComposeText(model.getValue());
    } catch (error) {
        return { ok: false,
            changed: false,
            error: String((error as Error)?.message ?? error) };
    }
    if (!result.ok) {
        return { ok: false,
            changed: false,
            error: result.error };
    }
    if (!result.changed || result.text === undefined) {
        return { ok: true,
            changed: false };
    }
    editor.pushUndoStop();
    editor.executeEdits("dockge-format", [{
        range: model.getFullModelRange(),
        text: result.text,
        forceMoveMarkers: true,
    }]);
    editor.pushUndoStop();
    return { ok: true,
        changed: true };
}
