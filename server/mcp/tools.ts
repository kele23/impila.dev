import fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { acceptedComposeFileNames } from "../../common/util-common";
import { isCanonicalRootFile } from "../../common/stack-file-policy";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { getDockerStats } from "../services/docker";
import { MAX_WRITE_BYTES, STACK_NAME_RE } from "../services/files";
import type { ApiScope, ApiTokenPrincipal } from "../services/api-tokens";
import { hasScope } from "../services/api-tokens";
import { McpToolError, toToolError } from "./errors";
import { runStackExec, runStackLogs, runStackOperation, type OperationResult } from "./operations";

export interface McpToolDefinition {
    name: string;
    scope: ApiScope;
    description: string;
    inputSchema: Record<string, z.ZodType>;
    annotations: ToolAnnotations;
    run: (runtime: Runtime, principal: ApiTokenPrincipal, args: any) => Promise<Record<string, unknown>>;
}

const READ: ToolAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};
const WRITE: ToolAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
};
const OVERWRITE: ToolAnnotations = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
};

function notifyStackList(runtime: Runtime) {
    try {
        const pending = runtime.sendStackList();
        if (pending && typeof pending.catch === "function") {
            void pending.catch((error) => {
                log.error("mcp", error);
            });
        }
    } catch (error) {
        log.debug("mcp", "sendStackList unavailable: " + (error instanceof Error ? error.message : String(error)));
    }
}

/** FileService needs an existing stack directory; report it clearly instead of a traversal error. */
function assertExistingStack(runtime: Runtime, stack: string) {
    if (!STACK_NAME_RE.test(stack)) {
        throw new McpToolError("validation", "Invalid stack name");
    }
    if (typeof runtime.stacksDir !== "string") {
        return;
    }
    const dir = path.join(runtime.stacksDir, stack);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new McpToolError("not_found", "Stack not found");
    }
}

async function runAndReport(
    runtime: Runtime,
    stack: Parameters<typeof runStackOperation>[1],
    action: Parameters<typeof runStackOperation>[2],
): Promise<OperationResult> {
    try {
        return await runStackOperation(runtime, stack, action);
    } finally {
        notifyStackList(runtime);
    }
}

