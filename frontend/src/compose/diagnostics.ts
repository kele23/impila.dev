/**
 * Inline diagnostics for the compose editor (P3): parse errors and
 * reference validation, returned as absolute text ranges so the CodeMirror
 * linter and the i18n layer can consume them without this module knowing
 * about either. Pure — unit-tested in diagnostics.spec.ts.
 *
 * Validation mirrors what `docker compose` itself refuses to deploy:
 *  - depends_on targets must name a service declared in this file
 *  - named volumes referenced by a service must be declared at top level
 *  - networks referenced by a service must be declared at top level
 * (external volumes/networks still require a top-level declaration, so the
 * rules hold; bind paths are skipped by their "./", "/" or "~" prefix.)
 */
import { parseDocument, isMap, isScalar, isSeq, type Node, type Pair } from "yaml";

export type DiagnosticSeverity = "error" | "warning";

export interface ComposeDiagnostic {
    from: number;
    to: number;
    severity: DiagnosticSeverity;
    /** i18n key; the view translates it with `params`. */
    messageKey: string;
    params: Record<string, string>;
}

interface Spot {
    value: string;
    from: number;
    to: number;
}

/** A string scalar as text + document range, or null. */
function spot(node : Node | null) : Spot | null {
    if (node && isScalar(node) && typeof node.value === "string") {
        return { value: node.value,
            from: node.range[0],
            to: node.range[1] };
    }
    return null;
}

/** Value node for a literal key of a mapping, or null. */
function valueOf(map : unknown, key : string) : Node | null {
    if (!isMap(map)) {
        return null;
    }
    for (const pair of map.items as Pair[]) {
        const k = spot(pair.key as Node | null);
        if (k && k.value === key) {
            return pair.value as Node | null;
        }
    }
    return null;
}

function keySpots(node : unknown) : Spot[] {
    const spots : Spot[] = [];
    if (isMap(node)) {
        for (const pair of (node as ReturnType<typeof isMap>).items) {
            const k = spot(pair.key as Node | null);
            if (k) {
                spots.push(k);
            }
        }
    }
    return spots;
}

function add(list : ComposeDiagnostic[], severity : DiagnosticSeverity, from : number, to : number, messageKey : string, params : Record<string, string> = {}) {
    list.push({ from,
        to: Math.max(to, from + 1),
        severity,
        messageKey,
        params });
}

/** depends_on: list of names | map name -> { condition }. */
function checkDependsOn(service : string, node : Node | null, known : Set<string>, out : ComposeDiagnostic[]) {
    const targets : Spot[] = [];
    if (isSeq(node)) {
        for (const item of (node as ReturnType<typeof isSeq>).items) {
            const s = spot(item as Node | null);
            if (s) {
                targets.push(s);
            }
        }
    } else if (isMap(node)) {
        targets.push(...keySpots(node));
    }
    for (const t of targets) {
        if (!known.has(t.value)) {
            add(out, "error", t.from, t.to, "composeDiag.undefinedService", { name: t.value,
                service });
        }
    }
}

/** Service volumes entry "name:/path[:mode]"; null for bind paths / long form. */
function namedVolume(spotValue : Spot) : { name : string; to : number } | null {
    const idx = spotValue.value.indexOf(":");
    if (idx <= 0) {
        return null;
    }
    const name = spotValue.value.slice(0, idx);
    // Named volumes must match [a-zA-Z0-9][a-zA-Z0-9_.-]* (docker reference
    // grammar); anything else is a path — including "$VAR/..." and ".../${V}/..."
    // host binds, which never need a top-level declaration.
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
        return null;
    }
    return { name,
        to: spotValue.from + idx };
}

function checkVolumes(service : string, node : Node | null, declared : Set<string>, out : ComposeDiagnostic[]) {
    if (!isSeq(node)) {
        return;
    }
    for (const item of (node as ReturnType<typeof isSeq>).items) {
        const s = spot(item as Node | null);
        if (!s) {
            continue;
        }
        const ref = namedVolume(s);
        if (ref && !declared.has(ref.name)) {
            add(out, "error", s.from, ref.to, "composeDiag.undefinedVolume", { name: ref.name,
                service });
        }
    }
}

/** networks: list of names | map name -> per-service config. */
function checkNetworks(service : string, node : Node | null, declared : Set<string>, out : ComposeDiagnostic[]) {
    const targets : Spot[] = [];
    if (isSeq(node)) {
        for (const item of (node as ReturnType<typeof isSeq>).items) {
            const s = spot(item as Node | null);
            if (s) {
                targets.push(s);
            }
        }
    } else if (isMap(node)) {
        targets.push(...keySpots(node));
    }
    for (const t of targets) {
        if (!declared.has(t.value)) {
            add(out, "error", t.from, t.to, "composeDiag.undefinedNetwork", { name: t.value,
                service });
        }
    }
}

/**
 * Collect diagnostics for a compose document. Parse errors short-circuit
 * the reference checks — nothing is trustworthy while the YAML is broken.
 */
export function collectDiagnostics(text : string) : ComposeDiagnostic[] {
    const out : ComposeDiagnostic[] = [];
    if (!text.trim()) {
        return out;
    }

    const doc = parseDocument(text);
    for (const err of doc.errors) {
        const [ from, to ] = err.pos ?? [ 0, 1 ];
        const firstLine = String(err.message).split("\n")[0];
        add(out, "error", from, to, "composeDiag.parseError", { message: firstLine });
    }
    if (out.length) {
        return out;
    }

    const root = doc.contents;
    if (!isMap(root)) {
        return out;
    }
    const rootMap = root as ReturnType<typeof isMap>;
    const services = valueOf(rootMap, "services");
    const declaredVolumes = new Set(keySpots(valueOf(rootMap, "volumes")).map(s => s.value));
    const declaredNetworks = new Set(keySpots(valueOf(rootMap, "networks")).map(s => s.value));

    if (!isMap(services) || (services as ReturnType<typeof isMap>).items.length === 0) {
        const from = (services as Node | null)?.range?.[0] ?? rootMap.range[0];
        add(out, "warning", from, from + 1, "composeDiag.noServices");
        return out;
    }

    const knownServices = new Set(keySpots(services).map(s => s.value));
    for (const pair of (services as ReturnType<typeof isMap>).items) {
        const name = spot(pair.key as Node | null);
        const body = pair.value as Node | null;
        if (!name || !isMap(body)) {
            continue;
        }
        checkDependsOn(name.value, valueOf(body, "depends_on"), knownServices, out);
        checkVolumes(name.value, valueOf(body, "volumes"), declaredVolumes, out);
        checkNetworks(name.value, valueOf(body, "networks"), declaredNetworks, out);
    }

    return out.sort((a, b) => a.from - b.from);
}
