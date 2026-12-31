import { promises as fs } from "node:fs";
import * as path from "node:path";
import yaml from "yaml";
import {
    analyzeTerminalLine,
    emptyTerminalSuggestResponse,
    mergeTerminalSuggestions,
    suggestTerminalContext,
    TERMINAL_SUGGEST_MAX_LINE_LENGTH,
    type TerminalContext,
    type TerminalSuggestion,
    type TerminalSuggestionKind,
    type TerminalSuggestKnowledge,
    type TerminalSuggestResponse,
} from "../../common/terminal-suggest";
import { acceptedComposeFileNames } from "../../common/util-common";
import { isShellContinuation } from "../../common/terminal-continuation";
import type { UserRow } from "../db/repositories";
import { DockerCompletionOptions, DockerCompletionService } from "./docker-completion";
import { MainTerminal, type Terminal } from "./terminals";

export const DEFAULT_STACK_CACHE_TTL_MS = 2000;
export const DEFAULT_COMPOSE_CACHE_TTL_MS = 5000;
const MAX_STACK_ENTRIES_IN_CACHE = 8;
const MAX_COMPOSE_CACHE_ENTRIES = 128;
const MAX_SERVICES_PER_FILE = 500;
const MAX_SERVICES_FOR_SUGGESTIONS = 200;

export interface TerminalSuggestRuntime {
    config: { stacksDir: string };
    authz: { canViewStack(user: UserRow, endpoint: string, stackName: string): boolean };
    getTerminalStack(terminalName: string): { endpoint: string; stackName: string } | undefined;
}

export interface TerminalSuggestInput {
    terminal: Terminal;
    terminalName: string;
    line: string;
    cursor: number;
    /** Endpoint owning the terminal (local node "" or paired node id). */
    endpoint: string;
    /** Active user for ACL filtering; undefined for authenticated peer tunnels. */
    user?: UserRow;
}

export interface TerminalSuggestServiceOptions {
    dockerCompletion?: DockerCompletionService;
    docker?: DockerCompletionOptions;
    platform?: NodeJS.Platform;
    readLink?: (path: string) => Promise<string>;
    readProcStat?: (path: string) => Promise<string>;
    now?: () => number;
    stackCacheTtlMs?: number;
    composeCacheTtlMs?: number;
}

export interface StackEntry {
    name: string;
    composeFileName: string;
    composeFilePath: string;
    dir: string;
}

export interface MainTerminalCwdSource {
    ptyProcess?: { pid?: number };
    workingDirectory: string;
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeForCompare(value: string, caseInsensitive: boolean): string {
    return caseInsensitive ? value.toLowerCase() : value;
}

/** True when a path.relative() result stays strictly below the root. */
export function relativeIsContained(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, "/");
    if (normalized === "" || normalized === ".") {
        return false;
    }
    if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        return false;
    }
    if (normalized.split("/").includes("..")) {
        return false;
    }
    return true;
}

/** First path segment of a contained relative path (the stack directory name). */
export function stackNameFromRelative(relativePath: string): string | undefined {
    if (!relativeIsContained(relativePath)) {
        return undefined;
    }
    const parts = relativePath
        .replace(/\\/g, "/")
        .split("/")
        .filter((part) => part.length > 0);
    const first = parts[0];
    if (!first || first === "." || first === ".." || first.includes("\u0000")) {
        return undefined;
    }
    return first;
}

export function isContainedRealPath(rootReal: string, candidateReal: string, caseInsensitive = process.platform === "win32"): boolean {
    const root = normalizeForCompare(path.resolve(rootReal), caseInsensitive);
    const candidate = normalizeForCompare(path.resolve(candidateReal), caseInsensitive);
    if (root === candidate) {
        return true;
    }
    return relativeIsContained(path.relative(root, candidate));
}

function isSafeStackEntryName(name: string): boolean {
    return name.length > 0 && !name.startsWith(".") && /^[A-Za-z0-9._-]+$/.test(name);
}

async function findComposeFilePath(rootReal: string, stackDirReal: string): Promise<{ fileName: string; filePath: string } | undefined> {
    for (const fileName of acceptedComposeFileNames) {
        const candidate = path.join(stackDirReal, fileName);
        try {
            const real = await fs.realpath(candidate);
            if (!isContainedRealPath(rootReal, real)) {
                continue;
            }
            const stat = await fs.stat(real);
            if (stat.isFile()) {
                return { fileName, filePath: real };
            }
        } catch {
            // Try the next accepted compose file name.
        }
    }
    return undefined;
}

