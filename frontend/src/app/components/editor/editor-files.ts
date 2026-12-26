/** Pure helpers for the stack file editor: names, languages, error codes. */
import type { StackDirEntry } from "./editor-types";

/** Mirrors acceptedComposeFileNames in common/util-common.ts (pure, no dayjs import). */
export const ACCEPTED_COMPOSE_NAMES: readonly string[] = [
    "compose.yaml",
    "docker-compose.yaml",
    "docker-compose.yml",
    "compose.yml",
];

/** i18n key per machine-readable file API failure code (Discovery §3.4). */
export const FILE_ERROR_KEYS: Record<string, string> = {
    invalidStackName: "explorer.errors.invalidStackName",
    traversal: "explorer.errors.traversal",
    absolutePath: "explorer.errors.absolutePath",
    notDirectory: "explorer.errors.notDirectory",
    notFile: "explorer.errors.notFile",
    binary: "explorer.errors.binary",
    tooLarge: "explorer.errors.tooLarge",
    notFound: "explorer.errors.notFound",
    reservedName: "explorer.errors.reservedName",
    exists: "explorer.errors.exists",
    notEmpty: "explorer.errors.notEmpty",
    invalidName: "explorer.errors.invalidName",
    invalidContent: "editor.errors.invalidContent",
    validation: "editor.errors.validation",
    conflict: "editor.errors.conflict",
    timeout: "editor.errors.timeout",
    error: "explorer.errors.notFound",
};

export function fileErrorKey(code: string | undefined): string {
    return FILE_ERROR_KEYS[code ?? ""] ?? "explorer.errors.generic";
}

export function baseName(relPath: string): string {
    const index = relPath.lastIndexOf("/");
    return index === -1 ? relPath : relPath.slice(index + 1);
}

/** Root compose files are reserved: the stack save path owns them. */
export function isReservedRootName(rel: string): boolean {
    return !rel.includes("/") && ACCEPTED_COMPOSE_NAMES.includes(rel);
}

/** Monaco language id by path, mirroring the legacy explorer mapping. */
export function languageFor(relPath: string): string {
    const name = baseName(relPath).toLowerCase();
    if (name.endsWith(".yaml") || name.endsWith(".yml")) {
        return "yaml";
    }
    if (name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) {
        return "ini";
    }
    if (name.endsWith(".md") || name.endsWith(".markdown")) {
        return "markdown";
    }
    if (name.endsWith(".json")) {
        return "json";
    }
    if (name.endsWith(".py")) {
        return "python";
    }
    if (name.endsWith(".sh") || name.endsWith(".bash")) {
        return "shell";
    }
    if (name === "dockerfile" || name.startsWith("dockerfile.")) {
        return "dockerfile";
    }
    return "plaintext";
}

export function isYamlFile(relPath: string): boolean {
    return languageFor(relPath) === "yaml";
}

export interface FileBadge {
    label: string;
    tone: "yaml" | "env" | "muted";
}

/** Compact type tag for tree rows, like the A mockup (YAML / ENV / MD). */
export function fileBadge(relPath: string): FileBadge {
    const name = baseName(relPath).toLowerCase();
    if (name.endsWith(".yaml") || name.endsWith(".yml")) {
        return { label: "YAML",
            tone: "yaml" };
    }
    if (name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) {
        return { label: "ENV",
            tone: "env" };
    }
    if (name.endsWith(".md") || name.endsWith(".markdown")) {
        return { label: "MD",
            tone: "muted" };
    }
    const dot = name.lastIndexOf(".");
    if (dot > 0 && dot < name.length - 1) {
        return { label: name.slice(dot + 1).toUpperCase().slice(0, 4),
            tone: "muted" };
    }
    return { label: "",
        tone: "muted" };
}

/** Language label for the status bar (machine label, not translated). */
export function languageLabel(relPath: string): string {
    switch (languageFor(relPath)) {
        case "yaml":
            return "YAML";
        case "ini":
            return "ENV";
        case "markdown":
            return "MD";
        case "json":
            return "JSON";
        case "python":
            return "PY";
        case "shell":
            return "SH";
        case "dockerfile":
            return "DOCKER";
        default:
            return "TXT";
    }
}

export interface PathCheck {
    ok: boolean;
    /** Normalized relative path (create: path, rename: target path). */
    path: string;
    /** i18n key when ok is false. */
    errorKey?: string;
}

/** Validate a new file path before createStackFile (mirrors backend restrictions). */
export function validateNewPath(raw: string): PathCheck {
    const rel = raw.trim();
    if (rel === "" || rel.includes("\u0000")) {
        return { ok: false,
            path: rel,
            errorKey: "explorer.errors.invalidName" };
    }
    if (rel.startsWith("/")) {
        return { ok: false,
            path: rel,
            errorKey: "explorer.errors.absolutePath" };
    }
    const parts = rel.split("/");
    if (parts.some((part) => part === "" || part === ".")) {
        return { ok: false,
            path: rel,
            errorKey: "explorer.errors.invalidName" };
    }
    if (parts.some((part) => part === "..")) {
        return { ok: false,
            path: rel,
            errorKey: "explorer.errors.traversal" };
    }
    if (isReservedRootName(rel)) {
        return { ok: false,
            path: rel,
            errorKey: "explorer.errors.reservedName" };
    }
    return { ok: true,
        path: rel };
}

/** Validate an inline rename (the input is a file name, not a path). */
export function validateRename(rawName: string, fromRel: string): PathCheck {
    const name = rawName.trim();
    if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\u0000")) {
        return { ok: false,
            path: fromRel,
            errorKey: "explorer.errors.invalidName" };
    }
    if (isReservedRootName(fromRel)) {
        return { ok: false,
            path: fromRel,
            errorKey: "explorer.errors.reservedName" };
    }
    const slash = fromRel.lastIndexOf("/");
    const parent = slash === -1 ? "" : fromRel.slice(0, slash);
    const toRel = parent ? parent + "/" + name : name;
    if (isReservedRootName(toRel)) {
        return { ok: false,
            path: toRel,
            errorKey: "explorer.errors.reservedName" };
    }
    return { ok: true,
        path: toRel };
}

/** Prefer the stack compose file name, then any accepted compose name at the root. */
export function pickComposeEntry(entries: readonly StackDirEntry[], preferred: string): StackDirEntry | null {
    const files = entries.filter((entry) => !entry.isDirectory);
    if (preferred) {
        const exact = files.find((entry) => entry.name === preferred);
        if (exact) {
            return exact;
        }
    }
    for (const name of ACCEPTED_COMPOSE_NAMES) {
        const found = files.find((entry) => entry.name === name);
        if (found) {
            return found;
        }
    }
    return null;
}