async function stackSave(runtime: Runtime, principal: ApiTokenPrincipal, args: any): Promise<Record<string, unknown>> {
    const stackName = String(args.stack);
    if (!STACK_NAME_RE.test(stackName)) {
        throw new McpToolError("validation", "Invalid stack name");
    }
    const dir = path.join(runtime.stacksDir, stackName);
    const existingComposeName = acceptedComposeFileNames.find((name) => fs.existsSync(path.join(dir, name)));
    const composeFile = existingComposeName ?? "compose.yaml";
    const composePath = path.join(dir, composeFile);
    const envPath = path.join(dir, ".env");
    const composeExists = existingComposeName !== undefined;
    const envExists = fs.existsSync(envPath);
    const dirExisted = fs.existsSync(dir);
    const expectedMtimeMs = args.expectedMtimeMs as number | undefined;
    const envExpectedMtimeMs = args.envExpectedMtimeMs as number | undefined;
    if (composeExists && typeof expectedMtimeMs !== "number") {
        throw new McpToolError("conflict", "expectedMtimeMs is required when overwriting an existing compose file");
    }
    let envMtimeCheck: number | undefined;
    if (args.env !== undefined && envExists) {
        if (composeExists) {
            if (typeof envExpectedMtimeMs !== "number") {
                throw new McpToolError("conflict", "envExpectedMtimeMs is required when overwriting an existing .env");
            }
            envMtimeCheck = envExpectedMtimeMs;
        } else {
            if (typeof expectedMtimeMs !== "number") {
                throw new McpToolError("conflict", "expectedMtimeMs is required when overwriting an existing .env");
            }
            envMtimeCheck = expectedMtimeMs;
        }
    }

    // Pre-validate content and mtimes before touching the stack directory so a bad
    // compose/.env or a stale mtime can never leave a partial save behind.
    const tooLargeMessage = "Content exceeds the " + Math.floor(MAX_WRITE_BYTES / 1024) + " KiB editor limit";
    if (Buffer.byteLength(args.compose, "utf8") > MAX_WRITE_BYTES) {
        throw new McpToolError("tooLarge", tooLargeMessage);
    }
    runtime.stackService.validateCanonicalWrite(stackName, composeFile, args.compose);
    if (args.env !== undefined) {
        if (Buffer.byteLength(args.env, "utf8") > MAX_WRITE_BYTES) {
            throw new McpToolError("tooLarge", tooLargeMessage);
        }
        runtime.stackService.validateCanonicalWrite(stackName, ".env", args.env);
    }
    const composeStat = composeExists ? fs.statSync(composePath) : null;
    if (composeStat && Math.abs(composeStat.mtimeMs - (expectedMtimeMs as number)) > 1) {
        throw new McpToolError("conflict", "The file changed on disk since it was opened");
    }
    const envStat = args.env !== undefined && envExists ? fs.statSync(envPath) : null;
    if (envStat && envMtimeCheck !== undefined && Math.abs(envStat.mtimeMs - envMtimeCheck) > 1) {
        throw new McpToolError("conflict", "The file changed on disk since it was opened");
    }

    const actor = { userId: principal.userId };
    if (!dirExisted) {
        // FileService.resolveSafe requires the stack root to exist before writing.
        fs.mkdirSync(dir, { recursive: true });
    }
    const composeBackup = composeExists ? fs.readFileSync(composePath) : null;
    let composeResult: { mtimeMs: number; size: number; canonical: boolean } | undefined;
    let envResult: { mtimeMs: number; size: number; canonical: boolean } | undefined;
    try {
        composeResult = await runtime.fileService.write(
            stackName,
            composeFile,
            args.compose,
            composeExists ? expectedMtimeMs : undefined,
            actor,
        );
        if (args.env !== undefined) {
            envResult = await runtime.fileService.write(stackName, ".env", args.env, envMtimeCheck, actor);
        }
    } catch (error) {
        // A .env failure after a successful compose write must not leave a half save.
        if (composeResult) {
            if (composeBackup !== null && composeStat) {
                const tmp = composePath + ".mcp-rollback-" + Date.now();
                fs.writeFileSync(tmp, composeBackup);
                fs.renameSync(tmp, composePath);
                fs.utimesSync(composePath, composeStat.atime, composeStat.mtime);
            } else {
                fs.rmSync(composePath, { force: true });
            }
        }
        if (!dirExisted) {
            try {
                fs.rmdirSync(dir);
            } catch {
                // Keep a non-empty directory: a file was already written.
            }
        }
        throw error;
    }
    if (!composeResult) {
        throw new McpToolError("internal", "Compose file was not saved");
    }
    const canonical = Boolean(composeResult.canonical || envResult?.canonical);
    if (canonical) {
        notifyStackList(runtime);
    }
    return {
        ok: true,
        stack: stackName,
        composeFile,
        composeMtimeMs: composeResult.mtimeMs,
        composeSize: composeResult.size,
        envMtimeMs: envResult?.mtimeMs ?? null,
        envSize: envResult?.size ?? null,
        canonical,
    };
}

async function fileCreate(runtime: Runtime, principal: ApiTokenPrincipal, args: any): Promise<Record<string, unknown>> {
    assertExistingStack(runtime, args.stack);
    const actor = { userId: principal.userId };
    await runtime.fileService.create(args.stack, args.path, actor);
    if (args.content !== undefined) {
        try {
            const result = await runtime.fileService.write(args.stack, args.path, args.content, undefined, actor);
            if (result.canonical) {
                notifyStackList(runtime);
            }
            return { ok: true, canonical: result.canonical, mtimeMs: result.mtimeMs, size: result.size };
        } catch (error) {
            try {
                await runtime.fileService.delete(args.stack, args.path, actor);
            } catch {
                // Best-effort rollback of the empty file.
            }
            throw error;
        }
    }
    const canonical = isCanonicalRootFile(args.path);
    if (canonical) {
        notifyStackList(runtime);
    }
    return { ok: true, canonical };
}

const stackSchema = z.string().min(1).max(128);
const pathSchema = z.string().min(1);