async function resolveStackDir(
    rootReal: string,
    stackName: string,
): Promise<{ dir: string; composeFileName: string; composeFilePath: string } | undefined> {
    if (!isSafeStackEntryName(stackName)) {
        return undefined;
    }
    try {
        const realDir = await fs.realpath(path.join(rootReal, stackName));
        if (!isContainedRealPath(rootReal, realDir)) {
            return undefined;
        }
        const stat = await fs.stat(realDir);
        if (!stat.isDirectory()) {
            return undefined;
        }
        const compose = await findComposeFilePath(rootReal, realDir);
        if (!compose) {
            return undefined;
        }
        return { dir: realDir, composeFileName: compose.fileName, composeFilePath: compose.filePath };
    } catch {
        return undefined;
    }
}

export interface StackDirectoryResolution {
    stackName?: string;
    isStacksRoot: boolean;
}

/**
 * Resolve a live directory to a stack directly below the stacks root. Uses
 * realpath containment on both the directory and the stack directory so a
 * symlink or ".." cannot escape the stacks root.
 */
export async function resolveStackFromDirectory(stacksDir: string, directory: string): Promise<StackDirectoryResolution> {
    let rootReal: string;
    let dirReal: string;
    try {
        rootReal = await fs.realpath(stacksDir);
        dirReal = await fs.realpath(directory);
    } catch {
        return { isStacksRoot: false };
    }
    const caseInsensitive = process.platform === "win32";
    if (normalizeForCompare(rootReal, caseInsensitive) === normalizeForCompare(dirReal, caseInsensitive)) {
        return { isStacksRoot: true };
    }
    let relative = path.relative(rootReal, dirReal);
    if (!relativeIsContained(relative) && caseInsensitive) {
        relative = path.relative(rootReal.toLowerCase(), dirReal.toLowerCase());
    }
    const stackName = stackNameFromRelative(relative);
    if (!stackName) {
        return { isStacksRoot: false };
    }
    const stack = await resolveStackDir(rootReal, stackName);
    if (!stack) {
        return { isStacksRoot: false };
    }
    return { stackName, isStacksRoot: false };
}

export interface ResolvedComposeFile {
    stackName: string;
    filePath: string;
}

/**
 * Resolve a user-supplied `-f/--file` value (relative to the shell cwd) to a
 * compose file inside a stack directory, rejecting paths and symlinks that
 * escape the stacks root.
 */
export async function resolveComposeFilePath(
    stacksDir: string,
    composeFile: string,
    cwd: string,
): Promise<ResolvedComposeFile | undefined> {
    let rootReal: string;
    try {
        rootReal = await fs.realpath(stacksDir);
    } catch {
        return undefined;
    }
    const candidate = path.isAbsolute(composeFile) ? composeFile : path.resolve(cwd, composeFile);
    let fileReal: string;
    try {
        fileReal = await fs.realpath(candidate);
    } catch {
        return undefined;
    }
    if (!isContainedRealPath(rootReal, fileReal)) {
        return undefined;
    }
    const relative = path.relative(rootReal, fileReal);
    if (!relativeIsContained(relative)) {
        return undefined;
    }
    const parts = relative
        .replace(/\\/g, "/")
        .split("/")
        .filter((part) => part.length > 0);
    if (parts.length < 2) {
        return undefined;
    }
    const stackName = parts[0];
    if (!isSafeStackEntryName(stackName)) {
        return undefined;
    }
    const stack = await resolveStackDir(rootReal, stackName);
    if (!stack) {
        return undefined;
    }
    return { stackName, filePath: fileReal };
}

/** Extract the top-level service names from compose YAML; invalid YAML returns []. */
export function parseComposeServiceNames(yamlText: string): string[] {
    let parsed: unknown;
    try {
        parsed = yaml.parse(yamlText);
    } catch {
        return [];
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [];
    }
    const services = (parsed as { services?: unknown }).services;
    if (!services || typeof services !== "object" || Array.isArray(services)) {
        return [];
    }
    const names: string[] = [];
    for (const name of Object.keys(services as Record<string, unknown>)) {
        if (name.length === 0 || name.length > 200 || !/^[A-Za-z0-9._-]+$/.test(name)) {
            continue;
        }
        names.push(name);
        if (names.length >= MAX_SERVICES_PER_FILE) {
            break;
        }
    }
    names.sort(compareStrings);
    return names;
}

