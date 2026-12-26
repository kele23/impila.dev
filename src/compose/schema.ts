import specJson from "./compose-spec.json";

/**
 * Compose-spec aware context resolution + completion candidates.
 *
 * Deliberately framework-free (no CodeMirror here) so it is unit-testable in
 * isolation — the editor bridge lives in Compose.vue and only adapts shapes.
 *
 * Vendored schema (pinned, see DESIGN of P3 in PLAN.md):
 *   https://raw.githubusercontent.com/compose-spec/compose-spec/main/schema/compose-spec.json
 *   fetched 2026-09-05, sha256 dc7fac51b105fdf340fcf9e356d92bd3d0e61a1d3635ebe15026d58febc96987
 *
 * The spec at this pin carries only 9 enums (many values moved to prose
 * descriptions), so common value sets are curated in VALUE_SUGGESTIONS below;
 * real enums are preferred when present.
 */

export type ComposePhase = "key" | "value";

export interface ComposeContext {
    /** Mapping keys from the document root down to the token at the cursor. */
    path : string[];
    phase : ComposePhase;
    /** True when the cursor sits on a "- item" line of a known list. */
    listItem : boolean;
}

export interface CompletionOption {
    label : string;
    type : "key" | "value" | "name";
    detail? : string;
}

interface JsonNode {
    type? : string | string[];
    properties? : Record<string, JsonNode>;
    patternProperties? : Record<string, JsonNode>;
    additionalProperties? : boolean | JsonNode;
    items? : JsonNode | JsonNode[];
    enum? : unknown[];
    $ref? : string;
    description? : string;
}

interface SpecRoot extends JsonNode {
    $defs? : Record<string, JsonNode>;
}

/** Members we merge when a schema branches via oneOf/anyOf. */
interface BranchingNode extends JsonNode {
    oneOf? : JsonNode[];
    anyOf? : JsonNode[];
}

/** Normalize the JSON Schema "type" field to a list of type names. */
function nodeTypes(node : JsonNode) : string[] {
    if (! node.type) {
        return [];
    }
    return Array.isArray(node.type) ? node.type : [ node.type ];
}

/**
 * Merge oneOf/anyOf branches (e.g. depends_on is list-of-strings OR a map)
 * into a single view: completion only cares about the union of keys/patterns,
 * never about validation semantics.
 */
function flatten(node : BranchingNode | undefined) : JsonNode | undefined {
    if (! node) {
        return undefined;
    }
    const branches = [ ...(node.oneOf ?? []), ...(node.anyOf ?? []) ];
    if (branches.length === 0) {
        return node;
    }
    const merged : BranchingNode = {
        properties: { ...node.properties },
        patternProperties: { ...node.patternProperties },
        type: [ ...new Set(nodeTypes(node)) ],
    };
    for (const raw of branches) {
        const branch = flatten(raw);
        if (! branch) {
            continue;
        }
        Object.assign(merged.properties ??= {}, branch.properties ?? {});
        Object.assign(merged.patternProperties ??= {}, branch.patternProperties ?? {});
        const bt = nodeTypes(branch);
        if (bt.length) {
            merged.type = [ ...new Set([ ...(Array.isArray(merged.type) ? merged.type : []), ...bt ]) ];
        }
    }
    return merged;
}

const spec = specJson as unknown as SpecRoot;

/** String values curated beyond the sparse schema enums (spec prose-sourced). */
const VALUE_SUGGESTIONS : Record<string, string[]> = {
    restart: [ "no", "always", "on-failure", "unless-stopped" ],
    pull_policy: [ "always", "missing", "build", "never" ],
    cgroup: [ "enabled", "disabled" ],
    action: [ "start" ],
    condition: [ "service_started", "service_healthy", "service_completed_successfully", "service_exists" ],
    recreate: [ "auto", "never" ],
    isolation: [ "default", "hyperv", "process" ],
    progress: [ "auto", "plain", "tty", "quiet" ],
    mode: [ "ingress", "host" ],
    format: [ "json", "pretty" ],
    // depends_on shorthand map values are handled via nested "condition"
};

