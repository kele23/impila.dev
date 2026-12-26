import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Runtime } from "../runtime";
import { FileService } from "../services/files";
import { StackService } from "../services/stacks";
import type { SettingsService } from "../services/settings";
import type { TerminalService } from "../services/terminals";
import type { ApiScope, ApiTokenPrincipal } from "../services/api-tokens";
import { buildMcpServer, MCP_TOOLS } from "./tools";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function principal(scopes: ApiScope[]): ApiTokenPrincipal {
    return { tokenId: 11, userId: 7, username: "alice", role: "admin", scopes };
}

function makeRuntime(overrides: Record<string, unknown> = {}) {
    const mcpAudit = { record: vi.fn() };
    const authz = {
        requireUser: vi.fn((userId: number) => ({ id: userId, username: "alice", role: "admin" })),
        requireAdmin: vi.fn(),
        requireStackAccess: vi.fn(),
        requireStackCreate: vi.fn(),
        canViewStack: vi.fn(() => true),
        getStackTags: vi.fn(() => []),
    };
    const accessControl = {
        setStackTagsInternal: vi.fn(),
        clearStackTags: vi.fn(),
    };
    const runtime = {
        packageVersion: "1.5.0",
        mcpAudit,
        sendStackList: vi.fn(async () => undefined),
        stackService: {
            getStack: vi.fn(),
            getStackList: vi.fn(),
            validateCanonicalWrite: vi.fn(() => true),
        },
        fileService: {
            read: vi.fn(),
            write: vi.fn(),
            listDir: vi.fn(),
            create: vi.fn(),
            rename: vi.fn(),
            delete: vi.fn(),
        },
        terminalService: { getTerminal: vi.fn() },
        authz,
        accessControl,
        ...overrides,
    };
    return { runtime: runtime as unknown as Runtime, mcpAudit, sendStackList: runtime.sendStackList as ReturnType<typeof vi.fn> };
}

function realFileRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-mcp-tools-"));
    tempDirs.push(dir);
    const stackService = new StackService(dir, {} as TerminalService, {} as SettingsService);
    const fileService = new FileService(dir, stackService);
    const sendStackList = vi.fn(async () => undefined);
    const mcpAudit = { record: vi.fn() };
    const authz = {
        requireUser: vi.fn((userId: number) => ({ id: userId, username: "alice", role: "admin" })),
        requireAdmin: vi.fn(),
        requireStackAccess: vi.fn(),
        requireStackCreate: vi.fn(),
        canViewStack: vi.fn(() => true),
        getStackTags: vi.fn(() => []),
    };
    const accessControl = {
        setStackTagsInternal: vi.fn(),
        clearStackTags: vi.fn(),
    };
    const runtime = {
        packageVersion: "1.5.0",
        stacksDir: dir,
        mcpAudit,
        sendStackList,
        stackService,
        fileService,
        terminalService: { getTerminal: vi.fn() },
        authz,
        accessControl,
    } as unknown as Runtime;
    return { dir, runtime, sendStackList, mcpAudit };
}

async function withClient<T>(runtime: Runtime, who: ApiTokenPrincipal, fn: (client: Client) => Promise<T>): Promise<T> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer(runtime, who);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
        return await fn(client);
    } finally {
        await client.close();
        await server.close();
    }
}

