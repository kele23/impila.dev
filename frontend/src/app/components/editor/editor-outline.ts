/** Pure helpers for the compose outline and breadcrumb path (YAML only). */
import { isMap, isScalar, parseDocument, type Node } from "yaml";

export type OutlineKind = "service" | "volumes" | "networks";

export interface OutlineEntry {
    id: string;
    /** Service name, or the section keyword for volumes/networks. */
    name: string;
    kind: OutlineKind;
    /** Character offset of the key in the document, for reveal/jump. */
    offset: number;
    count?: number;
}

function scalarName(node: unknown): string | null {
    if (node && isScalar(node)) {
        const value = (node as { value?: unknown }).value;
        if (typeof value === "string" || typeof value === "number") {
            return String(value);
        }
    }
    return null;
}

function nodeOffset(node: unknown): number {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range ? range[0] : 0;
}

/** Services plus top-level volumes/networks sections, in document order. */
export function buildComposeOutline(text: string): OutlineEntry[] {
    if (!text.trim()) {
        return [];
    }
    let doc;
    try {
        doc = parseDocument(text);
    } catch {
        return [];
    }
    if (!doc || doc.errors.length > 0) {
        return [];
    }
    const root = doc.contents;
    if (!isMap(root)) {
        return [];
    }
    const entries: OutlineEntry[] = [];
    for (const pair of root.items) {
        const section = scalarName(pair.key as Node | null);
        if (!section) {
            continue;
        }
        if (section === "services" && isMap(pair.value)) {
            for (const service of pair.value.items) {
                const name = scalarName(service.key as Node | null);
                if (!name) {
                    continue;
                }
                entries.push({ id: "service:" + name,
                    name,
                    kind: "service",
                    offset: nodeOffset(service.key) });
            }
        } else if ((section === "volumes" || section === "networks") && isMap(pair.value)) {
            const count = pair.value.items.length;
            if (count > 0) {
                entries.push({ id: section,
                    name: section,
                    kind: section,
                    offset: nodeOffset(pair.key),
                    count });
            }
        }
    }
    return entries.sort((a, b) => a.offset - b.offset);
}

/**
 * Key path at a 1-based line (VS Code-style breadcrumb), without parsing the
 * document again: indentation gives the open mapping keys. Sequence items and
 * scalars do not add a segment; inline map items ("- key: value") do.
 */
export function yamlPathAtLine(text: string, lineNumber: number): string[] {
    const lines = text.split("\n");
    const limit = Math.max(1, Math.min(lines.length, Math.floor(lineNumber)));
    const stack: { indent: number; key: string }[] = [];
    for (let index = 0; index < limit; index++) {
        const line = lines[index] ?? "";
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#")) {
            continue;
        }
        const match = /^(\s*)(?:-\s+)?(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(?:\s|$)/.exec(line);
        if (!match) {
            continue;
        }
        const key = match[2] ?? match[3] ?? match[4];
        if (!key) {
            continue;
        }
        let indent = match[1].length;
        if (/^\s*-\s+/.test(line)) {
            indent += 2;
        }
        while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
            stack.pop();
        }
        stack.push({ indent,
            key });
    }
    return stack.map((item) => item.key);
}
