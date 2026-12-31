import { describe, expect, it } from "vitest";
import {
    analyzeTerminalLine,
    decodeShellTokenPrefix,
    mergeTerminalSuggestions,
    rankTerminalSuggestions,
    suggestTerminalContext,
    tokenizeTerminalLine,
    TERMINAL_SUGGEST_MAX_VALUE_LENGTH,
    type TerminalSuggestion,
    type TerminalSuggestKnowledge,
} from "./terminal-suggest";

const knowledge: TerminalSuggestKnowledge = {
    stacks: ["alpha", "beta"],
    composeFiles: ["alpha/compose.yaml", "beta/compose.yml"],
    services: ["db", "web"],
    stackName: "alpha",
    hostShell: true,
    stacksRootCwd: true,
};

function values(suggestions: TerminalSuggestion[]): string[] {
    return suggestions.map((suggestion) => suggestion.value);
}

function suggest(line: string, cursor = line.length, overrides: Partial<TerminalSuggestKnowledge> = {}): TerminalSuggestion[] {
    const analysis = analyzeTerminalLine(line, cursor);
    return suggestTerminalContext(analysis.context, { ...knowledge, ...overrides });
}

describe("shell tokenization", () => {
    it("splits words, whitespace and operators", () => {
        const tokens = tokenizeTerminalLine("  dc  ps | grep web && dc up ");
        expect(tokens.map((token) => [token.type, token.value, token.start, token.end])).toEqual([
            ["word", "dc", 2, 4],
            ["word", "ps", 6, 8],
            ["operator", "|", 9, 10],
            ["word", "grep", 11, 15],
            ["word", "web", 16, 19],
            ["operator", "&&", 20, 22],
            ["word", "dc", 23, 25],
            ["word", "up", 26, 28],
        ]);
    });

    it("decodes single quotes, double quotes and backslash escapes", () => {
        const tokens = tokenizeTerminalLine("dc 'web service' \"web\" foo\\ bar");
        expect(tokens.map((token) => token.value)).toEqual(["dc", "web service", "web", "foo bar"]);
        expect(tokens[1].contentStart).toBe(4);
        expect(tokens[1].contentEnd).toBe(15);
        expect(tokens[1].closed).toBe(true);
        expect(decodeShellTokenPrefix("'web service'")).toBe("web service");
        expect(decodeShellTokenPrefix('"foo\\"bar')).toBe('foo"bar');
    });

    it("keeps an unterminated quote open and ranges the inner content", () => {
        const tokens = tokenizeTerminalLine('dc "web');
        expect(tokens[1]).toMatchObject({ value: "web", start: 3, end: 7, contentStart: 4, contentEnd: 7, closed: false });
        const analysis = analyzeTerminalLine('dc up "web', 10);
        expect(analysis.context.prefix).toBe("web");
        expect(analysis.context.start).toBe(7);
        expect(analysis.context.end).toBe(10);
    });

    it("recognizes operators and concatenated quoted sections", () => {
        const tokens = tokenizeTerminalLine('dc "foo"bar 2>&1');
        expect(tokens[1].value).toBe("foobar");
        expect(tokens[1].contentStart).toBe(3);
        expect(tokens[1].contentEnd).toBe(11);
        expect(tokens[2]).toMatchObject({ type: "operator", value: "2>" });
    });

    it("selects the current token in the middle of a line and ignores later words", () => {
        const line = "dc ps web extra";
        const analysis = analyzeTerminalLine(line, 9);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.subcommand).toBe("ps");
        expect(analysis.context.prefix).toBe("web");
        expect(analysis.context.start).toBe(6);
        expect(analysis.context.end).toBe(9);
        expect(values(suggestTerminalContext(analysis.context, knowledge))).toEqual(["web"]);
    });

    it("treats a cursor after whitespace as a new empty token", () => {
        const line = "dc ps ";
        const analysis = analyzeTerminalLine(line, line.length);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.prefix).toBe("");
        expect(analysis.context.start).toBe(line.length);
        expect(analysis.context.end).toBe(line.length);
    });

    it("replaces the full token when the cursor is at its start", () => {
        const line = "dc ps web";
        const analysis = analyzeTerminalLine(line, 6);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.subcommand).toBe("ps");
        expect(analysis.context.prefix).toBe("");
        expect(analysis.context.start).toBe(6);
        expect(analysis.context.end).toBe(9);
        const suggestions = suggestTerminalContext(analysis.context, knowledge);
        expect(values(suggestions)).toEqual(["db", "web"]);
        expect(line.slice(0, analysis.context.start) + "db" + line.slice(analysis.context.end)).toBe("dc ps db");
    });

    it("uses UTF-16 offsets with surrogate pairs", () => {
        const line = 'dc ps "😀" ';
        const tokens = tokenizeTerminalLine(line);
        expect(tokens[2]).toMatchObject({ value: "😀", start: 6, end: 10, contentStart: 7, contentEnd: 9 });
        const analysis = analyzeTerminalLine(line, line.length);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.subcommand).toBe("ps");
        expect(analysis.context.start).toBe(line.length);
        expect(analysis.context.end).toBe(line.length);
    });

    it("clamps cursor offsets", () => {
        expect(analyzeTerminalLine("dc ps", -5).cursor).toBe(0);
        expect(analyzeTerminalLine("dc ps", 999).cursor).toBe(5);
        expect(analyzeTerminalLine("dc ps", Number.NaN).cursor).toBe(0);
    });
});