function parseText(result: unknown) {
    const content = ((result as { content?: unknown }).content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.find((item) => item.type === "text")?.text ?? "";
    return JSON.parse(text) as Record<string, unknown>;
}

describe("MCP tool registration", () => {
    it("exposes only tools allowed by the token scopes", async () => {
        const { runtime } = makeRuntime();
        const readNames = [
            "stacks_list",
            "stack_get",
            "stack_services_status",
            "stack_logs",
            "stack_operation_status",
            "docker_stats",
            "files_list",
            "file_read",
        ];
        const writeOnlyNames = MCP_TOOLS.filter((tool) => tool.scope === "write").map((tool) => tool.name);
        const adminOnlyNames = MCP_TOOLS.filter((tool) => tool.scope === "admin").map((tool) => tool.name);
        expect(writeOnlyNames).toEqual([
            "stack_save",
            "stack_deploy",
            "stack_start",
            "stack_stop",
            "stack_restart",
            "stack_update",
            "stack_operation_stop",
            "service_start",
            "service_stop",
            "service_restart",
            "file_write",
            "file_create",
            "file_rename",
            "file_delete",
        ]);
        expect(adminOnlyNames).toEqual(["stack_down", "stack_delete", "stack_exec"]);

        const readTools = await withClient(runtime, principal(["read"]), async (client) => (await client.listTools()).tools);
        expect(readTools.map((tool) => tool.name)).toEqual(readNames);
        for (const tool of readTools) {
            expect(tool.annotations?.readOnlyHint).toBe(true);
            expect(tool.annotations?.destructiveHint).toBe(false);
        }

        const writeTools = await withClient(runtime, principal(["read", "write"]), async (client) => (await client.listTools()).tools);
        expect(writeTools.map((tool) => tool.name)).toEqual([...readNames, ...writeOnlyNames]);
        expect(writeTools.some((tool) => adminOnlyNames.includes(tool.name))).toBe(false);

        const allTools = await withClient(
            runtime,
            principal(["read", "write", "admin"]),
            async (client) => (await client.listTools()).tools,
        );
        expect(allTools.map((tool) => tool.name)).toEqual([...readNames, ...writeOnlyNames, ...adminOnlyNames]);
        const annotations = Object.fromEntries(allTools.map((tool) => [tool.name, tool.annotations]));
        expect(annotations.stack_get?.readOnlyHint).toBe(true);
        expect(annotations.stack_delete?.destructiveHint).toBe(true);
        expect(annotations.stack_down?.destructiveHint).toBe(true);
        expect(annotations.stack_exec?.destructiveHint).toBe(true);
        expect(annotations.file_delete?.destructiveHint).toBe(true);
        expect(annotations.file_write?.destructiveHint).toBe(true);
        expect(annotations.file_create?.destructiveHint).toBe(false);
        expect(annotations.stack_deploy?.destructiveHint).toBe(false);
    });
});

describe("MCP tool execution and auditing", () => {
    it("returns JSON text content and records a successful audit entry", async () => {
        const { runtime, mcpAudit, sendStackList } = makeRuntime();
        const fileRead = vi.fn(async () => ({ content: "services: {}", size: 14, mtimeMs: 1234 }));
        runtime.fileService.read = fileRead as unknown as Runtime["fileService"]["read"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "file_read", arguments: { stack: "demo", path: "compose.yaml" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, content: "services: {}", size: 14, mtimeMs: 1234 });
        expect(fileRead).toHaveBeenCalledWith("demo", "compose.yaml");
        expect(mcpAudit.record).toHaveBeenCalledWith({
            tokenId: 11,
            userId: 7,
            tool: "file_read",
            requiredScope: "read",
            ok: true,
            errorCode: null,
            durationMs: expect.any(Number),
        });
        expect(sendStackList).not.toHaveBeenCalled();
    });

    it("maps service conflicts to isError results and failed audit entries", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        const conflict = Object.assign(new Error("The file changed on disk since it was opened"), { code: "conflict" });
        runtime.fileService.write = vi.fn(async () => {
            throw conflict;
        }) as unknown as Runtime["fileService"]["write"];

        const result = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: { stack: "demo", path: "compose.yaml", content: "x", expectedMtimeMs: 1 },
            }),
        );
        expect(result.isError).toBe(true);
        expect(parseText(result)).toMatchObject({
            ok: false,
            error: { code: "conflict", message: "The file changed on disk since it was opened" },
        });
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "file_write", requiredScope: "write", ok: false, errorCode: "conflict" }),
        );
    });

    it("never breaks tool responses when audit recording throws", async () => {
        const { runtime } = makeRuntime();
        Object.assign(runtime, {
            mcpAudit: {
                record() {
                    throw new Error("audit database is down");
                },
            },
        });
        runtime.fileService.read = vi.fn(async () => ({ content: "ok", size: 2, mtimeMs: 1 })) as unknown as Runtime["fileService"]["read"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "file_read", arguments: { stack: "demo", path: "a.txt" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toMatchObject({ ok: true, content: "ok" });
    });

    it("enforces scopes defensively even if a tool were somehow callable", async () => {
        const { runtime, mcpAudit } = makeRuntime();
        runtime.stackService.getStack = vi.fn(async () => ({ name: "demo" })) as unknown as Runtime["stackService"]["getStack"];

        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "stack_delete", arguments: { stack: "demo" } }),
        );
        expect(result.isError).toBe(true);
        // The SDK rejects unregistered tools before our wrapper; either way the tool must not run.
        expect(mcpAudit.record).not.toHaveBeenCalled();
        expect(runtime.stackService.getStack).not.toHaveBeenCalled();
    });

    it("runs stack actions through a headless sink and refreshes the stack list", async () => {
        const { runtime, sendStackList, mcpAudit } = makeRuntime();
        const start = vi.fn(async (sink: { onTerminalWrite: (name: string, data: string) => void }) => {
            sink.onTerminalWrite("compose--demo", "started");
            return 0;
        });
        runtime.stackService.getStack = vi.fn(async () => ({ name: "demo", start })) as unknown as Runtime["stackService"]["getStack"];

        const result = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "stack_start", arguments: { stack: "demo" } }),
        );
        expect(result.isError).not.toBe(true);
        expect(parseText(result)).toEqual({ ok: true, output: "started", exitCode: 0, truncated: false });
        expect(start).toHaveBeenCalledTimes(1);
        expect(sendStackList).toHaveBeenCalledTimes(1);
        expect(mcpAudit.record).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "stack_start", requiredScope: "write", ok: true, errorCode: null }),
        );
    });

    it("reports not_found for file tools on a missing stack", async () => {
        const { runtime } = realFileRuntime();
        const result = await withClient(runtime, principal(["read"]), (client) =>
            client.callTool({ name: "files_list", arguments: { stack: "missing" } }),
        );
        expect(result.isError).toBe(true);
        expect(parseText(result)).toMatchObject({ ok: false, error: { code: "not_found" } });
    });
});