/** Keys whose value/item completion should reuse names declared in the file. */
const NAME_SCOPES : Record<string, "services" | "volumes" | "networks"> = {
    depends_on: "services",
    volumes: "volumes",
    networks: "networks",
};

function followRef(node : JsonNode | undefined) : JsonNode | undefined {
    let current = node;
    const seen = new Set<string>();
    while (current && typeof current.$ref === "string") {
        if (seen.has(current.$ref)) {
            return undefined;
        }
        seen.add(current.$ref);
        const m = /^#\/\$defs\/(\w+)$/.exec(current.$ref);
        current = m ? spec.$defs?.[m[1]] : undefined;
    }
    return current;
}

function mapChildOf(node : JsonNode) : JsonNode | undefined {
    const patterns = node.patternProperties;
    if (! patterns) {
        return undefined;
    }
    // Named maps (services.<name>) use the first non-extension pattern.
    for (const key of Object.keys(patterns)) {
        if (! key.startsWith("^x-") && ! key.startsWith("^[xX]")) {
            return followRef(patterns[key]);
        }
    }
    return undefined;
}

function isNamedMap(node : JsonNode) : boolean {
    return node.patternProperties !== undefined && Object.keys(node.patternProperties ?? {}).length > 0 &&
        Object.keys(node.properties ?? {}).length === 0;
}

function descend(node : JsonNode | undefined, key : string) : JsonNode | undefined {
    node = flatten(followRef(node));
    if (! node) {
        return undefined;
    }
    const direct = node.properties?.[key];
    if (direct) {
        return flatten(followRef(direct));
    }
    const mapChild = mapChildOf(node);
    return mapChild ? flatten(followRef(mapChild)) : undefined;
}

function nodeAtPath(path : string[]) : JsonNode | undefined {
    let node : JsonNode | undefined = spec;
    for (const key of path) {
        node = descend(node, key);
    }
    return node;
}