export const MCP_TOOLS: McpToolDefinition[] = [
    {
        name: "stacks_list",
        scope: "read",
        description: "List Docker Compose stacks and their current status.",
        inputSchema: {},
        annotations: READ,
        run: async (runtime, principal) => {
            const stacks = await runtime.stackService.getStackList();
            const user = runtime.authz.requireUser(principal.userId);
            const visible = Array.from(stacks.values())
                .filter((stack) => runtime.authz.canViewStack(user, "", stack.name))
                .map((stack) => ({ ...stack.toSimpleJSON(""), tags: runtime.authz.getStackTags("", stack.name) }));
            return { ok: true, stacks: visible };
        },
    },
    {
        name: "stack_get",
        scope: "read",
        description: "Get one stack with its Compose YAML, .env content and status.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            await stack.updateStatus();
            const payload = { ...(await stack.toJSON("")) };
            return { ok: true, stack: { ...payload, tags: runtime.authz.getStackTags("", args.stack) } };
        },
    },
    {
        name: "stack_services_status",
        scope: "read",
        description: "Get the container status of each service in a stack.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack, true);
            const status = await stack.getServiceStatusList();
            return { ok: true, services: Object.fromEntries(status) };
        },
    },
    {
        name: "stack_logs",
        scope: "read",
        description: "Read recent log lines from a stack (optionally one service).",
        inputSchema: {
            stack: stackSchema,
            tail: z.number().int().min(1).max(1000).optional(),
            service: z.string().min(1).optional(),
        },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            const result = await runStackLogs(stack, { tail: args.tail ?? 100, service: args.service });
            return { ...result };
        },
    },
    {
        name: "stack_operation_status",
        scope: "read",
        description: "Report whether a Compose operation is currently running on a stack.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack, true);
            return { ok: true, operation: stack.getOperation("") ?? null };
        },
    },
    {
        name: "docker_stats",
        scope: "read",
        description: "Get a one-shot Docker stats snapshot per container.",
        inputSchema: {},
        annotations: READ,
        run: async () => ({ ok: true, stats: await getDockerStats() }),
    },
    {
        name: "files_list",
        scope: "read",
        description: "List files and folders inside a stack directory.",
        inputSchema: { stack: stackSchema, path: z.string().optional() },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            assertExistingStack(runtime, args.stack);
            const result = await runtime.fileService.listDir(args.stack, args.path);
            return { ok: true, entries: result.entries, truncated: result.truncated };
        },
    },
    {
        name: "file_read",
        scope: "read",
        description: "Read a text file inside a stack directory with its mtime.",
        inputSchema: { stack: stackSchema, path: pathSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            assertExistingStack(runtime, args.stack);
            const result = await runtime.fileService.read(args.stack, args.path);
            return { ok: true, content: result.content, size: result.size, mtimeMs: result.mtimeMs };
        },
    },
    {
        name: "stack_save",
        scope: "write",
        description:
            "Create or overwrite a stack's compose file and optional .env. Existing files require expectedMtimeMs (compose) and envExpectedMtimeMs (.env when compose also exists); env-only overwrites use expectedMtimeMs.",
        inputSchema: {
            stack: stackSchema,
            compose: z.string(),
            env: z.string().optional(),
            expectedMtimeMs: z.number().optional(),
            envExpectedMtimeMs: z.number().optional(),
            tags: z.array(z.string()).optional(),
        },
        annotations: OVERWRITE,
        run: stackSave,
    },
    {
        name: "stack_deploy",
        scope: "write",
        description: "Deploy a stack with docker compose up -d.",
        inputSchema: { stack: stackSchema, build: z.boolean().optional() },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.deploy(sink, Boolean(args.build)))) };
        },
    },
    {
        name: "stack_start",
        scope: "write",
        description: "Start a stack with docker compose up -d.",
        inputSchema: { stack: stackSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.start(sink))) };
        },
    },
    {
        name: "stack_stop",
        scope: "write",
        description: "Stop the services of a stack.",
        inputSchema: { stack: stackSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.stop(sink))) };
        },
    },
    {
        name: "stack_restart",
        scope: "write",
        description: "Restart the services of a stack.",
        inputSchema: { stack: stackSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.restart(sink))) };
        },
    },
    {
        name: "stack_update",
        scope: "write",
        description: "Pull updated images for a stack and restart it when running.",
        inputSchema: { stack: stackSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.update(sink))) };
        },
    },
    {
        name: "stack_operation_stop",
        scope: "write",
        description: "Stop the Compose operation currently running on a stack.",
        inputSchema: { stack: stackSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack, true);
            if (!stack.interruptOperation("")) {
                throw new McpToolError("not_running", "No operation is running on this stack.");
            }
            notifyStackList(runtime);
            return { ok: true, stopped: true };
        },
    },
    {
        name: "service_start",
        scope: "write",
        description: "Start a single service in a stack.",
        inputSchema: { stack: stackSchema, service: z.string().min(1) },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.startService(sink, args.service))) };
        },
    },
    {
        name: "service_stop",
        scope: "write",
        description: "Stop a single service in a stack.",
        inputSchema: { stack: stackSchema, service: z.string().min(1) },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.stopService(sink, args.service))) };
        },
    },
    {
        name: "service_restart",
        scope: "write",
        description: "Restart a single service in a stack.",
        inputSchema: { stack: stackSchema, service: z.string().min(1) },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.restartService(sink, args.service))) };
        },
    },
    {
        name: "file_write",
        scope: "write",
        description:
            "Overwrite an existing text file inside a stack directory; expectedMtimeMs is the mtime from file_read. Use file_create for new files.",
        inputSchema: {
            stack: stackSchema,
            path: pathSchema,
            content: z.string(),
            expectedMtimeMs: z.number(),
        },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            assertExistingStack(runtime, args.stack);
            const result = await runtime.fileService.write(args.stack, args.path, args.content, args.expectedMtimeMs, {
                userId: principal.userId,
            });
            if (result.canonical) {
                notifyStackList(runtime);
            }
            return { ok: true, mtimeMs: result.mtimeMs, size: result.size, canonical: result.canonical };
        },
    },
    {
        name: "file_create",
        scope: "write",
        description: "Create a file inside a stack directory, optionally with initial content.",
        inputSchema: { stack: stackSchema, path: pathSchema, content: z.string().optional() },
        annotations: WRITE,
        run: fileCreate,
    },
    {
        name: "file_rename",
        scope: "write",
        description: "Rename or move a file or folder inside a stack directory.",
        inputSchema: { stack: stackSchema, from: pathSchema, to: pathSchema },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            assertExistingStack(runtime, args.stack);
            await runtime.fileService.rename(args.stack, args.from, args.to, { userId: principal.userId });
            if (isCanonicalRootFile(args.from) || isCanonicalRootFile(args.to)) {
                notifyStackList(runtime);
            }
            return { ok: true };
        },
    },
    {
        name: "file_delete",
        scope: "write",
        description: "Delete a file or empty folder inside a stack directory.",
        inputSchema: { stack: stackSchema, path: pathSchema },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            assertExistingStack(runtime, args.stack);
            await runtime.fileService.delete(args.stack, args.path, { userId: principal.userId });
            if (isCanonicalRootFile(args.path)) {
                notifyStackList(runtime);
            }
            return { ok: true };
        },
    },
    {
        name: "stack_down",
        scope: "admin",
        description: "Stop and remove the containers and networks of a stack (docker compose down).",
        inputSchema: { stack: stackSchema },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.down(sink))) };
        },
    },
    {
        name: "stack_delete",
        scope: "admin",
        description: "Run compose down and delete a stack directory. Destructive.",
        inputSchema: { stack: stackSchema },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            return { ...(await runAndReport(runtime, stack, (sink) => stack.delete(sink))) };
        },
    },
    {
        name: "stack_exec",
        scope: "admin",
        description: "Run a non-interactive shell command in a service container (docker compose exec -T, bounded timeout/output).",
        inputSchema: {
            stack: stackSchema,
            service: z.string().min(1),
            command: z.string().min(1),
            timeoutMs: z.number().int().min(1).max(60000).optional(),
        },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            const result = await runStackExec(stack, {
                service: args.service,
                command: args.command,
                timeoutMs: args.timeoutMs,
            });
            return { ...result };
        },
    },
];