describe("stack_save through the real file service", () => {
    it("creates compose and .env, then requires a matching mtime for overwrites", async () => {
        const { dir, runtime, sendStackList } = realFileRuntime();

        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const createdBody = parseText(created);
        expect(createdBody).toMatchObject({ ok: true, stack: "demo", composeFile: "compose.yaml", canonical: true });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("image: nginx");
        expect(fs.readFileSync(path.join(dir, "demo", ".env"), "utf8")).toBe("FOO=bar\n");
        expect(sendStackList).toHaveBeenCalledTimes(1);
        const mtimeMs = fs.statSync(path.join(dir, "demo", "compose.yaml")).mtimeMs;

        const missingMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx:latest\n" },
            }),
        );
        expect(missingMtime.isError).toBe(true);
        expect(parseText(missingMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("nginx\n");

        const staleMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtimeMs - 5000,
                },
            }),
        );
        expect(staleMtime.isError).toBe(true);
        expect(parseText(staleMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtimeMs,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(parseText(saved)).toMatchObject({ ok: true, stack: "demo", canonical: true });
        expect(fs.readFileSync(path.join(dir, "demo", "compose.yaml"), "utf8")).toContain("nginx:latest");
        expect(fs.readFileSync(path.join(dir, "demo", ".env"), "utf8")).toBe("FOO=bar\n");
        expect(sendStackList).toHaveBeenCalledTimes(2);
    });

    it("creates a file with initial content and validates env before saving", async () => {
        const { dir, runtime } = realFileRuntime();
        const invalid = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "broken", compose: "services:\n  web:\n    image: nginx\n", env: "NOT_AN_ASSIGNMENT" },
            }),
        );
        expect(invalid.isError).toBe(true);
        expect(parseText(invalid)).toMatchObject({ ok: false, error: { code: "validation" } });
        expect(fs.existsSync(path.join(dir, "broken", "compose.yaml"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "broken", ".env"))).toBe(false);

        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const file = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({ name: "file_create", arguments: { stack: "demo", path: "notes.txt", content: "hello" } }),
        );
        expect(file.isError).not.toBe(true);
        expect(fs.readFileSync(path.join(dir, "demo", "notes.txt"), "utf8")).toBe("hello");
    });

    it("requires separate mtimes for compose and .env when both already exist", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const envPath = path.join(dir, "demo", ".env");
        const composeMtime = fs.statSync(composePath).mtimeMs;
        const envMtime = fs.statSync(envPath).mtimeMs;

        const missingEnvMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                },
            }),
        );
        expect(missingEnvMtime.isError).toBe(true);
        expect(parseText(missingEnvMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx\n");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const staleEnvMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime - 5000,
                },
            }),
        );
        expect(staleEnvMtime.isError).toBe(true);
        expect(parseText(staleEnvMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx\n");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: "FOO=changed\n",
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx:latest");
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=changed\n");
    });

    it("never leaves a partial stack_save when .env validation or mtime fails", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n", env: "FOO=bar\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const envPath = path.join(dir, "demo", ".env");
        const composeBefore = fs.readFileSync(composePath, "utf8");
        const composeMtime = fs.statSync(composePath).mtimeMs;
        const envMtime = fs.statSync(envPath).mtimeMs;
        const bigEnv = "BIG=" + "x".repeat(800 * 1024) + "\n";

        const tooLarge = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "demo",
                    compose: "services:\n  web:\n    image: nginx:latest\n",
                    env: bigEnv,
                    expectedMtimeMs: composeMtime,
                    envExpectedMtimeMs: envMtime,
                },
            }),
        );
        expect(tooLarge.isError).toBe(true);
        expect(parseText(tooLarge)).toMatchObject({ ok: false, error: { code: "tooLarge" } });
        expect(fs.readFileSync(composePath, "utf8")).toBe(composeBefore);
        expect(fs.readFileSync(envPath, "utf8")).toBe("FOO=bar\n");

        const newTooLarge = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "newbig", compose: "services:\n  web:\n    image: nginx\n", env: bigEnv },
            }),
        );
        expect(newTooLarge.isError).toBe(true);
        expect(parseText(newTooLarge)).toMatchObject({ ok: false, error: { code: "tooLarge" } });
        expect(fs.existsSync(path.join(dir, "newbig"))).toBe(false);

        fs.mkdirSync(path.join(dir, "envonly"));
        fs.writeFileSync(path.join(dir, "envonly", ".env"), "A=1\n");
        const envOnlyMtime = fs.statSync(path.join(dir, "envonly", ".env")).mtimeMs;
        const staleEnvOnly = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: {
                    stack: "envonly",
                    compose: "services:\n  web:\n    image: nginx\n",
                    env: "A=2\n",
                    expectedMtimeMs: envOnlyMtime - 5000,
                },
            }),
        );
        expect(staleEnvOnly.isError).toBe(true);
        expect(parseText(staleEnvOnly)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.existsSync(path.join(dir, "envonly", "compose.yaml"))).toBe(false);
        expect(fs.readFileSync(path.join(dir, "envonly", ".env"), "utf8")).toBe("A=1\n");
    });

    it("requires expectedMtimeMs for file_write overwrites", async () => {
        const { dir, runtime } = realFileRuntime();
        const created = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "stack_save",
                arguments: { stack: "demo", compose: "services:\n  web:\n    image: nginx\n" },
            }),
        );
        expect(created.isError).not.toBe(true);
        const composePath = path.join(dir, "demo", "compose.yaml");
        const mtime = fs.statSync(composePath).mtimeMs;

        const missingMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: { stack: "demo", path: "compose.yaml", content: "services:\n  web:\n    image: nginx:latest\n" },
            }),
        );
        expect(missingMtime.isError).toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("image: nginx\n");

        const staleMtime = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: {
                    stack: "demo",
                    path: "compose.yaml",
                    content: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtime - 5000,
                },
            }),
        );
        expect(staleMtime.isError).toBe(true);
        expect(parseText(staleMtime)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(fs.readFileSync(composePath, "utf8")).toContain("image: nginx\n");

        const saved = await withClient(runtime, principal(["read", "write"]), (client) =>
            client.callTool({
                name: "file_write",
                arguments: {
                    stack: "demo",
                    path: "compose.yaml",
                    content: "services:\n  web:\n    image: nginx:latest\n",
                    expectedMtimeMs: mtime,
                },
            }),
        );
        expect(saved.isError).not.toBe(true);
        expect(fs.readFileSync(composePath, "utf8")).toContain("nginx:latest");
    });
});

