/**
 * Monaco bridges for the pure compose modules (P7). Same data as the
 * former CodeMirror integration: completions come from schema.ts, markers
 * from diagnostics.ts (translated through i18n), formatting from
 * format.ts (prettier, lazy chunk).
 */
import { monaco } from "../monaco-setup";
import { completionsFor, resolveContext, type CompletionOption } from "./schema";
import { collectDiagnostics } from "./diagnostics";
import { formatComposeText } from "./format";
import { i18n } from "../i18n";

const MARKER_OWNER = "dockge-compose";

const KIND_BY_TYPE : Record<CompletionOption["type"], monaco.languages.CompletionItemKind> = {
    key: monaco.languages.CompletionItemKind.Property,
    value: monaco.languages.CompletionItemKind.Value,
    name: monaco.languages.CompletionItemKind.EnumMember,
};

let completionRegistered = false;

/** Register the yaml completion provider once per page lifetime. */
export function registerComposeMonaco() {
    if (completionRegistered) {
        return;
    }
    completionRegistered = true;

    monaco.languages.registerCompletionItemProvider("yaml", {
        triggerCharacters: [ ":", " ", "-", "\n" ],
        provideCompletionItems(model, position) {
            const text = model.getValue();
            const lineText = model.getLineContent(position.lineNumber);
            const before = lineText.slice(0, position.column - 1);

            // Inside a comment there is nothing to complete (mirrors the old bridge).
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
                suggestions: options.map((o) => ({
                    label: o.label,
                    kind: KIND_BY_TYPE[o.type],
                    detail: o.detail,
                    // Keys and names take their colon with them; values stay plain.
                    insertText: o.type === "value" ? o.label : o.label + ":",
                    range,
                })),
            };
        },
    });
}

let timer : ReturnType<typeof setTimeout> | null = null;

function updateMarkers(model : monaco.editor.ITextModel) {
    const text = model.getValue();
    monaco.editor.setModelMarkers(model, MARKER_OWNER, collectDiagnostics(text).map((d) => {
        const a = model.getPositionAt(d.from);
        const b = model.getPositionAt(d.to);
        return {
            severity: d.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
            message: i18n.global.t(d.messageKey, d.params),
            startLineNumber: a.lineNumber,
            startColumn: a.column,
            endLineNumber: b.lineNumber,
            endColumn: b.column,
            owner: MARKER_OWNER,
        };
    }));
}

/** Live inline diagnostics for a compose model (350ms debounce, immediate first pass). */
export function attachComposeDiagnostics(model : monaco.editor.ITextModel) : monaco.IDisposable {
    updateMarkers(model);
    return model.onDidChangeContent(() => {
        if (timer) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => updateMarkers(model), 350);
    });
}

/**
 * Format the editor content in place using the prettier pipeline; keeps a
 * single undo step and the cursor visible.
 */
export async function formatComposeModel(editor : monaco.editor.IStandaloneCodeEditor) {
    const model = editor.getModel();
    if (!model) {
        return;
    }
    const res = await formatComposeText(model.getValue());
    if (res.ok && res.changed && typeof res.text === "string") {
        editor.executeEdits("dockge-format", [{
            range: model.getFullModelRange(),
            text: res.text,
            forceMoveMarkers: true,
        }]);
        editor.pushUndoStop();
    }
}
