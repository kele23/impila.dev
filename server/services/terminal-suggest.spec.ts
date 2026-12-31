import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserRow } from "../db/repositories";
import { DockerCompletionService } from "./docker-completion";
import {
    isContainedRealPath,
    isMainTerminalAtPrompt,
    isShellForegroundProcessGroup,
    parseComposeServiceNames,
    relativeIsContained,
    resolveComposeFilePath,
    resolveMainTerminalCwd,
    resolveStackFromDirectory,
    stackNameFromRelative,
    TerminalSuggestService,
    type TerminalSuggestRuntime,
    type TerminalSuggestServiceOptions,
} from "./terminal-suggest";
import { InteractiveTerminal, MainTerminal, Terminal } from "./terminals";

let root: string;
let stacksDir: string;

async function writeStack(name: string, composeFileName: string, yaml: string) {
    const dir = path.join(stacksDir, name);
    await fs.mkdir(dir, { recursive: true });
    if (composeFileName.length > 0) {
        await fs.writeFile(path.join(dir, composeFileName), yaml, "utf-8");
    }
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "impila-terminal-suggest-"));
    stacksDir = path.join(root, "stacks");
    await fs.mkdir(stacksDir, { recursive: true });
    await writeStack("alpha", "compose.yaml", "services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n");
    await writeStack("beta", "compose.yml", "services:\n  api:\n    image: api\n");
    await writeStack("bad", "compose.yaml", "services: [not-an-object\n");
    await writeStack("nocompose", "", "");
    await fs.mkdir(path.join(root, "outside"), { recursive: true });
    await fs.writeFile(path.join(root, "outside", "compose.yaml"), "services:\n  secret: {}\n", "utf-8");
});

afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

function makeRuntime(options: { allowed?: (stack: string) => boolean; terminalStacks?: Record<string, string> } = {}) {
    const canViewStack = vi.fn((_user: UserRow, _endpoint: string, stackName: string) =>
        options.allowed ? options.allowed(stackName) : true,
    );
    const getTerminalStack = vi.fn((terminalName: string) => {
        const stackName = options.terminalStacks?.[terminalName];
        return stackName ? { endpoint: "", stackName } : undefined;
    });
    const runtime: TerminalSuggestRuntime = {
        config: { stacksDir },
        authz: { canViewStack },
        getTerminalStack,
    };
    return { runtime, canViewStack, getTerminalStack };
}

function makeDocker(
    result: { supported: boolean; suggestions: Array<{ value: string; description?: string }>; truncated: boolean; directive?: number } = {
        supported: false,
        suggestions: [],
        truncated: false,
    },
) {
    const complete = vi.fn(async () => result);
    const reset = vi.fn();
    const service = { complete, reset } as unknown as DockerCompletionService;
    return { service, complete, reset };
}

function makeMain(cwd: string, pid?: number): MainTerminal {
    const terminal = Object.create(MainTerminal.prototype) as MainTerminal;
    Object.defineProperty(terminal, "workingDirectory", { value: cwd, configurable: true });
    Object.defineProperty(terminal, "ptyProcess", { value: pid ? { pid } : undefined, configurable: true });
    return terminal;
}

function makeInteractive(cwd: string): InteractiveTerminal {
    const terminal = Object.create(InteractiveTerminal.prototype) as InteractiveTerminal;
    Object.defineProperty(terminal, "workingDirectory", { value: cwd, configurable: true });
    return terminal;
}

function makePlainTerminal(cwd: string): Terminal {
    const terminal = Object.create(Terminal.prototype) as Terminal;
    Object.defineProperty(terminal, "workingDirectory", { value: cwd, configurable: true });
    return terminal;
}