describe("context analysis", () => {
    it("identifies command position and skips env assignments", () => {
        expect(analyzeTerminalLine("dock", 4).context).toMatchObject({ kind: "command", prefix: "dock" });
        expect(analyzeTerminalLine("FOO=bar dc ", 11).context).toMatchObject({ kind: "compose", prefix: "" });
        expect(analyzeTerminalLine("dc ps | ", 8).context.kind).toBe("command");
        expect(analyzeTerminalLine("dc ps && dc ", 12).context.kind).toBe("compose");
    });

    it("classifies docker compose, dc and docker-compose aliases", () => {
        for (const line of ["docker compose ", "dc ", "docker-compose "]) {
            const analysis = analyzeTerminalLine(line, line.length);
            expect(analysis.context.kind).toBe("compose");
            expect(analysis.context.subcommand).toBeUndefined();
            expect(analysis.context.dockerArgs[0]).toBe("compose");
        }
        expect(analyzeTerminalLine("docker compose ", 16).context.dockerArgs).toEqual(["compose", ""]);
        expect(analyzeTerminalLine("dc ", 3).context.dockerArgs).toEqual(["compose", ""]);
        expect(analyzeTerminalLine("docker ps ", 10).context).toMatchObject({ kind: "docker", subcommand: "ps", dockerArgs: ["ps", ""] });
        expect(analyzeTerminalLine("docker ", 7).context).toMatchObject({ kind: "docker", subcommand: undefined, dockerArgs: [""] });
    });

    it("skips docker global options with values", () => {
        const analysis = analyzeTerminalLine("docker -H tcp://host comp", 26);
        expect(analysis.context).toMatchObject({ kind: "docker", prefix: "comp" });
        expect(analysis.context.dockerArgs).toEqual(["-H", "tcp://host", "comp"]);
    });

    it("parses compose global options, flags, services and -f values", () => {
        const withFile = analyzeTerminalLine("dc -f stack/compose.yaml up ", 28);
        expect(withFile.context).toMatchObject({
            kind: "compose",
            subcommand: "up",
            composeFiles: ["stack/compose.yaml"],
        });
        const flagPosition = analyzeTerminalLine("dc up --sc", 10);
        expect(flagPosition.context).toMatchObject({ kind: "compose", subcommand: "up", flagPosition: true, prefix: "--sc" });
        const afterFlagValue = analyzeTerminalLine("dc up --scale web=2 ", 20);
        expect(afterFlagValue.context).toMatchObject({ kind: "compose", subcommand: "up", positionals: [], flagPosition: false });
        const expectingFile = analyzeTerminalLine("dc -f ", 6);
        expect(expectingFile.context).toMatchObject({ expectingValueOf: "-f", fileValue: true });
        const inlineFile = analyzeTerminalLine("dc --file=st", 12);
        expect(inlineFile.context).toMatchObject({
            expectingValueOf: "--file",
            fileValue: true,
            prefix: "st",
            start: 10,
            end: 12,
        });
        const missingValue = analyzeTerminalLine("dc -p ", 6);
        expect(missingValue.context).toMatchObject({ expectingValueOf: "-p", fileValue: false });
    });

    it("keeps ambiguous unknown options conservative", () => {
        const analysis = analyzeTerminalLine("dc ps --mystery value ", 21);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.ambiguous).toBe(true);
        expect(values(suggestTerminalContext(analysis.context, knowledge))).toEqual([]);
    });

    it("does not rewrite through sudo or unknown commands", () => {
        expect(analyzeTerminalLine("sudo docker ", 12).context.kind).toBe("none");
        expect(analyzeTerminalLine("ls -la ", 7).context.kind).toBe("none");
    });
});

