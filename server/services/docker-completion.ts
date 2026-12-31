import {
    isSafeTerminalSuggestionValue,
    TERMINAL_SUGGEST_MAX_DESCRIPTION_LENGTH,
    TERMINAL_SUGGEST_MAX_VALUE_LENGTH,
} from "../../common/terminal-suggest";
import { runCommand } from "./commands";

/** Short cap so a cold or slow Docker client cannot stall Tab completion. */
export const DOCKER_COMPLETION_TIMEOUT_MS = 350;
/** Maximum stdout buffered from `docker __complete`; anything larger is truncated. */
export const DOCKER_COMPLETION_MAX_OUTPUT_BYTES = 16 * 1024;
export const DOCKER_COMPLETION_MAX_SUGGESTIONS = 40;
export const DOCKER_COMPLETION_MAX_ARGS = 128;
export const DOCKER_COMPLETION_MAX_ARG_LENGTH = 1024;
export const DOCKER_COMPLETION_CACHE_TTL_MS = 5000;
export const DOCKER_COMPLETION_UNSUPPORTED_TTL_MS = 15_000;
const DOCKER_COMPLETION_MAX_LINES = 1000;

export interface DockerCompletionItem {
    value: string;
    description?: string;
}

export interface DockerCompletionResult {
    /** False when Docker is missing/hung/unsupported or the response was malformed. */
    supported: boolean;
    suggestions: DockerCompletionItem[];
    truncated: boolean;
    directive?: number;
}

export interface DockerCompletionExecResult {
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut?: boolean;
    error?: Error;
}

export type DockerCompletionRunner = (args: string[], options: { cwd?: string; timeoutMs: number }) => Promise<DockerCompletionExecResult>;

export interface DockerCompletionOptions {
    runner?: DockerCompletionRunner;
    now?: () => number;
    timeoutMs?: number;
    cacheTtlMs?: number;
    unsupportedTtlMs?: number;
}

/** Canonical Cobra completion invocation for the Docker CLI (`docker __complete <args...>`). */
export function dockerCompletionArgv(args: string[]): string[] {
    return ["__complete", ...args];
}

/**
 * True only when stderr says the `__complete` protocol itself is missing.
 * Query-level errors (for example "unknown flag: --bogus") must not disable
 * Docker completion globally for other sessions.
 */
function indicatesUnsupportedCompleteCommand(stderr: string): boolean {
    if (stderr.length === 0) {
        return false;
    }
    if (/unknown command\s+["']?__complete/i.test(stderr)) {
        return true;
    }
    if (/["']?__complete["']?\s+is not a docker command/i.test(stderr)) {
        return true;
    }
    return /not a docker command/i.test(stderr) && /__complete/i.test(stderr);
}

/**
 * runCommand SIGKILLs only the direct docker child on timeout; a CLI-plugin
 * grandchild (for example docker-compose) can briefly outlive the timeout.
 * Output is already discarded and the timeout/caps keep completion bounded.
 */
function defaultDockerCompletionRunner(args: string[], options: { cwd?: string; timeoutMs: number }): Promise<DockerCompletionExecResult> {
    return runCommand("docker", dockerCompletionArgv(args), {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        maxBuffer: DOCKER_COMPLETION_MAX_OUTPUT_BYTES,
    }).then((result) => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        timedOut: result.timedOut,
        error: result.error,
    }));
}

function cleanSingleLine(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f]/g, " ");
}

/**
 * Parse Cobra's completion protocol output: one `value[\tdescription]` per
 * line, terminated by a `:<directive>` line. Directives with the Error bit
 * (1) are rejected so the caller falls back to the shell.
 */
export function parseDockerCompletionOutput(stdout: string): DockerCompletionResult {
    const oversized = stdout.length > DOCKER_COMPLETION_MAX_OUTPUT_BYTES;
    const lines = stdout.replace(/\r\n?/g, "\n").split("\n");
    let end = lines.length;
    while (end > 0 && lines[end - 1].trim() === "") {
        end -= 1;
    }
    if (end === 0) {
        return { supported: false, suggestions: [], truncated: oversized };
    }
    const directiveMatch = /^:(\d+)$/.exec(lines[end - 1].trim());
    if (!directiveMatch) {
        return { supported: false, suggestions: [], truncated: oversized };
    }
    const directive = Number.parseInt(directiveMatch[1], 10);
    if ((directive & 1) !== 0) {
        return { supported: false, suggestions: [], truncated: oversized, directive };
    }

    const seen = new Set<string>();
    const suggestions: DockerCompletionItem[] = [];
    let truncated = oversized || end - 1 > DOCKER_COMPLETION_MAX_LINES;
    const scanEnd = Math.min(end - 1, DOCKER_COMPLETION_MAX_LINES);
    for (let i = 0; i < scanEnd; i += 1) {
        const line = lines[i];
        if (line.trim().length === 0 || line.startsWith("_activeHelp_")) {
            continue;
        }
        const tab = line.indexOf("\t");
        const rawValue = tab >= 0 ? line.slice(0, tab) : line;
        const rawDescription = tab >= 0 ? line.slice(tab + 1) : "";
        const value = cleanSingleLine(rawValue).trim();
        if (value.length === 0) {
            continue;
        }
        if (value.length > TERMINAL_SUGGEST_MAX_VALUE_LENGTH || !isSafeTerminalSuggestionValue(value)) {
            truncated = true;
            continue;
        }
        if (seen.has(value)) {
            continue;
        }
        seen.add(value);
        if (suggestions.length >= DOCKER_COMPLETION_MAX_SUGGESTIONS) {
            truncated = true;
            continue;
        }
        const description =
            rawDescription.length > 0 ? cleanSingleLine(rawDescription).trim().slice(0, TERMINAL_SUGGEST_MAX_DESCRIPTION_LENGTH) : "";
        suggestions.push(description.length > 0 ? { value, description } : { value });
    }
    return { supported: true, suggestions, truncated, directive };
}