function makeService(
    runtimeOptions: { allowed?: (stack: string) => boolean; terminalStacks?: Record<string, string> } = {},
    options: TerminalSuggestServiceOptions & { docker?: ReturnType<typeof makeDocker> } = {},
) {
    const runtime = makeRuntime(runtimeOptions);
    const { docker: dockerOption, ...serviceOptions } = options;
    const docker = dockerOption ?? makeDocker();
    const service = new TerminalSuggestService(runtime.runtime, {
        platform: "linux",
        readLink: async () => path.join(stacksDir, "alpha"),
        readProcStat: async () => statFor(1234, 1234),
        dockerCompletion: docker.service,
        ...serviceOptions,
    });
    return { service, runtime: runtime.runtime, canViewStack: runtime.canViewStack, getTerminalStack: runtime.getTerminalStack, docker };
}

async function run(
    service: TerminalSuggestService,
    terminal: Terminal,
    line: string,
    options: { cursor?: number; terminalName?: string; user?: UserRow } = {},
) {
    return service.suggest({
        terminal,
        terminalName: options.terminalName ?? "term",
        line,
        cursor: options.cursor ?? line.length,
        endpoint: "",
        user: options.user,
    });
}

function statFor(pgrp: number, tpgid: number, comm = "bash"): string {
    return `${pgrp} (${comm}) S 1 ${pgrp} ${pgrp} 34816 ${tpgid} 0 -1 0 0 0`;
}

function user(role: "admin" | "user" = "user"): UserRow {
    return { id: 7, username: "alice", role, active: 1 } as unknown as UserRow;
}

describe("path helpers and cwd resolution", () => {
    it("keeps containment checks safe across separators and traversal", () => {
        expect(relativeIsContained("a/b")).toBe(true);
        expect(relativeIsContained("..")).toBe(false);
        expect(relativeIsContained("../a")).toBe(false);
        expect(relativeIsContained("..\\a")).toBe(false);
        expect(relativeIsContained("a/../../b")).toBe(false);
        expect(relativeIsContained("/abs")).toBe(false);
        expect(relativeIsContained(".")).toBe(false);
        expect(stackNameFromRelative("a\\b")).toBe("a");
        expect(stackNameFromRelative("../a")).toBeUndefined();
        expect(isContainedRealPath("/opt/stacks", "/opt/stacks/web")).toBe(true);
        expect(isContainedRealPath("/opt/stacks", "/opt/stacks-evil/web")).toBe(false);
    });

    it("resolves directories under the stacks root to a stack", async () => {
        await fs.mkdir(path.join(stacksDir, "alpha", "sub"), { recursive: true });
        expect(await resolveStackFromDirectory(stacksDir, stacksDir)).toEqual({ isStacksRoot: true });
        expect(await resolveStackFromDirectory(stacksDir, path.join(stacksDir, "alpha"))).toEqual({
            stackName: "alpha",
            isStacksRoot: false,
        });
        expect(await resolveStackFromDirectory(stacksDir, path.join(stacksDir, "alpha", "sub"))).toMatchObject({
            stackName: "alpha",
        });
        expect(await resolveStackFromDirectory(stacksDir, path.join(stacksDir, "alpha", "..", "beta"))).toMatchObject({
            stackName: "beta",
        });
        expect(await resolveStackFromDirectory(stacksDir, path.join(root, "outside"))).toEqual({ isStacksRoot: false });
        expect(await resolveStackFromDirectory(stacksDir, path.join(stacksDir, "nocompose"))).toEqual({ isStacksRoot: false });
        expect(await resolveStackFromDirectory(path.join(root, "missing"), stacksDir)).toEqual({ isStacksRoot: false });
    });

    const symlinkIt = process.platform === "win32" ? it.skip : it;
    symlinkIt("rejects symlinked directories and compose files that escape the stacks root", async () => {
        await fs.symlink(path.join(root, "outside"), path.join(stacksDir, "escape"), "dir");
        expect(await resolveStackFromDirectory(stacksDir, path.join(stacksDir, "escape"))).toEqual({ isStacksRoot: false });
        await fs.symlink(path.join(root, "outside", "compose.yaml"), path.join(stacksDir, "beta", "leak.yaml"));
        expect(await resolveComposeFilePath(stacksDir, "beta/leak.yaml", stacksDir)).toBeUndefined();
        expect(await resolveComposeFilePath(stacksDir, "escape/compose.yaml", stacksDir)).toBeUndefined();
    });

    it("resolves explicit compose file values relative to the cwd", async () => {
        const alphaReal = await fs.realpath(path.join(stacksDir, "alpha", "compose.yaml"));
        expect(await resolveComposeFilePath(stacksDir, "alpha/compose.yaml", stacksDir)).toEqual({
            stackName: "alpha",
            filePath: alphaReal,
        });
        expect(await resolveComposeFilePath(stacksDir, "compose.yaml", path.join(stacksDir, "alpha"))).toEqual({
            stackName: "alpha",
            filePath: alphaReal,
        });
        expect(await resolveComposeFilePath(stacksDir, "../outside/compose.yaml", stacksDir)).toBeUndefined();
        expect(await resolveComposeFilePath(stacksDir, path.join(root, "outside", "compose.yaml"), stacksDir)).toBeUndefined();
        expect(await resolveComposeFilePath(stacksDir, "global.env", stacksDir)).toBeUndefined();
    });

    it("reads the live console cwd from /proc on Linux and falls back elsewere", async () => {
        const term = makeMain(stacksDir, 4242);
        const readLink = vi.fn(async () => path.join(stacksDir, "alpha"));
        expect(await resolveMainTerminalCwd(term, { platform: "linux", readLink })).toBe(path.join(stacksDir, "alpha"));
        expect(readLink).toHaveBeenCalledWith("/proc/4242/cwd");

        readLink.mockRejectedValueOnce(new Error("gone"));
        expect(await resolveMainTerminalCwd(term, { platform: "linux", readLink })).toBe(stacksDir);

        const deletedRead = vi.fn(async () => path.join(stacksDir, "alpha") + " (deleted)");
        expect(await resolveMainTerminalCwd(term, { platform: "linux", readLink: deletedRead })).toBe(stacksDir);

        const winRead = vi.fn(async () => path.join(stacksDir, "alpha"));
        expect(await resolveMainTerminalCwd(term, { platform: "win32", readLink: winRead })).toBe(stacksDir);
        expect(winRead).not.toHaveBeenCalled();

        const noPid = makeMain(stacksDir);
        expect(await resolveMainTerminalCwd(noPid, { platform: "linux", readLink })).toBe(stacksDir);
    });
});