function normalizeKey(raw : string) : string {
    return raw.trim().replace(/^["']|["']$/g, "");
}

const KEY_LINE = /^(\s*)(?:-\s+)?([^\s#:'"][^:]*?):(?:\s|$)/;

/**
 * Resolve the logical position (path + phase) from raw document text and a
 * line/col cursor. Purely indentation-based: sufficient for completion, never
 * a YAML validator.
 */
export function resolveContext(text : string, line : number, col : number) : ComposeContext {
    const lines = text.split("\n");
    const stack : { indent : number, key : string }[] = [];

    for (let i = 0; i < line && i < lines.length; i++) {
        const m = KEY_LINE.exec(lines[i]);
        if (! m) {
            continue;
        }
        const indent = m[1].length + (lines[i].slice(m[1].length).startsWith("-") ? 2 : 0);
        const key = normalizeKey(m[2]);
        while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
            stack.pop();
        }
        stack.push({ indent,
            key });
    }

    const before = (lines[line] ?? "").slice(0, col);
    const listItem = /^\s*-(\s|$)/.test(before);
    const m = KEY_LINE.exec(before);

    if (m) {
        return { path: [ ...stack.map((s) => s.key), normalizeKey(m[2]) ],
            phase: "value",
            listItem };
    }

    // Key phase: trailing partial word (if any) is stripped here and re-applied
    // as a filter by the editor bridge.
    const partial = /([^\s#:'"][^:]*?)$/.exec(before.replace(/-\s+$/, ""));
    let effective = before;
    if (partial) {
        effective = before.slice(0, before.length - partial[1].length);
    }
    const indentCur = (/^(\s*)/.exec(effective) ?? [ "", "" ])[1].length;
    // Rebuild path with indentation pruning (same rule as the loop above).
    const pruned : { indent : number, key : string }[] = [];
    for (const s of stack) {
        while (pruned.length > 0 && pruned[pruned.length - 1].indent >= s.indent) {
            pruned.pop();
        }
        pruned.push(s);
    }
    while (pruned.length > 0 && pruned[pruned.length - 1].indent >= indentCur) {
        pruned.pop();
    }
    return { path: pruned.map((s) => s.key),
        phase: "key",
        listItem };
}

/** Names declared under a top-level section (services/volumes/networks/...). */
export function collectNames(text : string, section : string) : string[] {
    const lines = text.split("\n");
    const names : string[] = [];
    let inSection = false;
    for (const raw of lines) {
        if (raw.match(/^\s*(#|$)/)) {
            continue;
        }
        if (raw.trim().startsWith("#")) {
            continue;
        }
        const top = /^(\S+):/.exec(raw);
        if (top) {
            inSection = top[1] === section;
            continue;
        }
        if (! inSection) {
            continue;
        }
        const child = /^ {2}([^\s#:'"][^:]*?):(?:\s|$)/.exec(raw);
        if (child) {
            names.push(normalizeKey(child[1]));
        }
    }
    return [ ...new Set(names) ];
}

function truncateDescription(s : string | undefined) : string | undefined {
    if (! s) {
        return undefined;
    }
    const clean = s.replace(/\s+/g, " ").trim();
    return clean.length > 70 ? clean.slice(0, 67) + "…" : clean;
}

function keyOptions(node : JsonNode) : CompletionOption[] {
    const options : CompletionOption[] = [];
    for (const [ key, child ] of Object.entries(node.properties ?? {})) {
        options.push({ label: key,
            type: "key",
            detail: truncateDescription(child.description) });
    }
    return options.sort((a, b) => a.label.localeCompare(b.label));
}

function valueOptions(node : JsonNode, leafKey : string) : CompletionOption[] {
    if (Array.isArray(node.enum)) {
        return node.enum.filter((v) => typeof v === "string").map((v) => ({ label: String(v),
            type: "value" as const }));
    }
    const curated = VALUE_SUGGESTIONS[leafKey];
    if (curated) {
        return curated.map((v) => ({ label: v,
            type: "value" as const }));
    }
    const types = nodeTypes(node);
    if (types.includes("boolean")) {
        return [{ label: "true",
            type: "value" }, { label: "false",
            type: "value" }];
    }
    return [];
}

/**
 * Candidates for a resolved context. text is needed for in-file name
 * references (depends_on → declared services, volumes items → named volumes…).
 */
export function completionsFor(ctx : ComposeContext, text : string) : CompletionOption[] {
    const { path, phase, listItem } = ctx;

    if (phase === "key") {
        if (path.length === 0) {
            return keyOptions(spec).filter((o) => o.label !== "$schema" && o.label !== "x-");
        }
        const node = nodeAtPath(path);
        if (! node) {
            return [];
        }
        if (isNamedMap(node)) {
            // Cursor at the "<name>:" level of a named map: free-form names.
            return [];
        }
        const out = keyOptions(node);
        if (path[path.length - 1] === "depends_on") {
            // shorthand list form: keys are service names
            return out;
        }
        return out;
    }

    // value phase: path ends at the property being assigned
    const leaf = path[path.length - 1];
    const parent = flatten(nodeAtPath(path.slice(0, -1)));
    const node = flatten(followRef(parent?.properties?.[leaf] ?? (parent ? mapChildOf(parent) : undefined)));

    const scope = NAME_SCOPES[leaf];
    if (scope && (listItem || path.length >= 2)) {
        const section = scope === "services" && leaf === "depends_on" ? "services" : scope;
        return collectNames(text, section).map((name) => ({ label: name,
            type: "name" as const }));
    }
    if (! node) {
        return [];
    }
    return valueOptions(node, leaf);
}