function areValidCompletionArgs(args: string[]): boolean {
    if (args.length > DOCKER_COMPLETION_MAX_ARGS) {
        return false;
    }
    for (const arg of args) {
        if (typeof arg !== "string" || arg.length > DOCKER_COMPLETION_MAX_ARG_LENGTH) {
            return false;
        }
        if (/[\u0000-\u001f\u007f]/.test(arg)) {
            return false;
        }
    }
    return true;
}

/**
 * Docker completion passthrough with argv arrays (never a shell), a short
 * timeout, output/suggestion caps, positive caching and a negative feature
 * cache so a missing Docker CLI or unsupported __complete is not retried on
 * every Tab.
 */
export class DockerCompletionService {
    private readonly runner: DockerCompletionRunner;
    private readonly now: () => number;
    private readonly timeoutMs: number;
    private readonly cacheTtlMs: number;
    private readonly unsupportedTtlMs: number;
    private readonly cache = new Map<string, { expiresAt: number; result: DockerCompletionResult }>();
    private unsupportedUntil = 0;

    constructor(options: DockerCompletionOptions = {}) {
        this.runner = options.runner ?? defaultDockerCompletionRunner;
        this.now = options.now ?? (() => Date.now());
        const rawTimeout = options.timeoutMs ?? DOCKER_COMPLETION_TIMEOUT_MS;
        this.timeoutMs = Math.max(50, Math.min(500, rawTimeout));
        this.cacheTtlMs = options.cacheTtlMs ?? DOCKER_COMPLETION_CACHE_TTL_MS;
        this.unsupportedTtlMs = options.unsupportedTtlMs ?? DOCKER_COMPLETION_UNSUPPORTED_TTL_MS;
    }

    async complete(args: string[], cwd?: string): Promise<DockerCompletionResult> {
        const now = this.now();
        if (now < this.unsupportedUntil) {
            return { supported: false, suggestions: [], truncated: false };
        }
        const completionArgs = args.length > 0 ? args : [""];
        if (!areValidCompletionArgs(completionArgs)) {
            return { supported: false, suggestions: [], truncated: false };
        }
        const cacheKey = (cwd ?? "") + "\u0000" + completionArgs.join("\u0000");
        const cached = this.cache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached.result;
        }

        let exec: DockerCompletionExecResult;
        try {
            exec = await this.runner(completionArgs, { cwd, timeoutMs: this.timeoutMs });
        } catch {
            return { supported: false, suggestions: [], truncated: false };
        }
        if (!exec || exec.error) {
            const message = exec?.error?.message ?? "";
            if (/ENOENT|not found/i.test(message)) {
                this.unsupportedUntil = now + this.unsupportedTtlMs;
            }
            return { supported: false, suggestions: [], truncated: false };
        }
        if (exec.timedOut) {
            return { supported: false, suggestions: [], truncated: false };
        }
        const parsed = parseDockerCompletionOutput(typeof exec.stdout === "string" ? exec.stdout : "");
        if (!parsed.supported) {
            const stderr = typeof exec.stderr === "string" ? exec.stderr : "";
            if (indicatesUnsupportedCompleteCommand(stderr)) {
                this.unsupportedUntil = now + this.unsupportedTtlMs;
            }
            return parsed;
        }
        this.cacheResult(cacheKey, parsed, now);
        return parsed;
    }

    private cacheResult(key: string, result: DockerCompletionResult, now: number) {
        this.cache.delete(key);
        this.cache.set(key, { expiresAt: now + this.cacheTtlMs, result });
        while (this.cache.size > 128) {
            const oldest = this.cache.keys().next().value;
            if (typeof oldest !== "string") {
                break;
            }
            this.cache.delete(oldest);
        }
    }

    /** Reset negative feature detection and cached responses (tests/dev reload). */
    reset() {
        this.unsupportedUntil = 0;
        this.cache.clear();
    }
}