describe("MCP scoped access", () => {
    it("intersects token scopes with the user's stack grants", async () => {
        const allowedStack = { name: "allowed", toSimpleJSON: () => ({ name: "allowed", tags: [] }) };
        const deniedStack = { name: "denied", toSimpleJSON: () => ({ name: "denied", tags: [] }) };
        const user = { id: 7, username: "alice", role: "user" };
        const authz = {
            requireUser: vi.fn(() => user),
            requireAdmin: vi.fn(() => {
                throw new Error("Administrator access required");
            }),
            requireStackAccess: vi.fn((_userId: number, _endpoint: string, stack: string) => {
                if (stack === "allowed") {
                    return user;
                }
                throw new Error("You do not have access to this stack.");
            }),
            requireStackCreate: vi.fn(() => {
                throw new Error("Choose at least one tag you are allowed to use.");
            }),
            canViewStack: vi.fn((_user: unknown, _endpoint: string, stack: string) => stack === "allowed"),
            getStackTags: vi.fn(() => ["media"]),
        };
        const { runtime } = makeRuntime({
            authz,
            stackService: {
                getStack: vi.fn(),
                getStackList: vi.fn(
                    async () =>
                        new Map([
                            ["allowed", allowedStack],
                            ["denied", deniedStack],
                        ]),
                ),
                validateCanonicalWrite: vi.fn(() => true),
            },
        });
        const who = { ...principal(["read", "write", "admin"]), role: "user" as const };

        await withClient(runtime, who, async (client) => {
            const list = parseText(await client.callTool({ name: "stacks_list", arguments: {} }));
            expect((list.stacks as Array<{ name: string; tags: string[] }>).map((stack) => stack.name)).toEqual(["allowed"]);
            expect((list.stacks as Array<{ name: string; tags: string[] }>)[0].tags).toEqual(["media"]);

            const denied = await client.callTool({ name: "stack_get", arguments: { stack: "denied" } });
            expect(denied.isError).toBe(true);
            expect(parseText(denied)).toMatchObject({
                ok: false,
                error: { code: "forbidden", message: "You do not have access to this stack." },
            });

            const stats = await client.callTool({ name: "docker_stats", arguments: {} });
            expect(stats.isError).toBe(true);
            expect(parseText(stats)).toMatchObject({ ok: false, error: { code: "forbidden" } });

            const save = await client.callTool({
                name: "stack_save",
                arguments: { stack: "new-stack", compose: "services: {}" },
            });
            expect(save.isError).toBe(true);
            expect(parseText(save)).toMatchObject({ ok: false, error: { code: "forbidden" } });
        });
        expect(authz.requireStackAccess).toHaveBeenCalledTimes(1);
        expect(authz.requireStackAccess).toHaveBeenCalledWith(7, "", "denied", "view");
        expect(authz.requireStackCreate).toHaveBeenCalledWith(7, "", undefined);
    });
});