const MCP_STACK_ACCESS: Record<string, "view" | "manage"> = {
    stack_get: "view",
    stack_services_status: "view",
    stack_logs: "view",
    stack_operation_status: "view",
    files_list: "view",
    file_read: "view",
    stack_deploy: "manage",
    stack_start: "manage",
    stack_stop: "manage",
    stack_restart: "manage",
    stack_update: "manage",
    stack_operation_stop: "manage",
    service_start: "manage",
    service_stop: "manage",
    service_restart: "manage",
    file_write: "manage",
    file_create: "manage",
    file_rename: "manage",
    file_delete: "manage",
    stack_down: "manage",
    stack_delete: "manage",
    stack_exec: "manage",
};

function forbidden(error: unknown): McpToolError {
    return new McpToolError("forbidden", error instanceof Error ? error.message : String(error));
}

function requireMcpStack(runtime: Runtime, userId: number, stack: string, mode: "view" | "manage") {
    try {
        runtime.authz.requireStackAccess(userId, "", stack, mode);
    } catch (error) {
        throw forbidden(error);
    }
}

function requireMcpCreate(runtime: Runtime, userId: number, tags: unknown) {
    try {
        runtime.authz.requireStackCreate(userId, "", tags);
    } catch (error) {
        throw forbidden(error);
    }
}

