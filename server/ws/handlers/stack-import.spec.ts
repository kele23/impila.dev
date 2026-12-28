import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcContext, RpcHandler, RpcReply } from "../context";
import type { Runtime } from "../../runtime";
import { stackImportHandlers } from "./stack-import";

const REMAP = [{ service: "app", hostPort: "8080", newHostPort: "9090" }];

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
    const session = {
        id: "peer:node-a",
        endpoint: "",
        userID: 7,
        isConnected: () => true,
        onTerminalWrite() {},
        onTerminalExit() {},
    };
    return { runtime, session, imported, dirs, start };
}

async function call(handler: RpcHandler, harness: ReturnType<typeof makeHarness>, args: unknown[]) {
    const reply = vi.fn();
    const context = { runtime: harness.runtime as unknown as Runtime, session: harness.session } as unknown as RpcContext;
    await handler(context, args, reply as unknown as RpcReply);
    return reply.mock.calls[0]?.[0] as Record<string, unknown>;
}

beforeEach(() => {
    delete process.env.IMPILA_HANDLER_LOCKED;
});

describe("stack import WS handlers", () => {
    it("importStack applies the optional third remap argument before starting", async () => {
        const harness = makeHarness();
        const compose = ["services:", "  app:", "    ports:", '      - "${IMPILA_HANDLER_VAR}:80"', ""].join("\n");
        const reply = await call(stackImportHandlers.importStack, harness, [
            "web",
            { "compose.yaml": compose, ".env": "IMPILA_HANDLER_VAR=8080\n" },
            { portRemap: REMAP, env: { IMPILA_HANDLER_VAR: "8080" } },
        ]);
        expect(reply).toEqual({ ok: true });
        const files = harness.imported[0].files as Record<string, string>;
        expect(files["compose.yaml"]).toBe(compose);
        expect(files[".env"]).toBe("IMPILA_HANDLER_VAR=9090\n");
        expect(harness.start).toHaveBeenCalledTimes(1);
    });

    it("importStackFiles applies the optional fourth remap argument and creates directories", async () => {
        const harness = makeHarness();
        const compose = 'services:\n  app:\n    ports:\n      - "8080:80"\n';
        const reply = await call(stackImportHandlers.importStackFiles, harness, ["web", { "compose.yaml": compose }, ["data"], REMAP]);
        expect(reply).toEqual({ ok: true });
        const files = harness.imported[0].files as Record<string, string>;
        expect(files["compose.yaml"]).toContain("9090:80");
        expect(harness.dirs).toEqual(["data"]);
        expect(harness.start).not.toHaveBeenCalled();
    });

    it("rejects locked variables and malformed remap arguments before importing or starting", async () => {
        const harness = makeHarness();
        process.env.IMPILA_HANDLER_LOCKED = "8080";
        const lockedCompose = ["services:", "  app:", "    ports:", '      - "${IMPILA_HANDLER_LOCKED}:80"', ""].join("\n");
        const locked = await call(stackImportHandlers.importStack, harness, [
            "web",
            { "compose.yaml": lockedCompose, ".env": "IMPILA_HANDLER_LOCKED=8080\n" },
            { portRemap: [{ service: "app", hostPort: "8080", newHostPort: "9090" }], env: {} },
        ]);
        expect(locked).toMatchObject({
            ok: false,
            message: expect.stringMatching(/compose variable 'IMPILA_HANDLER_LOCKED'.*locked in the server process environment/),
        });
        expect(harness.imported).toHaveLength(0);
        expect(harness.start).not.toHaveBeenCalled();

        const malformed = await call(stackImportHandlers.importStack, harness, [
            "web",
            { "compose.yaml": "services: {}\n" },
            { portRemap: REMAP, env: { GOOD: "x".repeat(4097) } },
        ]);
        expect(malformed).toMatchObject({
            ok: false,
            message: expect.stringMatching(/Invalid value for variable 'GOOD' in port remap environment/),
        });
        const malformedFiles = await call(stackImportHandlers.importStackFiles, harness, [
            "web",
            { "compose.yaml": "services: {}\n" },
            undefined,
            "not-an-object",
        ]);
        expect(malformedFiles).toMatchObject({
            ok: false,
            message: expect.stringMatching(/object or an array of remap entries/),
        });
        expect(harness.imported).toHaveLength(0);
        expect(harness.start).not.toHaveBeenCalled();
    });
});