describe("built-in suggestion sets", () => {
    it("suggests compose subcommands, flags and services", () => {
        expect(values(suggest("dc "))).toEqual(expect.arrayContaining(["up", "down", "ps", "logs", "exec", "run", "config"]));
        expect(values(suggest("dc p"))).toEqual(expect.arrayContaining(["ps", "pull", "push", "pause", "port"]));
        expect(values(suggest("dc p"))).not.toContain("up");
        expect(values(suggest("dc up "))).toEqual(["db", "web"]);
        expect(values(suggest("dc ps "))).toEqual(["db", "web"]);
        expect(values(suggest("dc exec "))).toEqual(["db", "web"]);
        expect(values(suggest("dc exec web "))).toEqual([]);
        expect(values(suggest("dc logs --t"))).toEqual(expect.arrayContaining(["--tail", "--timestamps"]));
        expect(values(suggest("dc up --sc"))).toContain("--scale");
        expect(values(suggest("dc -"))).toEqual(expect.arrayContaining(["-f", "--file", "-p", "--project-name"]));
    });

    it("suggests compose file paths for -f/--file and services from the explicit file", () => {
        expect(values(suggest("dc -f al"))).toEqual(["alpha/compose.yaml"]);
        expect(values(suggest("dc --file=be"))).toEqual(["beta/compose.yml"]);
        expect(values(suggest("dc -f alpha/compose.yaml up "))).toEqual(["db", "web"]);
        expect(values(suggest("dc -f al", 8, { hostShell: false, stacksRootCwd: false }))).toEqual([]);
    });

    it("suggests docker subcommands and global flags", () => {
        expect(values(suggest("docker "))).toEqual(expect.arrayContaining(["compose", "ps", "run", "logs", "exec"]));
        expect(values(suggest("docker comp"))).toContain("compose");
        expect(values(suggest("docker compose "))).toEqual(expect.arrayContaining(["up", "down", "ps"]));
        expect(values(suggest("docker -"))).toEqual(expect.arrayContaining(["-H", "--host", "--context"]));
        expect(values(suggest("docker ps --"))).toContain("--help");
    });

    it("suggests stack directories for cd only at the stacks root in the host shell", () => {
        expect(values(suggest("cd "))).toEqual(["alpha/", "beta/"]);
        expect(values(suggest("cd al"))).toEqual(["alpha/"]);
        expect(values(suggest("cd ../"))).toEqual([]);
        expect(values(suggest("cd /opt"))).toEqual([]);
        expect(values(suggest("cd -"))).toEqual([]);
        expect(values(suggest("cd ", 3, { hostShell: false }))).toEqual([]);
        expect(values(suggest("cd ", 3, { stacksRootCwd: false }))).toEqual([]);
    });

    it("suggests known top-level commands only for non-empty prefixes", () => {
        expect(values(suggest(""))).toEqual([]);
        expect(values(suggest("d"))).toEqual(["dc", "docker", "docker-compose"]);
        expect(values(suggest("cd"))).toEqual(["cd"]);
        expect(values(suggest("zzz"))).toEqual([]);
    });

    it("handles services with no Dockerfile and stack descriptions", () => {
        const suggestions = suggest("dc ps ", 6, { services: ["web"], stackName: "alpha" });
        expect(suggestions[0]).toMatchObject({
            value: "web",
            kind: "service",
            description: "Service in stack alpha",
        });
    });

    it("survives a very long line without throwing", () => {
        const line = "dc ps " + "x".repeat(10000);
        const analysis = analyzeTerminalLine(line, line.length);
        expect(analysis.context.kind).toBe("compose");
        expect(analysis.context.prefix.length).toBeGreaterThan(0);
    });
});

describe("ranking and merging", () => {
    it("ranks exact and case-sensitive prefix matches before case-insensitive ones", () => {
        const suggestions: TerminalSuggestion[] = [
            { value: "WEB", label: "WEB", kind: "service" },
            { value: "web", label: "web", kind: "service" },
            { value: "web-api", label: "web-api", kind: "service" },
            { value: "postgres", label: "postgres", kind: "service" },
        ];
        expect(values(rankTerminalSuggestions(suggestions, "web"))).toEqual(["web", "web-api", "WEB"]);
        expect(values(rankTerminalSuggestions(suggestions, "postgres"))).toEqual(["postgres"]);
    });

    it("dedupes by value keeping the first suggestion and caps the count", () => {
        const builtIn: TerminalSuggestion[] = [
            { value: "up", label: "up", kind: "subcommand", description: "built-in" },
            { value: "ps", label: "ps", kind: "subcommand" },
        ];
        const docker: TerminalSuggestion[] = [
            { value: "up", label: "up", kind: "value", description: "docker" },
            { value: "pull", label: "pull", kind: "value" },
        ];
        const merged = mergeTerminalSuggestions("", builtIn, docker);
        expect(values(merged)).toEqual(["ps", "pull", "up"]);
        expect(merged.find((entry) => entry.value === "up")?.description).toBe("built-in");
        const many: TerminalSuggestion[] = Array.from({ length: 80 }, (_, index) => ({
            value: "service-" + index,
            label: "service-" + index,
            kind: "service" as const,
        }));
        expect(rankTerminalSuggestions(many, "").length).toBeLessThanOrEqual(50);
    });

    it("filters unsafe or overlong values and cleans descriptions", () => {
        const suggestions: TerminalSuggestion[] = [
            { value: "safe", label: "x".repeat(500), kind: "value", description: "line\nnext" },
            { value: "bad;rm -rf", label: "bad", kind: "value" },
            { value: "with space", label: "space", kind: "value" },
            { value: "x".repeat(TERMINAL_SUGGEST_MAX_VALUE_LENGTH + 1), label: "long", kind: "value" },
        ];
        const ranked = rankTerminalSuggestions(suggestions, "");
        expect(values(ranked)).toEqual(["safe"]);
        expect(ranked[0].label.length).toBeLessThanOrEqual(120);
        expect(ranked[0].description).toBe("line next");
    });

    it("returns empty for unsupported contexts and keeps fallback semantics pure", () => {
        const analysis = analyzeTerminalLine("ls ", 3);
        expect(suggestTerminalContext(analysis.context, knowledge)).toEqual([]);
    });
});