describe("compose service extraction", () => {
    it("returns sorted service names and handles invalid or missing shapes", () => {
        expect(parseComposeServiceNames("services:\n  web: {}\n  db: {}\n")).toEqual(["db", "web"]);
        expect(parseComposeServiceNames("services: [not-an-object\n")).toEqual([]);
        expect(parseComposeServiceNames("services: []\n")).toEqual([]);
        expect(parseComposeServiceNames("version: '3'\n")).toEqual([]);
        expect(parseComposeServiceNames("services:\n  'bad name': {}\n  ok: {}\n")).toEqual(["ok"]);
        expect(parseComposeServiceNames("- not-an-object\n")).toEqual([]);
    });

    it("caches parsed compose files and invalidates on mtime or size changes", async () => {
        const { service } = makeService();
        const terminal = makeMain(stacksDir, 1);
        const readSpy = vi.spyOn(fs, "readFile");
        const first = await run(service, terminal, "dc ps ");
        expect(first.suggestions.map((item) => item.value)).toEqual(["db", "web"]);
        await run(service, terminal, "dc ps ");
        const composeReads = readSpy.mock.calls.filter((call) => String(call[0]).endsWith("compose.yaml"));
        expect(composeReads.length).toBe(1);

        const composePath = path.join(stacksDir, "alpha", "compose.yaml");
        await fs.writeFile(composePath, "services:\n  web:\n    image: nginx\n  cache:\n    image: redis\n", "utf-8");
        await fs.utimes(composePath, new Date(), new Date(Date.now() + 3000));
        const second = await run(service, terminal, "dc ps ");
        expect(second.suggestions.map((item) => item.value)).toEqual(["cache", "web"]);
        readSpy.mockRestore();
    });
});