/** Resolve the live bash cwd for the host console; Linux uses /proc, other platforms fall back. */
export async function resolveMainTerminalCwd(
    terminal: MainTerminalCwdSource,
    options: { platform?: NodeJS.Platform; readLink?: (path: string) => Promise<string> } = {},
): Promise<string> {
    const platform = options.platform ?? process.platform;
    if (platform === "linux") {
        const pid = terminal.ptyProcess?.pid;
        if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
            try {
                const readLink = options.readLink ?? ((target: string) => fs.readlink(target));
                const cwd = await readLink("/proc/" + pid + "/cwd");
                if (cwd && !cwd.includes(" (deleted)")) {
                    return cwd;
                }
            } catch {
                // Fall back to the directory the shell was started in.
            }
        }
    }
    return terminal.workingDirectory;
}

/**
 * Parse the pgrp (field 5) and tpgid (field 8) of /proc/<pid>/stat. The
 * command name (field 2) may contain spaces and parentheses, so fields are
 * read after the last ")".
 */
export function isShellForegroundProcessGroup(stat: string): boolean {
    const close = stat.lastIndexOf(")");
    if (close === -1) {
        return false;
    }
    const fields = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
    if (fields.length < 6) {
        return false;
    }
    const pgrp = Number(fields[2]);
    const tpgid = Number(fields[5]);
    return Number.isInteger(pgrp) && Number.isInteger(tpgid) && pgrp > 0 && tpgid === pgrp;
}

export interface MainTerminalPromptOptions {
    platform?: NodeJS.Platform;
    readProcStat?: (path: string) => Promise<string>;
}

/**
 * True only when the host shell's own process group is the foreground group
 * of its PTY, i.e. no foreground program (python, cat, vim, ...) owns the
 * terminal. Non-Linux platforms and unreadable /proc fall back to false.
 * Shell builtins that read stdin (`read`, `select`) or `exec` replacing the
 * shell can keep the shell's process group in front, so this check errs
 * toward completion and relies on the native Tab fallback for those cases.
 */
export async function isMainTerminalAtPrompt(terminal: MainTerminalCwdSource, options: MainTerminalPromptOptions = {}): Promise<boolean> {
    const platform = options.platform ?? process.platform;
    if (platform !== "linux") {
        return false;
    }
    const pid = terminal.ptyProcess?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        const readProcStat = options.readProcStat ?? ((target: string) => fs.readFile(target, "utf8"));
        const stat = await readProcStat("/proc/" + pid + "/stat");
        return isShellForegroundProcessGroup(stat);
    } catch {
        return false;
    }
}

function classifyDockerValue(value: string, context: TerminalContext): TerminalSuggestionKind {
    if (value.startsWith("-")) {
        return "flag";
    }
    if (context.kind === "compose") {
        if (context.expectingValueOf) {
            return context.fileValue ? "path" : "value";
        }
        if (context.subcommand === undefined) {
            return "subcommand";
        }
        return "value";
    }
    if (context.subcommand === undefined) {
        return "subcommand";
    }
    return "value";
}

/**
 * Server-side completion engine: resolves terminal cwd and stack, cached
 * compose service names, ACL-filtered stack hints and the Docker CLI
 * passthrough complementing the pure context engine.
 */
export class TerminalSuggestService {
    private readonly dockerCompletion: DockerCompletionService;
    private readonly platform: NodeJS.Platform;
    private readonly readLink: (target: string) => Promise<string>;
    private readonly readProcStat?: (path: string) => Promise<string>;
    private readonly now: () => number;
    private readonly stackCacheTtlMs: number;
    private readonly composeCacheTtlMs: number;
    private readonly stackCache = new Map<string, { expiresAt: number; stacks: StackEntry[] }>();
    private readonly composeCache = new Map<string, { signature: string; expiresAt: number; services: string[] }>();

    constructor(
        private readonly runtime: TerminalSuggestRuntime,
        options: TerminalSuggestServiceOptions = {},
    ) {
        this.platform = options.platform ?? process.platform;
        this.readLink = options.readLink ?? ((target: string) => fs.readlink(target));
        this.readProcStat = options.readProcStat;
        this.now = options.now ?? (() => Date.now());
        this.stackCacheTtlMs = options.stackCacheTtlMs ?? DEFAULT_STACK_CACHE_TTL_MS;
        this.composeCacheTtlMs = options.composeCacheTtlMs ?? DEFAULT_COMPOSE_CACHE_TTL_MS;
        const dockerOptions: DockerCompletionOptions = options.docker ? { ...options.docker } : {};
        if (options.now && !dockerOptions.now) {
            dockerOptions.now = options.now;
        }
        this.dockerCompletion = options.dockerCompletion ?? new DockerCompletionService(dockerOptions);
    }

