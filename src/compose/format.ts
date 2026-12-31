/**
 * Compose document formatting (P3 step 4) via prettier standalone with its
 * YAML plugin. The view lazy-imports this module so the ~1.5 MB formatter
 * stays out of the main bundle; keep it dependency-light and pure.
 *
 * Documents rejected by the editor's YAML parser (tabs, duplicate keys,
 * unclosed flow collections) fail before prettier is even loaded; prettier
 * alone accepts some of those and would report a misleading success.
 */
import { parseDocument } from "yaml";

type PrettierModule = { format: (source: string, options: Record<string, unknown>) => Promise<string> };

let loader: Promise<{ prettier: PrettierModule; yamlPlugin: unknown }> | null = null;

function load() {
    if (!loader) {
        loader = Promise.all([import("prettier/standalone"), import("prettier/plugins/yaml")]).then(([prettierModule, yamlModule]) => ({
            prettier: prettierModule as unknown as PrettierModule,
            yamlPlugin: yamlModule,
        }));
    }
    return loader;
}

export interface FormatResult {
    ok: boolean;
    text?: string;
    /** First line of the failure, when ok === false. */
    error?: string;
    changed?: boolean;
}

/**
 * Format compose text. Fails (without throwing) on invalid YAML so the
 * caller can decide to keep the original document.
 */
export async function formatComposeText(text: string): Promise<FormatResult> {
    try {
        const doc = parseDocument(text);
        if (doc.errors.length > 0) {
            const message = String(doc.errors[0].message ?? "Invalid YAML");
            return { ok: false, error: message.split("\n")[0] };
        }
        const { prettier, yamlPlugin } = await load();
        const out = await prettier.format(text, {
            parser: "yaml",
            plugins: [yamlPlugin],
            tabWidth: 2,
            printWidth: 110,
            endOfLine: "lf",
        });
        return { ok: true, text: out, changed: out !== text };
    } catch (err) {
        const message = String((err as Error)?.message ?? err);
        return { ok: false, error: message.split("\n")[0] };
    }
}