describe("host console context", () => {
    it("suggests services of the cwd stack and stack files from the stacks root", async () => {
        let liveCwd = path.join(stacksDir, "alpha");
        const { service, docker } = makeService({}, { readLink: async () => liveCwd });
        const terminal = makeMain(stacksDir, 9);
        const services = await run(service, terminal, "dc ps ");
        expect(services).toMatchObject({ ok: true, fallback: false, source: "dockge", start: 6, end: 6 });
        expect(services.suggestions.map((item) => item.value)).toEqual(["db", "web"]);
        expect(services.suggestions[0]).toMatchObject({ kind: "service", description: "Service in stack alpha" });
        expect(docker.complete).toHaveBeenCalledWith(["compose", "ps", ""], path.join(stacksDir, "alpha"));

        liveCwd = stacksDir;
        const cd = await run(service, terminal, "cd ");
        expect(cd.suggestions.map((item) => item.value)).toEqual(["alpha/", "bad/", "beta/"]);
        const files = await run(service, terminal, "dc -f ");
        expect(files.suggestions.map((item) => item.value)).toEqual(["alpha/compose.yaml", "bad/compose.yaml", "beta/compose.yml"]);
        expect(files.suggestions[0].kind).toBe("path");
    });

    it("uses the live bash cwd and falls back to workingDirectory on read errors", async () => {
        const readLink = vi.fn(async () => path.join(stacksDir, "beta"));
        const { service } = makeService({}, { readLink });
        const term = makeMain(stacksDir, 7);
        const beta = await run(service, term, "dc ps ");
        expect(beta.suggestions.map((item) => item.value)).toEqual(["api"]);
        readLink.mockRejectedValueOnce(new Error("gone"));
        const fallback = await run(service, makeMain(path.join(stacksDir, "alpha"), 8), "dc ps ");
        expect(fallback.suggestions.map((item) => item.value)).toEqual(["db", "web"]);
    });

    it("does not suggest stacks or -f files when the console is outside the stacks root", async () => {
        const { service } = makeService({}, { readLink: async () => path.join(root, "outside") });
        const term = makeMain(stacksDir, 3);
        const services = await run(service, term, "dc ps ");
        expect(services).toMatchObject({ fallback: true, suggestions: [] });
        const cd = await run(service, term, "cd ");
        expect(cd).toMatchObject({ fallback: true, suggestions: [] });
        const files = await run(service, term, "dc -f ");
        expect(files).toMatchObject({ fallback: true, suggestions: [] });
    });

    it("does not offer host stack names when cwd is inside a stack", async () => {
        const alpha = path.join(stacksDir, "alpha");
        const { service } = makeService({}, { readLink: async () => alpha });
        const term = makeMain(alpha, 3);
        expect((await run(service, term, "cd ")).suggestions).toEqual([]);
        expect((await run(service, term, "dc -f ")).suggestions).toEqual([]);
        expect((await run(service, term, "dc ps ")).suggestions.map((item) => item.value)).toEqual(["db", "web"]);
    });

    it("uses explicit -f compose files, rejecting paths outside the stacks root", async () => {
        const { service } = makeService({}, { readLink: async () => stacksDir });
        const term = makeMain(stacksDir, 1);
        expect((await run(service, term, "dc -f beta/compose.yml up ")).suggestions.map((item) => item.value)).toEqual(["api"]);
        expect((await run(service, term, "docker compose --file=beta/compose.yml ps ")).suggestions.map((item) => item.value)).toEqual([
            "api",
        ]);
        expect((await run(service, term, "dc -f al")).suggestions.map((item) => item.value)).toEqual(["alpha/compose.yaml"]);
        expect((await run(service, term, "dc -f ../outside/compose.yaml up ")).suggestions).toEqual([]);
        expect((await run(service, term, "dc -f beta/compose.yml up ")).start).toBe(26);
    });

    it("returns a bounded payload with safe suggestion values and descriptions", async () => {
        const manyServices = "services:\n" + Array.from({ length: 80 }, (_, index) => "  svc" + index + ": {}").join("\n") + "\n";
        await writeStack("gamma", "compose.yaml", manyServices);
        const dockerItems = Array.from({ length: 100 }, (_, index) => ({
            value: "--flag-" + index,
            description: "d".repeat(300),
        }));
        const { service } = makeService({}, { docker: makeDocker({ supported: true, suggestions: dockerItems, truncated: true }) });
        const term = makeMain(stacksDir, 1);
        const result = await run(service, term, "dc ps ");
        expect(result.suggestions.length).toBeLessThanOrEqual(50);
        for (const suggestion of result.suggestions) {
            expect(suggestion.label.length).toBeLessThanOrEqual(120);
            expect(suggestion.description?.length ?? 0).toBeLessThanOrEqual(160);
            expect(suggestion.value).toMatch(/^[A-Za-z0-9_./:@%+=,~-]+$/);
        }
        const flags = await run(service, term, "dc up --fl");
        expect(flags.suggestions.length).toBeLessThanOrEqual(50);
        for (const suggestion of flags.suggestions) {
            expect(suggestion.description?.length ?? 0).toBeLessThanOrEqual(160);
        }
    });

    it("falls back on invalid or missing compose files", async () => {
        const { service } = makeService({}, { readLink: async () => path.join(stacksDir, "bad") });
        const term = makeMain(stacksDir, 1);
        expect(await run(service, term, "dc ps ")).toMatchObject({ ok: true, fallback: true, suggestions: [] });
        expect(await run(service, makeMain(path.join(stacksDir, "nocompose"), 2), "dc ps ")).toMatchObject({
            fallback: true,
            suggestions: [],
        });
    });
});