    async suggest(input: TerminalSuggestInput): Promise<TerminalSuggestResponse> {
        const cursor = Number.isFinite(input.cursor) ? Math.max(0, Math.min(input.line.length, Math.trunc(input.cursor))) : 0;
        if (input.line.length > TERMINAL_SUGGEST_MAX_LINE_LENGTH) {
            return emptyTerminalSuggestResponse(cursor);
        }
        // Completion is restricted to the host console shell for now. Container
        // and combined terminals forward Tab to their native shell completion.
        if (!(input.terminal instanceof MainTerminal)) {
            return emptyTerminalSuggestResponse(cursor);
        }
        if (!(await isMainTerminalAtPrompt(input.terminal, { platform: this.platform, readProcStat: this.readProcStat }))) {
            return emptyTerminalSuggestResponse(cursor);
        }

        const now = this.now();
        const analysis = analyzeTerminalLine(input.line, cursor);
        const context = analysis.context;
        const fallback = (): TerminalSuggestResponse => emptyTerminalSuggestResponse(context.start, context.end);
        if (isShellContinuation(input.line)) {
            return emptyTerminalSuggestResponse(cursor);
        }
        if (context.kind === "none") {
            return fallback();
        }

        const stacksDir = this.runtime.config.stacksDir;
        const isHostShell = input.terminal instanceof MainTerminal;
        let cwd = input.terminal.workingDirectory;
        let cwdStack: string | undefined;
        let stacksRootCwd = false;

        if (isHostShell) {
            cwd = await resolveMainTerminalCwd(input.terminal, {
                platform: this.platform,
                readLink: this.readLink,
            });
            const resolved = await resolveStackFromDirectory(stacksDir, cwd);
            stacksRootCwd = resolved.isStacksRoot;
            cwdStack = resolved.stackName;
        }

        const associatedStack = this.runtime.getTerminalStack(input.terminalName)?.stackName;
        let effectiveStack = associatedStack ?? cwdStack;
        if (!isHostShell && !effectiveStack) {
            const resolved = await resolveStackFromDirectory(stacksDir, input.terminal.workingDirectory);
            effectiveStack = resolved.stackName;
        }

        const canView = (stackName: string): boolean =>
            !input.user || this.runtime.authz.canViewStack(input.user, input.endpoint, stackName);

        const entries = await this.loadStackEntries(stacksDir, now);
        const visibleEntries = entries.filter((entry) => canView(entry.name));

        let services: string[] = [];
        let serviceStackName: string | undefined;

        if (isHostShell && context.composeFiles.length > 0) {
            const seen = new Set<string>();
            const stacksSeen = new Set<string>();
            for (const value of context.composeFiles) {
                const resolvedFile = await resolveComposeFilePath(stacksDir, value, cwd);
                if (!resolvedFile || !canView(resolvedFile.stackName)) {
                    continue;
                }
                stacksSeen.add(resolvedFile.stackName);
                const names = await this.getComposeServices(resolvedFile.filePath, now);
                for (const name of names) {
                    if (!seen.has(name)) {
                        seen.add(name);
                        services.push(name);
                    }
                    if (services.length >= MAX_SERVICES_FOR_SUGGESTIONS) {
                        break;
                    }
                }
                if (services.length >= MAX_SERVICES_FOR_SUGGESTIONS) {
                    break;
                }
            }
            services.sort(compareStrings);
            if (stacksSeen.size === 1) {
                serviceStackName = [...stacksSeen][0];
            }
        } else if (effectiveStack && canView(effectiveStack)) {
            const entry = this.findStackEntry(entries, effectiveStack);
            if (entry) {
                services = await this.getComposeServices(entry.composeFilePath, now);
                serviceStackName = entry.name;
            }
        }

        const knowledge: TerminalSuggestKnowledge = {
            stacks: visibleEntries.map((entry) => entry.name),
            composeFiles: isHostShell && stacksRootCwd ? visibleEntries.map((entry) => entry.name + "/" + entry.composeFileName) : [],
            services: services.slice(0, MAX_SERVICES_FOR_SUGGESTIONS),
            stackName: serviceStackName,
            hostShell: isHostShell,
            stacksRootCwd,
        };

        const builtIn = suggestTerminalContext(context, knowledge);
        // Host Docker completion can expose host-level Docker objects; keep it
        // restricted to the admin host console (and authenticated peer tunnels).
        const allowHostDocker = isHostShell && (!input.user || input.user.role === "admin");
        const dockerItems = allowHostDocker ? await this.dockerSuggestions(context, cwd) : [];
        const suggestions = mergeTerminalSuggestions(context.prefix, builtIn, dockerItems);
        if (suggestions.length === 0) {
            return fallback();
        }
        return {
            ok: true,
            suggestions,
            start: context.start,
            end: context.end,
            fallback: false,
            source: builtIn.length > 0 ? "dockge" : "docker",
        };
    }

