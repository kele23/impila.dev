import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import type { TerminalSink } from "./terminals";
import { importAndStartStack, importStackFiles, startImportedStack } from "./stack-import";

const sink = {
    id: "session-1",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
} satisfies TerminalSink;

function makeHarness() {
    const imported: Array<{ stackName: string; files: unknown; actor: unknown }> = [];
    const dirs: string[] = [];
    const start = vi.fn(async () => 0);
    const stop = vi.fn(async () => 0);
    const runtime = {
        fileService: {
            importStack: vi.fn(async (stackName: string, files: unknown, actor: unknown) => {
                imported.push({ stackName, files, actor });
            }),
            ensureStackDataDir: vi.fn(async (_stackName: string, rel: string) => {
                dirs.push(rel);
            }),
            removeStackDir: vi.fn(async () => {}),
        },
        stackService: {
            getStack: vi.fn(async (name: string) => ({ name, start, stop })),
        },
        sendStackList: vi.fn(async () => {}),
    };
    return { runtime: runtime as unknown as Runtime, raw: runtime, imported, dirs, start, stop };
}

const REMAP = [{ service: "app", protocol: "tcp" as const, hostPort: "8080", newHostPort: "9090" }];
const VARIABLE_COMPOSE = ["services:", "  app:", "    ports:", '      - "${IMPILA_IMPORT_VAR}:80"', ""].join("\n");

beforeEach(() => {
    delete process.env.IMPILA_IMPORT_VAR;
    delete process.env.IMPILA_IMPORT_LOCKED;
});

describe("stack import remap", () => {
    it("imports files unchanged without a remap and creates data directories", async () => {
        const harness = makeHarness();
        await importStackFiles(harness.runtime, "web", { "compose.yaml": "services: {}\n" }, ["data"], { userId: 7 });
        expect(harness.imported).toEqual([{ stackName: "web", files: { "compose.yaml": "services: {}\n" }, actor: { userId: 7 } }]);
        expect(harness.dirs).toEqual(["data"]);
    });

    it("applies a literal remap sent as an array before writing any file", async () => {
        const harness = makeHarness();
        const compose = 'services:\n  app:\n    ports:\n      - "8080:80"\n';
        await importStackFiles(harness.runtime, "web", { "compose.yaml": compose }, undefined, { userId: 7 }, REMAP);
        const files = harness.imported[0].files as Record<string, string>;
        expect(files["compose.yaml"]).toContain("9090:80");
        expect(files["compose.yaml"]).not.toContain("8080:80");
    });

    it("applies a variable remap using the carried source resolution and starts the stack", async () => {
        const harness = makeHarness();
        await importAndStartStack(
            harness.runtime,
            sink,
            "web",
            { "compose.yaml": VARIABLE_COMPOSE, ".env": "IMPILA_IMPORT_VAR=8080\n" },
            { userId: 7 },
            { portRemap: REMAP, env: { IMPILA_IMPORT_VAR: "8080" } },
        );
        const files = harness.imported[0].files as Record<string, string>;
        expect(files["compose.yaml"]).toBe(VARIABLE_COMPOSE);
        expect(files[".env"]).toBe("IMPILA_IMPORT_VAR=9090\n");
        expect(harness.start).toHaveBeenCalledTimes(1);
    });

    it("creates .env from a carried source value when the exported stack has none", async () => {
        const harness = makeHarness();
        await importStackFiles(
            harness.runtime,
            "web",
            { "compose.yaml": VARIABLE_COMPOSE },
            undefined,
            { userId: 7 },
            { portRemap: REMAP, env: { IMPILA_IMPORT_VAR: "8080" } },
        );
        const files = harness.imported[0].files as Record<string, string>;
        expect(files[".env"]).toBe("IMPILA_IMPORT_VAR=9090\n");
    });

    it("rejects a variable locked in the target process environment before writing or starting", async () => {
        const harness = makeHarness();
        process.env.IMPILA_IMPORT_LOCKED = "8080";
        const compose = ["services:", "  app:", "    ports:", '      - "${IMPILA_IMPORT_LOCKED}:80"', ""].join("\n");
        await expect(
            importAndStartStack(
                harness.runtime,
                sink,
                "web",
                { "compose.yaml": compose, ".env": "IMPILA_IMPORT_LOCKED=8080\n" },
                { userId: 7 },
                { portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }], env: {} },
            ),
        ).rejects.toThrow(/compose variable 'IMPILA_IMPORT_LOCKED'.*locked in the server process environment/);
        expect(harness.raw.fileService.importStack).not.toHaveBeenCalled();
        expect(harness.start).not.toHaveBeenCalled();
    });

    it("rejects malformed remap transfer payloads before writing files", async () => {
        const harness = makeHarness();
        const files = { "compose.yaml": "services: {}\n" };
        const cases: Array<{ remap: unknown; pattern: RegExp }> = [
            { remap: "not-a-payload", pattern: /object or an array of remap entries/ },
            { remap: { portRemap: REMAP, env: [] }, pattern: /port remap environment must be a plain object/ },
            { remap: { portRemap: REMAP, env: { "1BAD": "1" } }, pattern: /Invalid variable name/ },
            { remap: { portRemap: REMAP, env: { GOOD: 1 } }, pattern: /Invalid value for variable 'GOOD'/ },
            { remap: { portRemap: REMAP, env: { GOOD: "x".repeat(4097) } }, pattern: /Invalid value for variable 'GOOD'/ },
            { remap: { portRemap: REMAP, env: {}, extra: true }, pattern: /Unknown field 'extra'/ },
            {
                remap: {
                    portRemap: REMAP,
                    env: Object.fromEntries(Array.from({ length: 201 }, (_v, i) => ["VAR_" + i, "1"])),
                },
                pattern: /at most 200 variables/,
            },
        ];
        for (const item of cases) {
            await expect(importStackFiles(harness.runtime, "web", files, undefined, { userId: 7 }, item.remap)).rejects.toThrow(
                item.pattern,
            );
        }
        expect(harness.raw.fileService.importStack).not.toHaveBeenCalled();
    });

    it("rejects non-object files or non-text file contents when a remap must be applied", async () => {
        const harness = makeHarness();
        await expect(importStackFiles(harness.runtime, "web", "nope", undefined, { userId: 7 }, REMAP)).rejects.toThrow(
            /Stack files must be an object when applying a port remap/,
        );
        await expect(
            importStackFiles(harness.runtime, "web", { "compose.yaml": Buffer.from("x") }, undefined, { userId: 7 }, REMAP),
        ).rejects.toThrow(/Stack files must contain text content when applying a port remap/);
        expect(harness.raw.fileService.importStack).not.toHaveBeenCalled();
    });

    it("removes the imported stack when starting fails", async () => {
        const harness = makeHarness();
        harness.start.mockRejectedValueOnce(new Error("start boom"));
        await expect(startImportedStack(harness.runtime, sink, "web")).rejects.toThrow(/start boom/);
        expect(harness.stop).toHaveBeenCalledTimes(1);
        expect(harness.raw.fileService.removeStackDir).toHaveBeenCalledWith("web");
    });
});