describe("container shells and ACL handling", () => {
    it("falls back for container shells so Tab stays with the native shell", async () => {
        const docker = makeDocker();
        const { service } = makeService({ terminalStacks: { "exec-1": "beta" } }, { docker });
        const terminal = makeInteractive(stacksDir);
        for (const line of ["dc ps ", "dc ", "cd ", "dc -f "]) {
            const result = await run(service, terminal, line, { terminalName: "exec-1", user: user("user") });
            expect(result, line).toMatchObject({ ok: true, fallback: true, suggestions: [], source: "none" });
            expect(result.start).toBe(line.length);
            expect(result.end).toBe(line.length);
        }
        expect(docker.complete).not.toHaveBeenCalled();
    });

    it("filters stack and service names by the user's stack grants", async () => {
        const { service, canViewStack } = makeService({ allowed: (stack) => stack === "alpha" }, { readLink: async () => stacksDir });
        const term = makeMain(stacksDir, 1);
        const alice = user("user");
        expect((await run(service, term, "cd ", { user: alice })).suggestions.map((item) => item.value)).toEqual(["alpha/"]);
        expect((await run(service, term, "dc -f ", { user: alice })).suggestions.map((item) => item.value)).toEqual(["alpha/compose.yaml"]);
        const other = await run(service, term, "dc -f beta/compose.yml up ", { user: alice });
        expect(other).toMatchObject({ fallback: true, suggestions: [] });
        expect(canViewStack).toHaveBeenCalledWith(alice, "", "alpha");
        expect(canViewStack).toHaveBeenCalledWith(alice, "", "beta");
    });

    it("never leaks services of a stack the user cannot view from a container shell", async () => {
        const { service } = makeService({ allowed: () => false, terminalStacks: { "exec-1": "beta" } });
        const terminal = makeInteractive(stacksDir);
        const denied = await run(service, terminal, "dc ps ", { terminalName: "exec-1", user: user("user") });
        expect(denied).toMatchObject({ fallback: true, suggestions: [] });
        expect(JSON.stringify(denied)).not.toContain("api");
        const commands = await run(service, terminal, "dc ", { terminalName: "exec-1", user: user("user") });
        expect(commands).toMatchObject({ fallback: true, suggestions: [] });
        expect(JSON.stringify(commands)).not.toContain("api");
    });

    it("does not filter when there is no user (authenticated peer tunnel)", async () => {
        const { service } = makeService({ allowed: () => false });
        const term = makeMain(stacksDir, 1);
        expect((await run(service, term, "dc ps ")).suggestions.map((item) => item.value)).toEqual(["db", "web"]);
    });

    it("falls back for non-interactive or non-shell terminals", async () => {
        const { service } = makeService({ terminalStacks: { term: "alpha" } });
        expect(await run(service, makePlainTerminal(stacksDir), "dc ps ", { user: user("admin") })).toMatchObject({
            fallback: true,
            suggestions: [],
        });
        expect(await run(service, makeInteractive(stacksDir), "dc ps ", { user: user("admin") })).toMatchObject({
            fallback: true,
            suggestions: [],
        });
        expect(await run(service, makeMain(stacksDir, 1), "dc ps ", { user: user("admin") })).toMatchObject({
            fallback: false,
        });
    });
});