function requireMcpAdmin(runtime: Runtime, userId: number) {
    try {
        runtime.authz.requireAdmin(userId);
    } catch (error) {
        throw forbidden(error);
    }
}

async function executeTool(
    tool: McpToolDefinition,
    runtime: Runtime,
    principal: ApiTokenPrincipal,
    args: Record<string, unknown>,
): Promise<CallToolResult> {
    const startedAt = Date.now();
    let ok = true;
    let errorCode: string | null = null;
    try {
        if (!hasScope(principal.scopes, tool.scope)) {
            throw new McpToolError("forbidden", "Token lacks required scope: " + tool.scope);
        }
        let createdStack: string | null = null;
        let createdTags: unknown;
        if (tool.name === "stack_save") {
            const stackName = typeof args.stack === "string" ? args.stack : "";
            if (!STACK_NAME_RE.test(stackName)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const exists = typeof runtime.stacksDir === "string" && fs.existsSync(path.join(runtime.stacksDir, stackName));
            if (exists) {
                requireMcpStack(runtime, principal.userId, stackName, "manage");
            } else {
                requireMcpCreate(runtime, principal.userId, args.tags);
                createdStack = stackName;
                createdTags = args.tags;
            }
        } else if (tool.name === "docker_stats") {
            requireMcpAdmin(runtime, principal.userId);
        } else if (tool.name in MCP_STACK_ACCESS) {
            const stackName = typeof args.stack === "string" ? args.stack : "";
            if (!STACK_NAME_RE.test(stackName)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            requireMcpStack(runtime, principal.userId, stackName, MCP_STACK_ACCESS[tool.name]);
        }
        const payload = await tool.run(runtime, principal, args);
        if (createdStack && createdTags !== undefined) {
            runtime.accessControl.setStackTagsInternal(principal.userId, "", createdStack, createdTags);
        }
        if (tool.name === "stack_delete" && typeof args.stack === "string") {
            runtime.accessControl.clearStackTags("", args.stack);
        }
        return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    } catch (error) {
        const toolError = toToolError(error);
        ok = false;
        errorCode = toolError.code;
        const body: Record<string, unknown> = {
            ok: false,
            error: { code: toolError.code, message: toolError.message },
            ...toolError.details,
        };
        return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
    } finally {
        try {
            runtime.mcpAudit?.record({
                tokenId: principal.tokenId,
                userId: principal.userId,
                tool: tool.name,
                requiredScope: tool.scope,
                ok,
                errorCode,
                durationMs: Date.now() - startedAt,
            });
        } catch {
            // Auditing must never break a tool response.
        }
    }
}

export function buildMcpServer(runtime: Runtime, principal: ApiTokenPrincipal): McpServer {
    const server = new McpServer({ name: "impila", version: runtime.packageVersion || "0.0.0" });
    for (const tool of MCP_TOOLS) {
        if (!hasScope(principal.scopes, tool.scope)) {
            continue;
        }
        server.registerTool(
            tool.name,
            {
                description: tool.description,
                inputSchema: tool.inputSchema,
                annotations: tool.annotations,
            },
            async (args) => executeTool(tool, runtime, principal, args as Record<string, unknown>),
        );
    }
    return server;
}