    /** Reset caches and Docker feature detection (tests/dev reload). */
    reset() {
        this.stackCache.clear();
        this.composeCache.clear();
        this.dockerCompletion.reset();
    }

    private findStackEntry(entries: StackEntry[], stackName: string): StackEntry | undefined {
        const exact = entries.find((entry) => entry.name === stackName);
        if (exact) {
            return exact;
        }
        const caseInsensitive = this.platform === "win32";
        if (caseInsensitive) {
            const lower = stackName.toLowerCase();
            return entries.find((entry) => entry.name.toLowerCase() === lower);
        }
        return undefined;
    }

    private async loadStackEntries(stacksDir: string, now: number): Promise<StackEntry[]> {
        const key = path.resolve(stacksDir);
        const cached = this.stackCache.get(key);
        if (cached && cached.expiresAt > now) {
            return cached.stacks;
        }
        let rootReal: string;
        try {
            rootReal = await fs.realpath(stacksDir);
        } catch {
            return [];
        }
        let dirents;
        try {
            dirents = await fs.readdir(rootReal, { withFileTypes: true });
        } catch {
            return [];
        }
        const entries: StackEntry[] = [];
        for (const dirent of dirents) {
            if (!isSafeStackEntryName(dirent.name)) {
                continue;
            }
            const stack = await resolveStackDir(rootReal, dirent.name);
            if (!stack) {
                continue;
            }
            entries.push({
                name: dirent.name,
                composeFileName: stack.composeFileName,
                composeFilePath: stack.composeFilePath,
                dir: stack.dir,
            });
        }
        entries.sort((a, b) => compareStrings(a.name, b.name));
        this.stackCache.set(key, { expiresAt: now + this.stackCacheTtlMs, stacks: entries });
        while (this.stackCache.size > MAX_STACK_ENTRIES_IN_CACHE) {
            const oldest = this.stackCache.keys().next().value;
            if (typeof oldest !== "string") {
                break;
            }
            this.stackCache.delete(oldest);
        }
        return entries;
    }

    private async getComposeServices(filePath: string, now: number): Promise<string[]> {
        let stat;
        try {
            stat = await fs.stat(filePath);
        } catch {
            return [];
        }
        const signature = stat.mtimeMs + ":" + stat.size;
        const cached = this.composeCache.get(filePath);
        if (cached && cached.expiresAt > now && cached.signature === signature) {
            return cached.services;
        }
        let yamlText: string;
        try {
            yamlText = await fs.readFile(filePath, "utf-8");
        } catch {
            return [];
        }
        const services = parseComposeServiceNames(yamlText);
        this.composeCache.set(filePath, { signature, expiresAt: now + this.composeCacheTtlMs, services });
        while (this.composeCache.size > MAX_COMPOSE_CACHE_ENTRIES) {
            const oldest = this.composeCache.keys().next().value;
            if (typeof oldest !== "string") {
                break;
            }
            this.composeCache.delete(oldest);
        }
        return services;
    }

    private async dockerSuggestions(context: TerminalContext, cwd: string): Promise<TerminalSuggestion[]> {
        if (context.kind !== "docker" && context.kind !== "compose") {
            return [];
        }
        if (context.dockerArgs.length === 0) {
            return [];
        }
        const result = await this.dockerCompletion.complete(context.dockerArgs, cwd);
        if (!result.supported || result.suggestions.length === 0) {
            return [];
        }
        return result.suggestions.map((item) => {
            const suggestion: TerminalSuggestion = {
                value: item.value,
                label: item.value,
                kind: classifyDockerValue(item.value, context),
            };
            if (item.description) {
                suggestion.description = item.description;
            }
            return suggestion;
        });
    }
}