describe("host shell prompt detection", () => {
    it("parses pgrp and tpgid after the command name", () => {
        expect(isShellForegroundProcessGroup(statFor(1234, 1234))).toBe(true);
        expect(isShellForegroundProcessGroup(statFor(1234, 1234, "bash (job)"))).toBe(true);
        expect(isShellForegroundProcessGroup(statFor(1234, 5678))).toBe(false);
        expect(isShellForegroundProcessGroup("")).toBe(false);
        expect(isShellForegroundProcessGroup("1234 (bash) S 1 1234")).toBe(false);
        expect(isShellForegroundProcessGroup("1234 (bash) S 1 0 0 0 0")).toBe(false);
        expect(isShellForegroundProcessGroup("1234 (bash) S 1 abc 1234 0 1234")).toBe(false);
    });

    it("checks /proc/<pid>/stat on Linux and falls back elsewhere", async () => {
        const paths: string[] = [];
        const term = makeMain(stacksDir, 4242);
        const readProcStat = async (target: string) => {
            paths.push(target);
            return statFor(4242, 4242);
        };
        expect(await isMainTerminalAtPrompt(term, { platform: "linux", readProcStat })).toBe(true);
        expect(paths).toEqual(["/proc/4242/stat"]);
        expect(await isMainTerminalAtPrompt(term, { platform: "linux", readProcStat: async () => statFor(4242, 9999) })).toBe(false);
        expect(
            await isMainTerminalAtPrompt(term, {
                platform: "win32",
                readProcStat: async () => statFor(4242, 4242),
            }),
        ).toBe(false);
        expect(
            await isMainTerminalAtPrompt(term, {
                platform: "linux",
                readProcStat: async () => {
                    throw new Error("gone");
                },
            }),
        ).toBe(false);
        expect(
            await isMainTerminalAtPrompt(makeMain(stacksDir), {
                platform: "linux",
                readProcStat: async () => statFor(1, 1),
            }),
        ).toBe(false);
    });

    it("falls back when a foreground program owns the host shell PTY", async () => {
        const docker = makeDocker({ supported: true, truncated: false, suggestions: [{ value: "x" }] });
        const { service } = makeService({}, { docker, readProcStat: async () => statFor(1234, 5678) });
        const term = makeMain(stacksDir, 1234);
        expect(await run(service, term, "dc ps ")).toMatchObject({
            ok: true,
            fallback: true,
            suggestions: [],
            source: "none",
            start: 6,
            end: 6,
        });
        expect(await run(service, term, "dc ")).toMatchObject({ fallback: true, suggestions: [] });
        expect(docker.complete).not.toHaveBeenCalled();
    });

    it("falls back for incomplete multi-line shell input", async () => {
        const { service } = makeService();
        const term = makeMain(stacksDir, 1);
        for (const line of ['dc "ps', "dc ps \\", "cat <<EOF", "echo hi |"]) {
            expect(await run(service, term, line), JSON.stringify(line)).toMatchObject({
                ok: true,
                fallback: true,
                suggestions: [],
            });
        }
        expect((await run(service, term, "dc ps ")).suggestions.map((item) => item.value)).toEqual(["db", "web"]);
    });
});

describe("Docker passthrough and fallback", () => {
    it("merges Docker __complete results and keeps built-in descriptions", async () => {
        const docker = makeDocker({
            supported: true,
            truncated: false,
            suggestions: [
                { value: "--scale", description: "docker scale" },
                { value: "--foo-docker", description: "docker only" },
            ],
        });
        const { service } = makeService({}, { docker });
        const term = makeMain(stacksDir, 1);
        const result = await run(service, term, "dc up --");
        expect(docker.complete).toHaveBeenCalledWith(["compose", "up", "--"], path.join(stacksDir, "alpha"));
        const scale = result.suggestions.find((item) => item.value === "--scale");
        expect(scale?.description).toBe("Scale SERVICE to NUM instances");
        expect(result.suggestions.map((item) => item.value)).toContain("--foo-docker");
        expect(result.source).toBe("dockge");
    });

    it("reports Docker as the source when only Docker completed the token", async () => {
        const docker = makeDocker({
            supported: true,
            truncated: false,
            suggestions: [{ value: "--foobar", description: "from docker" }],
        });
        const { service } = makeService({}, { docker });
        const term = makeMain(stacksDir, 1);
        const result = await run(service, term, "dc up --foo");
        expect(result).toMatchObject({ fallback: false, source: "docker" });
        expect(result.suggestions).toEqual([{ value: "--foobar", label: "--foobar", kind: "flag", description: "from docker" }]);
    });

    it("falls back gracefully when Docker is unsupported and filters unsafe output", async () => {
        const unsupported = makeService({}, { docker: makeDocker() });
        const term = makeMain(stacksDir, 1);
        expect(await run(unsupported.service, term, "dc up --zzz")).toMatchObject({ fallback: true, suggestions: [], source: "none" });
        const unsafeDocker = makeDocker({
            supported: true,
            truncated: false,
            suggestions: [{ value: "--x;rm -rf /" }],
        });
        const unsafe = makeService({}, { docker: unsafeDocker });
        expect(await run(unsafe.service, term, "dc up --x")).toMatchObject({ fallback: true, suggestions: [] });
    });

    it("does not call Docker for non-docker contexts or container shells", async () => {
        const docker = makeDocker({ supported: true, truncated: false, suggestions: [{ value: "docker-only" }] });
        const { service } = makeService({}, { docker });
        const term = makeMain(stacksDir, 1);
        await run(service, term, "cd ");
        await run(service, term, "do");
        await run(service, term, "ls ");
        expect(docker.complete).not.toHaveBeenCalled();
    });

    it("returns fallback ranges and handles long lines and empty input", async () => {
        const { service } = makeService();
        const term = makeMain(stacksDir, 1);
        expect(await run(service, term, "")).toMatchObject({ fallback: true, suggestions: [], start: 0, end: 0 });
        expect(await run(service, term, "ls ")).toMatchObject({ fallback: true, suggestions: [], start: 3, end: 3 });
        const longLine = "dc ps " + "x".repeat(5000);
        const long = await run(service, term, longLine);
        expect(long).toMatchObject({ fallback: true, suggestions: [], start: longLine.length, end: longLine.length });
        const mid = await run(service, term, "dc ps we");
        expect(mid).toMatchObject({ fallback: false, start: 6, end: 8 });
        expect(mid.suggestions.map((item) => item.value)).toEqual(["web"]);
    });
});
