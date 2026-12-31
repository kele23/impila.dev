import fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { GATEWAY_MAX_TRUSTED_PROXIES } from "../../common/gateway";
import { MAX_PORT_REMAP_ENTRIES } from "../../common/ports";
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
import { OutputBuffer } from "./output";
import { drainNode } from "../services/drain";
import { deleteStackSnapshot, listStackSnapshots, restoreStackSnapshot } from "../services/snapshots";
import { moveStack } from "../services/stack-move";
import {
    clearStackBackupState,
    deleteSnapshotSchedule,
    getSnapshotSchedule,
    listSnapshotRuns,
    runStackSnapshot,
    upsertSnapshotSchedule,
} from "../services/snapshot-jobs";
import { getOpsConfigPublic, setOpsConfig } from "../services/ops-config";
import { listAlertEvents } from "../services/ops-alerts";
import { listOpsRuns } from "../services/ops-runs";
import { getOpsInventory } from "../services/ops-inventory";
import { getOpsPorts, previewMoveStackPorts } from "../services/port-inventory";
import { runOpsPolicyTick } from "../services/ops-policies";
import { runOpsHygiene } from "../services/ops-hygiene";
import { getOpsLogRotationStatus, runOpsLogRotation } from "../services/ops-log-rotation";
import { executeGatewayPlacement, GatewayPlacementError, previewGatewayPlacement } from "../services/gateway-placement-run";
import { runOpsAutoPlacement } from "../services/ops-auto-placement";
import { applyGeneralSettings, getMcpGeneralSettings } from "../services/general-settings";
import type { McpAuditEntry } from "../services/mcp-audit";

export interface McpToolDefinition {
    name: string;
    scope: ApiScope;
    description: string;
    inputSchema: Record<string, z.ZodType>;
    annotations: ToolAnnotations;
    /** Whether the tool accepts the optional `node` argument and may be relayed to paired peers. */
    nodeAware?: boolean;
    run: (runtime: Runtime, principal: ApiTokenPrincipal, args: any, options?: McpToolRunOptions) => Promise<Record<string, unknown>>;
}

export interface McpToolRunOptions {
    /** True when the tool executes on this node after a paired peer relayed the call. */
    peer?: boolean;
}

export const MCP_PEER_CALL_EVENT = "mcpCall";
export const MCP_REMOTE_TIMEOUT_MS = 150_000;
export const MCP_SNAPSHOT_REMOTE_TIMEOUT_MS = 30 * 60 * 1000;

const NODE_SCHEMA = z
    .string()
    .max(128)
    .optional()
    .describe("Target node id from nodes_list; omit or use this node's id for local operations.");

const SETTINGS_NODE_SCHEMA = z
    .string()
    .max(128)
    .optional()
    .describe("Settings tools run on this node only; omit or pass this node's id. Remote node ids are rejected.");

const PEER_PRINCIPAL: ApiTokenPrincipal = {
    tokenId: 0,
    userId: 0,
    username: "peer",
    role: "admin",
    scopes: ["read", "write", "admin"],
};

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

const portRemapEntrySchema = z
    .object({
        service: z.string().min(1).max(256),
        protocol: z.enum(["tcp", "udp", "sctp"]).optional(),
        hostPort: z.string().min(1).max(32),
        newHostPort: z.string().min(1).max(32),
    })
    .strict();
const portRemapEntriesSchema = z.array(portRemapEntrySchema).max(MAX_PORT_REMAP_ENTRIES);
const portRemapSchema = portRemapEntriesSchema
    .optional()
    .describe(
        "Optional host-side port remap applied to the root compose file and/or the stack .env before start (max 50 entries): array of { service, protocol?, hostPort, newHostPort }. Variable-driven host ports are rewritten in the stack .env using the source environment; the target validates its own process-environment locks before starting.",
    );
const portRemapsSchema = z
    .record(z.string().min(1).max(128), portRemapEntriesSchema)
    .refine((value) => Object.keys(value).length <= 200, { message: "portRemaps accepts at most 200 stacks" })
    .optional()
    .describe(
        "Optional per-stack port remaps keyed by stack name: each value is an array of { service, protocol?, hostPort, newHostPort } (max 50 per stack).",
    );
const snapshotTargetSchema = z.string().max(128).optional().describe('Backup store target: "local" or a paired nodeId (default: local).');
const scheduleFrequencySchema = z.enum(["daily", "weekly"]).describe("Schedule frequency: daily or weekly.");
const scheduleInputSchema = {
    stack: stackSchema,
    target: snapshotTargetSchema,
    frequency: scheduleFrequencySchema,
    atTime: z.string().min(1).max(16).describe('Local time of day in 24-hour "HH:MM" format.'),
    weekday: z
        .number()
        .int()
        .min(0)
        .max(6)
        .nullable()
        .optional()
        .describe("Day of week for weekly schedules (0=Sunday .. 6=Saturday); omit or null for daily."),
    timezone: z.string().min(1).max(128).describe("IANA time zone name, for example Europe/Rome."),
    enabled: z.boolean().optional().describe("Whether the schedule is active (default: true)."),
    keepLast: z.number().int().min(0).max(100).optional().describe("Retention: keep the newest N snapshots (0-100, default 7)."),
    keepDaily: z.number().int().min(0).max(366).optional().describe("Retention: keep one snapshot per day for N days (0-366)."),
    keepWeekly: z.number().int().min(0).max(104).optional().describe("Retention: keep one snapshot per week for N weeks (0-104)."),
    keepMonthly: z.number().int().min(0).max(120).optional().describe("Retention: keep one snapshot per month for N months (0-120)."),
};
const pathSchema = z.string().min(1);
const opsLimitSchema = z.number().int().min(1).max(200).optional().describe("Maximum number of entries to return (default 50, max 200).");
const opsKindSchema = z.string().trim().min(1).max(64).optional().describe("Optional entry kind filter.");
const opsTaskSchema = z
    .enum(["update-check", "prune", "log-rotation", "placement-auto"])
    .describe(
        'Task to run: "update-check" evaluates stack update/heal policies; "prune" runs resource hygiene; "log-rotation" applies container log rotation to managed stacks (recreating only non-compliant running stacks); "placement-auto" runs one automatic gateway placement pass when placement and placement.auto are enabled.',
    );
const selfUpdateActionSchema = z
    .enum(["check", "apply"])
    .describe(
        'Self-update action: "check" pulls the Impila image and compares it with the running one; "apply" recreates the Impila container when an update is available.',
    );

export const MCP_TOOLS: McpToolDefinition[] = [
    {
        name: "nodes_list",
        scope: "read",
        description: "List this instance and the paired peer nodes available to your account.",
        inputSchema: {},
        annotations: READ,
        run: async (runtime, principal) => {
            const user = runtime.authz.requireUser(principal.userId);
            const payload = runtime.peerManager.listPayload();
            const peers = payload.peers
                .filter((peer) => runtime.authz.canAccessInstance(user, peer.nodeId))
                .map((peer) => ({
                    nodeId: peer.nodeId,
                    name: peer.name,
                    url: peer.url,
                    status: peer.status,
                    version: peer.version,
                    isLocal: false,
                }));
            return {
                ok: true,
                nodes: [
                    {
                        nodeId: payload.local.nodeId,
                        name: payload.local.name,
                        url: payload.local.url,
                        status: "online",
                        version: runtime.packageVersion,
                        isLocal: true,
                    },
                    ...peers,
                ],
            };
        },
    },
    {
        name: "stacks_list",
        nodeAware: true,
        scope: "read",
        description: "List Docker Compose stacks and their current status.",
        inputSchema: {},
        annotations: READ,
        run: async (runtime, principal, _args, options) => {
            const stacks = await runtime.stackService.getStackList();
            if (options?.peer) {
                return { ok: true, stacks: Array.from(stacks.values()).map((stack) => stack.toSimpleJSON("")) };
            }
            const user = runtime.authz.requireUser(principal.userId);
            const visible = Array.from(stacks.values())
                .filter((stack) => runtime.authz.canViewStack(user, "", stack.name))
                .map((stack) => ({ ...stack.toSimpleJSON(""), tags: runtime.authz.getStackTags("", stack.name) }));
            return { ok: true, stacks: visible };
        },
    },
    {
        name: "stack_get",
        nodeAware: true,
        scope: "read",
        description: "Get one stack with its Compose YAML, .env content and status.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, _principal, args, options) => {
            const stack = await runtime.stackService.getStack(args.stack);
            await stack.updateStatus();
            const payload = { ...(await stack.toJSON("")) };
            const tags = options?.peer ? [] : runtime.authz.getStackTags("", args.stack);
            return { ok: true, stack: { ...payload, tags } };
        },
    },
    {
        name: "stack_services_status",
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
        scope: "read",
        description: "Get a one-shot Docker stats snapshot per container.",
        inputSchema: {},
        annotations: READ,
        run: async () => ({ ok: true, stats: await getDockerStats() }),
    },
    {
        name: "files_list",
        nodeAware: true,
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
        nodeAware: true,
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
        name: "stack_snapshot_list",
        nodeAware: true,
        scope: "read",
        description: "List snapshots of a stack in a backup store. Snapshots include the stack directory and its named volumes.",
        inputSchema: { stack: stackSchema, target: snapshotTargetSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const snapshots = await listStackSnapshots(runtime, { stackName: args.stack, target: args.target });
            return { ok: true, snapshots };
        },
    },
    {
        name: "stack_snapshot_schedule_get",
        nodeAware: true,
        scope: "read",
        description: "Get the snapshot schedule of a stack, or null when the stack has no schedule.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const schedule = await getSnapshotSchedule(runtime, { stackName: args.stack });
            return { ok: true, schedule };
        },
    },
    {
        name: "stack_snapshot_runs",
        nodeAware: true,
        scope: "read",
        description: "List recent snapshot runs (manual and scheduled) of a stack, newest first, with status and retention outcome.",
        inputSchema: { stack: stackSchema, limit: z.number().int().min(1).max(100).optional() },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const runs = await listSnapshotRuns(runtime, { stackName: args.stack, limit: args.limit });
            return { ok: true, runs };
        },
    },
    {
        name: "gateway_status",
        nodeAware: true,
        scope: "read",
        description:
            "Show the managed Impila gateway status. With a stack argument: gateway stack presence/ports, compose services, publication routes (role local/backend/entry), participants, target addresses and health, and last errors (requires stack view access). Without a stack argument: node-wide overview including settings, all stack and endpoint routes with role and participants, remote route announcements (including role backend/entry), warnings and data plane status (requires admin).",
        inputSchema: {
            stack: stackSchema.optional().describe("Stack name to inspect; omit for the node-wide overview (admin)."),
        },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            if (args.stack) {
                const status = await runtime.gateway.getStatus(args.stack);
                return { ok: true, status };
            }
            const overview = await runtime.gateway.getOverview();
            return { ok: true, overview };
        },
    },
    {
        name: "settings_get",
        scope: "read",
        description:
            "Get this node's general settings with secret-looking fields redacted (read scope). global.env contents are never returned. Settings tools are local to this node and cannot be relayed to paired peers.",
        inputSchema: { node: SETTINGS_NODE_SCHEMA },
        annotations: READ,
        run: async (runtime) => {
            const settings = await getMcpGeneralSettings(runtime);
            return { ok: true, settings };
        },
    },
    {
        name: "stack_save",
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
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
        nodeAware: true,
        scope: "write",
        description: "Create a file inside a stack directory, optionally with initial content.",
        inputSchema: { stack: stackSchema, path: pathSchema, content: z.string().optional() },
        annotations: WRITE,
        run: fileCreate,
    },
    {
        name: "file_rename",
        nodeAware: true,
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
        nodeAware: true,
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
        name: "stack_snapshot_create",
        nodeAware: true,
        scope: "write",
        description:
            "Create a snapshot of a stack (stack directory and named volumes) in a backup store. The stack is stopped during capture.",
        inputSchema: { stack: stackSchema, target: snapshotTargetSchema },
        annotations: WRITE,
        run: async (runtime, principal, args) => {
            await runtime.stackService.getStack(args.stack);
            const sink = new OutputBuffer("mcp-snapshot-" + args.stack + "-" + Date.now());
            const { snapshot } = await runStackSnapshot(
                runtime,
                sink,
                { userId: principal.userId, endpoint: "" },
                { stackName: args.stack, target: args.target, trigger: "manual" },
            );
            return { ok: true, snapshot };
        },
    },
    {
        name: "stack_snapshot_schedule_set",
        nodeAware: true,
        scope: "write",
        description:
            "Create or update the snapshot schedule of a stack: frequency (daily or weekly), local HH:MM time, IANA timezone, backup target and retention counts.",
        inputSchema: scheduleInputSchema,
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const schedule: Record<string, unknown> = {};
            for (const key of [
                "target",
                "frequency",
                "atTime",
                "weekday",
                "timezone",
                "enabled",
                "keepLast",
                "keepDaily",
                "keepWeekly",
                "keepMonthly",
            ]) {
                if (args[key] !== undefined) {
                    schedule[key] = args[key];
                }
            }
            const saved = await upsertSnapshotSchedule(runtime, { stackName: args.stack, schedule });
            return { ok: true, schedule: saved };
        },
    },
    {
        name: "stack_snapshot_schedule_delete",
        nodeAware: true,
        scope: "write",
        description: "Delete the snapshot schedule of a stack. Existing snapshots are kept.",
        inputSchema: { stack: stackSchema },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            await deleteSnapshotSchedule(runtime, { stackName: args.stack });
            return { ok: true };
        },
    },
    {
        name: "gateway_save_route",
        nodeAware: true,
        scope: "write",
        description:
            "Create or update a gateway route/publication. Stack route (stack+service, role local by default): balances a local stack service (targetPort) and exposes it on this gateway. Endpoint route (kind endpoint, or omit stack and pass name+upstreams): proxies to explicit host:port upstreams such as endpoints hosted on another node (admin). All routes support ingress hostnames or a dedicated gateway port, health checks, algorithm (least_conn/round_robin), TLS mode (none/external/acme/static), enabled flag, and healthChecks (disable active/passive checks for apps without an unauthenticated health path). Hostname routes default to acme, port routes to none. Static TLS (hostname routes only) requires staticCertificate {certificatePem, privateKeyPem} on create or when rotating; the certificate must match the private key, cover every route hostname and not be expired. One route per stack+service or endpoint name. For an update pass `id` and only the fields to change (for example {id, enabled}); the server fills the rest. Remote publication: create a role=backend stack route on the node that hosts the service (hostname ingress, no public listener; it is announced to peers), then on the entry gateway node pass joinRouteId with role=entry and the matching stack/service/targetPort; the entry route exposes the service (TLS/hostnames/health mirror the backend route and update automatically) and needs no local stack. To join a shared local hostname route announced by a peer with the same stack, omit role or pass role=local. Entry routes can only toggle enabled after creation. The first route creates the managed impila-gateway stack; ACME requires gateway host ports 80 and 443.",
        inputSchema: {
            stack: stackSchema.optional().describe("Stack name for a stack route; omit or use an empty string for an endpoint route."),
            kind: z.enum(["stack", "endpoint"]).optional().describe("Route kind; inferred from stack/name/upstreams when omitted."),
            role: z
                .enum(["local", "entry", "backend"])
                .optional()
                .describe(
                    "Publication role: local (default) exposes a local stack service; backend keeps a local service internal for paired entry gateways; entry exposes a backend-announced remote service on this gateway (requires joinRouteId).",
                ),
            id: z.string().min(1).max(80).optional().describe("Route id for an update; omit to create a new route."),
            joinRouteId: z
                .string()
                .min(1)
                .max(80)
                .optional()
                .describe(
                    "Announced hostname route id from a peer (see gateway_status overview.remoteRoutes) to join; adopts the id and ingress. Use role=entry to join a role=backend announcement; omit role (or role=local) for a shared local route.",
                ),
            service: z.string().min(1).max(128).optional().describe("Compose service name (required when creating)."),
            name: z.string().min(1).max(128).optional().describe("Endpoint route name (required when creating an endpoint route)."),
            upstreams: z
                .array(z.string().min(1).max(255))
                .max(32)
                .optional()
                .describe('Endpoint upstream dial addresses as host:port (IPv6 as [addr]:port), for example ["192.168.68.121:6324"].'),
            targetPort: z
                .number()
                .int()
                .min(1)
                .max(65535)
                .optional()
                .describe("Container port of the service to balance (required when creating)."),
            ingressMode: z.enum(["hostname", "port"]).optional().describe("Ingress mode: explicit hostnames or a dedicated gateway port."),
            hostnames: z.array(z.string().min(1).max(253)).max(32).optional().describe("Explicit hostnames for hostname ingress."),
            listenPort: z
                .number()
                .int()
                .min(1)
                .max(65535)
                .nullable()
                .optional()
                .describe("Dedicated gateway port for port ingress; omit to allocate from the gateway pool."),
            healthPath: z.string().min(1).max(512).optional().describe("HTTP health check path (default '/')."),
            healthIntervalMs: z
                .number()
                .int()
                .min(1000)
                .max(300000)
                .optional()
                .describe("Active health check interval in milliseconds (default 5000)."),
            healthTimeoutMs: z
                .number()
                .int()
                .min(500)
                .max(60000)
                .optional()
                .describe("Active health check timeout in milliseconds (default 2000)."),
            healthChecks: z
                .boolean()
                .optional()
                .describe("Enable active/passive Caddy health checks (default true; set false for apps without an anonymous health path)."),
            algorithm: z.enum(["least_conn", "round_robin"]).optional().describe("Load balancing algorithm (default least_conn)."),
            tlsMode: z
                .enum(["none", "external", "acme", "static"])
                .optional()
                .describe(
                    "TLS mode; acme requires hostname ingress with gateway ports 80/443, static requires hostname ingress and staticCertificate.",
                ),
            staticCertificate: z
                .object({
                    certificatePem: z.string().min(1).max(131072),
                    privateKeyPem: z.string().min(1).max(131072),
                })
                .optional()
                .describe("BYO PEM certificate and private key for tlsMode static; must cover all route hostnames and not be expired."),
            enabled: z.boolean().optional().describe("Whether the route is active (default true)."),
        },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const route = await runtime.gateway.saveRoute(args);
            notifyStackList(runtime);
            if (route.kind === "endpoint" || route.role === "entry") {
                const overview = await runtime.gateway.getOverview();
                return { ok: true, route, overview };
            }
            const status = await runtime.gateway.getStatus(args.stack ?? route.stack);
            return { ok: true, route, status };
        },
    },
    {
        name: "gateway_delete_route",
        nodeAware: true,
        scope: "write",
        description:
            "Delete a gateway route, releasing its hostnames or dedicated port. With stack: deletes a stack route (requires stack manage access). Without stack: deletes an endpoint route (requires admin).",
        inputSchema: {
            stack: stackSchema.optional().describe("Stack name for a stack route; omit for an endpoint route."),
            id: z.string().min(1).max(80).describe("Route id to delete (from gateway_status)."),
        },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            const route = args.stack
                ? await runtime.gateway.deleteRoute(args.id, args.stack)
                : await runtime.gateway.deleteRoute(args.id, undefined, "endpoint");
            if (route.kind === "endpoint") {
                const overview = await runtime.gateway.getOverview();
                notifyStackList(runtime);
                return { ok: true, route, overview };
            }
            const status = await runtime.gateway.getStatus(args.stack as string);
            return { ok: true, route, status };
        },
    },
    {
        name: "stack_move",
        scope: "admin",
        description:
            "Move a stack between this node and a paired node (admin scope): stop the source, deploy it on the target, and remove the source unless keepSource is set. With a move-v2 target the stack directory and named volumes move as a verified snapshot. Active port conflicts with a running target stack block the move before the source is touched; pass portRemap to rewrite conflicting host ports on the target (literal ports in the compose file, or single-variable host ports by updating the stack .env). If a move-v2 fails after stopping the source and the target definitively did not start, a previously running source is restarted; on an ambiguous restore failure (timeout or cleanup after target start) the source is left stopped and the error says so.",
        inputSchema: {
            stack: stackSchema,
            source: z.string().max(128).optional().describe('Source node id from nodes_list; omit or use "" for this node.'),
            target: z.string().max(128).describe('Target node id from nodes_list, or "" for this node.'),
            keepSource: z
                .boolean()
                .optional()
                .describe("Keep the source stack after a successful move (clone); requires a move-v2 target."),
            copyData: z.boolean().optional().describe("Also copy the stack data directory (legacy move mode)."),
            portRemap: portRemapSchema,
        },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            if (!STACK_NAME_RE.test(args.stack)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const sink = new OutputBuffer("mcp-move-" + args.stack + "-" + Date.now());
            const result = await moveStack(runtime, sink, principal.userId, {
                stackName: args.stack,
                source: args.source ?? "",
                target: args.target,
                keepSource: args.keepSource,
                copyData: args.copyData,
                portRemap: args.portRemap,
            });
            return { ok: true, ...result };
        },
    },
    {
        name: "stack_move_preflight",
        scope: "admin",
        description:
            "Preview host port conflicts for moving a stack between this node and a paired node (read-only): returns supported, conflicts with suggested free ports, non-blocking duplicate ingress host warnings (ingressConflicts, including compose and managed gateway route hostnames), and source/target inventory warnings. Same payload as previewMoveStackPorts.",
        inputSchema: {
            stack: stackSchema,
            source: z.string().max(128).optional().describe('Source node id from nodes_list; omit or use "" for this node.'),
            target: z.string().max(128).describe('Target node id from nodes_list, or "" for this node.'),
        },
        annotations: READ,
        run: async (runtime, principal, args) => {
            if (!STACK_NAME_RE.test(args.stack)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const preview = await previewMoveStackPorts(runtime, principal.userId, {
                stackName: args.stack,
                source: args.source ?? "",
                target: args.target,
            });
            return { ok: true, ...preview };
        },
    },
    {
        name: "stack_down",
        nodeAware: true,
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
        nodeAware: true,
        scope: "admin",
        description: "Run compose down and delete a stack directory. Destructive.",
        inputSchema: { stack: stackSchema },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            const stack = await runtime.stackService.getStack(args.stack);
            const result = await runAndReport(runtime, stack, (sink) => stack.delete(sink));
            try {
                clearStackBackupState(runtime, args.stack);
            } catch (error) {
                log.warn(
                    "mcp",
                    "Failed to clear backup state for deleted stack: " + (error instanceof Error ? error.message : String(error)),
                );
            }
            return { ...result };
        },
    },
    {
        name: "stack_exec",
        nodeAware: true,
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
    {
        name: "node_drain",
        scope: "admin",
        description:
            "Drain this node by moving managed stacks to a target node one at a time, stopping at the first failure. Set dryRun to report the per-stack plan (including port and ingress conflicts from compose labels and managed gateway route hostnames) without moving; keepSource keeps source stacks on move-v2 targets; portRemaps applies optional per-stack host port remaps.",
        inputSchema: {
            target: z.string().min(1).max(128).describe("Target node id from nodes_list."),
            dryRun: z.boolean().optional().describe("Preflight each stack and report the plan without moving anything."),
            keepSource: z.boolean().optional().describe("Keep source stacks on move-v2 targets (clone instead of move)."),
            stacks: z
                .array(stackSchema)
                .max(1000)
                .optional()
                .describe("Optional stack names to drain (default: every local managed stack you can manage)."),
            portRemaps: portRemapsSchema,
        },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            const sink = new OutputBuffer("mcp-drain-" + Date.now());
            const result = await drainNode(runtime, sink, principal.userId, {
                target: args.target,
                dryRun: args.dryRun,
                keepSource: args.keepSource,
                stackNames: args.stacks,
                portRemaps: args.portRemaps,
            });
            return { ok: true, ...result };
        },
    },
    {
        name: "stack_snapshot_restore",
        nodeAware: true,
        scope: "admin",
        description:
            "Restore a snapshot into a NEW stack name without overwriting an existing stack. Snapshots include named volumes; set start to start the restored stack.",
        inputSchema: {
            stack: stackSchema,
            snapshotId: z.string().min(1).max(64),
            targetStack: z.string().min(1).max(64),
            target: snapshotTargetSchema,
            start: z.boolean().optional(),
        },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            const sink = new OutputBuffer("mcp-snapshot-" + args.stack + "-" + Date.now());
            const result = await restoreStackSnapshot(
                runtime,
                sink,
                { userId: principal.userId, endpoint: "" },
                {
                    stackName: args.stack,
                    snapshotId: args.snapshotId,
                    targetStackName: args.targetStack,
                    target: args.target,
                    start: args.start,
                },
            );
            return { ok: true, stackName: result.stackName, restored: true };
        },
    },
    {
        name: "stack_snapshot_delete",
        nodeAware: true,
        scope: "admin",
        description: "Delete a snapshot from a backup store. The source stack is untouched.",
        inputSchema: { stack: stackSchema, snapshotId: z.string().min(1).max(64), target: snapshotTargetSchema },
        annotations: OVERWRITE,
        run: async (runtime, _principal, args) => {
            await deleteStackSnapshot(runtime, {
                stackName: args.stack,
                snapshotId: args.snapshotId,
                target: args.target,
            });
            return { ok: true, deleted: true };
        },
    },
    {
        name: "gateway_save_settings",
        nodeAware: true,
        scope: "admin",
        description:
            "Update node-wide gateway settings (admin): enabled flag, container image, custom ACME directory and trusted root PEM, TLS-ALPN toggle, DNS servers, HSTS toggle and trusted reverse proxies. Omitted fields keep their value; null/empty clears ACME fields. Gateway ports are allocated automatically and are not accepted.",
        inputSchema: {
            enabled: z.boolean().optional().describe("Enable or disable the managed gateway."),
            image: z.string().min(1).max(256).optional().describe("Gateway container image reference."),
            acmeDirectory: z
                .string()
                .max(2048)
                .nullable()
                .optional()
                .describe("Custom ACME directory URL (https), e.g. a step-ca directory; null clears it and uses public ACME."),
            acmeTrustedRootPem: z
                .string()
                .max(65536)
                .nullable()
                .optional()
                .describe("PEM root certificate trusted for the custom ACME directory TLS; null/empty clears it."),
            acmeDisableTlsAlpn: z.boolean().optional().describe("Disable TLS-ALPN-01 challenges for HTTP-01-only CAs."),
            dnsServers: z
                .array(z.string().min(1).max(64))
                .max(8)
                .optional()
                .describe("DNS resolver IP addresses configured for the gateway container."),
            hstsEnabled: z
                .boolean()
                .optional()
                .describe("Emit Strict-Transport-Security (max-age=31536000) on HTTPS hostname routes. Defaults to true."),
            trustedProxies: z
                .array(z.string().min(1).max(64))
                .max(GATEWAY_MAX_TRUSTED_PROXIES)
                .optional()
                .describe(
                    "IP addresses or CIDR ranges of trusted reverse proxies; Caddy trusts forwarded headers only from these ranges. Empty clears the list and trusts no proxy.",
                ),
        },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const settings = await runtime.gateway.saveSettings(args);
            const overview = await runtime.gateway.getOverview();
            notifyStackList(runtime);
            return { ok: true, settings, overview };
        },
    },
    {
        name: "ops_config_get",
        scope: "admin",
        description:
            "Get the ops configuration: alert webhook, Telegram and email/SMTP channel settings (secrets are write-only and reported masked as secretSet/botTokenSet/passwordSet), alert thresholds, per-stack policies, hygiene, container log rotation (disabled by default), update, self-update, gateway placement threshold and automatic placement settings (disabled by default) and auto-sleep settings (disabled by default; per-stack policies opt in with autoSleep).",
        inputSchema: {},
        annotations: READ,
        run: async (runtime) => {
            const config = await getOpsConfigPublic(runtime);
            return { ok: true, config };
        },
    },
    {
        name: "ops_config_set",
        scope: "admin",
        description:
            "Update the ops configuration (strictly validated; omitted sections or fields keep their current value): alerts webhook, Telegram and email/SMTP channels and thresholds, per-stack policies (including the autoSleep opt-in), hygiene, container log rotation (enabled false by default, maxSize 1m..100g, maxFiles 1..50), update, self-update, gateway placement threshold and automatic placement settings (placement.enabled and placement.auto.enabled default to false; auto intervalMinutes 5..1440, cooldownMinutes 5..10080, maxMovesPerRun 1..10) and auto-sleep (autoSleep.enabled false by default, idleMinutes 5..10080). Omit webhook.secret, telegram.botToken or email.password to keep the stored secret, set it to an empty string to clear it; secrets are never returned and are stored encrypted at rest. The read-only webhook.secretSet, telegram.botTokenSet and email.passwordSet flags from ops_config_get are accepted and ignored, so the fetched public config object can be sent back for round-tripping.",
        inputSchema: {
            config: z
                .record(z.string(), z.unknown())
                .describe(
                    "Full ops configuration object; read-only secretSet/botTokenSet/passwordSet values from ops_config_get are accepted and ignored for round-tripping.",
                ),
        },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const config = await setOpsConfig(runtime, args.config);
            return { ok: true, config };
        },
    },
    {
        name: "ops_log_rotation_status",
        scope: "admin",
        description:
            'Report container log rotation compliance for local managed stacks: configured max-size/max-file, each stack\'s status (compliant, pending recreate, unsupported driver or error), skipped services and per-container log driver/options. Read-only; apply with ops_run_task task "log-rotation".',
        inputSchema: {},
        annotations: READ,
        run: async (runtime) => {
            const status = await getOpsLogRotationStatus(runtime);
            return { ok: true, status };
        },
    },
    {
        name: "ops_events_list",
        scope: "admin",
        description: "List recent ops alert events (delivery status, subject, message), newest first, optionally filtered by kind.",
        inputSchema: { limit: opsLimitSchema, kind: opsKindSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const events = listAlertEvents(runtime, { limit: args.limit, kind: args.kind });
            return { ok: true, events };
        },
    },
    {
        name: "ops_runs_list",
        scope: "admin",
        description: "List recent ops activity runs (prune, update, heal), newest first, optionally filtered by kind.",
        inputSchema: { limit: opsLimitSchema, kind: opsKindSchema },
        annotations: READ,
        run: async (runtime, _principal, args) => {
            const runs = listOpsRuns(runtime, { limit: args.limit, kind: args.kind });
            return { ok: true, runs };
        },
    },
    {
        name: "ops_inventory",
        scope: "admin",
        description: "List capacity inventory for this node and its paired peers: status, CPU, memory, uptime, disks and stack counts.",
        inputSchema: {},
        annotations: READ,
        run: async (runtime) => {
            const inventory = await getOpsInventory(runtime);
            return { ok: true, inventory };
        },
    },
    {
        name: "ops_ports",
        scope: "admin",
        description:
            "List the cluster-wide host port inventory: the local node plus every paired peer with node status, published stack port bindings (declared and live-observed, including live-only entries), ingress hostnames from compose labels and managed gateway hostname routes (source gateway with route id/role/kind; backend routes excluded; disabled routes are declared/stopped), and inventory warnings. Single-label wildcard hosts (*.example.com) are reported when they overlap exact subdomains or identical wildcards. An offline or unreachable peer is listed with its persisted last-known snapshot marked stale: true plus capturedAt and ageMs; stale data is read-only and never used for conflict checks. Same data as getOpsPorts.",
        inputSchema: {},
        annotations: READ,
        run: async (runtime) => {
            const ports = await getOpsPorts(runtime);
            return { ok: true, ports };
        },
    },
    {
        name: "ops_run_task",
        scope: "admin",
        description:
            'Run an ops task on this node now: "update-check" evaluates per-stack update/heal policies (returns run: null), "prune" runs resource hygiene, "log-rotation" applies container log rotation (recreating only non-compliant running stacks) and returns the recorded ops run, "placement-auto" runs one automatic gateway placement pass when placement and placement.auto are enabled (returns run: null; each moved/refused/failed stack is recorded as a placement run).',
        inputSchema: { task: opsTaskSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const now = new Date();
            if (args.task === "update-check") {
                await runOpsPolicyTick(runtime, now, { manual: true });
                return { ok: true, task: "update-check", run: null };
            }
            if (args.task === "prune") {
                const run = await runOpsHygiene(runtime, now, { manual: true });
                return { ok: true, task: "prune", run };
            }
            if (args.task === "log-rotation") {
                const run = await runOpsLogRotation(runtime, now, { manual: true });
                return { ok: true, task: "log-rotation", run };
            }
            if (args.task === "placement-auto") {
                await runOpsAutoPlacement(runtime, now);
                return { ok: true, task: "placement-auto", run: null };
            }
            throw new McpToolError("validation", "Task must be update-check, prune, log-rotation or placement-auto");
        },
    },
    {
        name: "ops_self_update_status",
        scope: "admin",
        description:
            "Report whether this Impila container can self-update (own container, image reference and Docker socket mount), the current and latest image IDs/versions, whether an update is available, the result of the last update attempt, and the outcome of the pre-update backup (per-stack snapshot IDs, skipped/failed reason and retention).",
        inputSchema: {},
        annotations: READ,
        run: async (runtime) => {
            const status = await runtime.selfUpdate.getStatus();
            return { ok: true, status };
        },
    },
    {
        name: "ops_self_update_run",
        scope: "admin",
        description:
            'Run a self-update action on this Impila node: "check" pulls the container image and reports whether a newer image is available (alerting per target digest when an alert channel is configured); "apply" checks, snapshots local stacks into the local backup store when pre-update backups are enabled, and then recreates the Impila container with the new image (the update is aborted and alerted if a required snapshot fails; the server restarts; the old container is restored when the new one fails to start).',
        inputSchema: { action: selfUpdateActionSchema },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            let status = await runtime.selfUpdate.check();
            if (args.action === "apply" && status.updateAvailable) {
                status = await runtime.selfUpdate.apply();
            }
            return { ok: true, action: args.action, status };
        },
    },
    {
        name: "gateway_placement_preview",
        scope: "admin",
        description:
            "Dry-run opt-in gateway placement for a marked local stack (read-only, admin): evaluates the movable-marker guard with live gateway health/replica facts, collects Ops capacity inventory from this node and every paired peer, applies the Ops placement thresholds, checks peer scopes/capabilities, target stack and gateway route conflicts, host-port and ingress conflicts, and ranks eligible destination nodes by deterministic weighted pressure. Returns the full plan (candidates with structured exclusion reasons and threshold facts, selected target, route/publication impact, warnings) without changing any state.",
        inputSchema: { stack: stackSchema },
        annotations: READ,
        run: async (runtime, principal, args) => {
            if (!STACK_NAME_RE.test(args.stack)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            try {
                const placement = await previewGatewayPlacement(runtime, principal.userId, { stackName: args.stack });
                return { ok: true, placement };
            } catch (error) {
                if (error instanceof GatewayPlacementError) {
                    throw new McpToolError(error.code, error.message, error.details);
                }
                throw error;
            }
        },
    },
    {
        name: "gateway_placement_execute",
        scope: "admin",
        description:
            "Execute opt-in gateway placement for a marked local stack (admin): recomputes the same plan as gateway_placement_preview and, only when placement is enabled in Ops, the stack passes the movable guard and an eligible destination exists, moves the stack there through the gateway-aware drain/move flow (route retraction, in-flight drain, move-v2, destination health gate, announcements, rollback on failure). Refuses disabled placement, unmarked/ineligible stacks and conflicting or over-threshold nodes. Every outcome is recorded as an Ops placement run.",
        inputSchema: { stack: stackSchema },
        annotations: OVERWRITE,
        run: async (runtime, principal, args) => {
            if (!STACK_NAME_RE.test(args.stack)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const sink = new OutputBuffer("mcp-placement-" + args.stack + "-" + Date.now());
            try {
                const result = await executeGatewayPlacement(runtime, sink, principal.userId, { stackName: args.stack });
                return { ok: true, ...result };
            } catch (error) {
                if (error instanceof GatewayPlacementError) {
                    throw new McpToolError(error.code, error.message, error.details);
                }
                throw error;
            }
        },
    },
    {
        name: "settings_update",
        scope: "admin",
        description:
            "Update allowlisted general settings on this node (admin): checkBeta, checkUpdate, consoleAllow, consoleAudit, primaryHostname and trustProxy. Omitted settings keep their value. Protected settings (disableAuth, global.env, auth/security/secret fields) and unknown keys are rejected. Settings tools are local to this node and cannot be relayed to paired peers.",
        inputSchema: {
            settings: z.record(z.string(), z.unknown()).describe("Object mapping allowlisted setting names to their new values."),
            node: SETTINGS_NODE_SCHEMA,
        },
        annotations: WRITE,
        run: async (runtime, _principal, args) => {
            const { changed } = await applyGeneralSettings(runtime, args.settings, { mcp: true });
            const settings = await getMcpGeneralSettings(runtime);
            return { ok: true, changed, settings };
        },
    },
];

const MCP_STACK_ACCESS: Record<string, "view" | "manage"> = {
    gateway_status: "view",
    gateway_save_route: "manage",
    gateway_delete_route: "manage",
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
    stack_snapshot_list: "view",
    stack_snapshot_create: "manage",
    stack_snapshot_restore: "manage",
    stack_snapshot_delete: "manage",
    stack_snapshot_schedule_get: "view",
    stack_snapshot_schedule_set: "manage",
    stack_snapshot_schedule_delete: "manage",
    stack_snapshot_runs: "view",
};

export const MCP_TOOL_BY_NAME = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

const SNAPSHOT_TOOL_NAMES = new Set([
    "stack_snapshot_list",
    "stack_snapshot_create",
    "stack_snapshot_restore",
    "stack_snapshot_delete",
    "stack_snapshot_schedule_set",
]);

const OPS_TOOL_NAMES = new Set([
    "ops_config_get",
    "ops_config_set",
    "ops_log_rotation_status",
    "ops_events_list",
    "ops_runs_list",
    "ops_inventory",
    "ops_ports",
    "ops_run_task",
    "ops_self_update_status",
    "ops_self_update_run",
    "gateway_placement_preview",
    "gateway_placement_execute",
    // Admin-scoped move preflight is enforced like the other admin ops tools.
    "stack_move_preflight",
]);

const SETTINGS_TOOL_NAMES = new Set(["settings_get", "settings_update"]);

/** Scope a paired peer needs to relay a node-aware MCP tool; undefined when it may not be relayed. */
export function mcpToolScopeForPeer(toolName: string): ApiScope | undefined {
    const tool = MCP_TOOL_BY_NAME.get(toolName);
    return tool && tool.nodeAware ? tool.scope : undefined;
}

function forbidden(error: unknown): McpToolError {
    return new McpToolError("forbidden", error instanceof Error ? error.message : String(error));
}

function requireMcpStack(runtime: Runtime, userId: number, endpoint: string, stack: string, mode: "view" | "manage") {
    try {
        runtime.authz.requireStackAccess(userId, endpoint, stack, mode);
    } catch (error) {
        throw forbidden(error);
    }
}

function requireMcpCreate(runtime: Runtime, userId: number, endpoint: string, tags: unknown) {
    try {
        runtime.authz.requireStackCreate(userId, endpoint, tags);
    } catch (error) {
        throw forbidden(error);
    }
}

function requireMcpInstance(runtime: Runtime, userId: number, endpoint: string) {
    try {
        runtime.authz.requireInstanceAccess(userId, endpoint);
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

function optionalDetails(body: Record<string, unknown>): Record<string, unknown> | undefined {
    const rest: Record<string, unknown> = { ...body };
    delete rest.ok;
    delete rest.error;
    delete rest.msg;
    delete rest.msgi18n;
    return Object.keys(rest).length > 0 ? rest : undefined;
}

function remoteReplyError(body: Record<string, unknown>): McpToolError {
    const error = body.error;
    if (error && typeof error === "object" && !Array.isArray(error)) {
        const typed = error as Record<string, unknown>;
        const code = typeof typed.code === "string" ? typed.code : "internal";
        const message = typeof typed.message === "string" ? typed.message : code;
        return new McpToolError(code, message, optionalDetails(body));
    }
    const message = typeof body.msg === "string" ? body.msg : "Remote node request failed";
    if (/offline|disconnected/i.test(message)) {
        return new McpToolError("unavailable", message);
    }
    if (/scope|not allowed/i.test(message)) {
        return new McpToolError("forbidden", message);
    }
    return new McpToolError("internal", message);
}

function callRemoteTool(
    runtime: Runtime,
    nodeId: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
    timeoutMs: number = MCP_REMOTE_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (next: () => void) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            next();
        };
        timer = setTimeout(() => {
            settle(() => reject(new McpToolError("timeout", "Remote node request timed out after " + timeoutMs + " ms")));
        }, timeoutMs);
        timer.unref?.();
        try {
            runtime.peerManager.call(nodeId, MCP_PEER_CALL_EVENT, [toolName, toolArgs], (replyArgs) => {
                settle(() => {
                    const reply = Array.isArray(replyArgs) ? replyArgs[0] : undefined;
                    if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
                        reject(new McpToolError("internal", "Invalid reply from remote node"));
                        return;
                    }
                    const body = reply as Record<string, unknown>;
                    if (body.ok !== true) {
                        reject(remoteReplyError(body));
                        return;
                    }
                    resolve(body);
                });
            });
        } catch (error) {
            settle(() => reject(error));
        }
    });
}

function resolveTargetNode(runtime: Runtime, principal: ApiTokenPrincipal, rawNode: unknown): string {
    if (rawNode === undefined || rawNode === null || rawNode === "") {
        return "";
    }
    if (typeof rawNode !== "string") {
        throw new McpToolError("validation", "Node must be a string");
    }
    const nodeId = rawNode.trim();
    if (nodeId.length === 0) {
        return "";
    }
    if (runtime.peerManager.localNodeId === nodeId) {
        return "";
    }
    if (!runtime.peers.get(nodeId)) {
        throw new McpToolError("not_found", "Unknown node: " + nodeId);
    }
    try {
        runtime.authz.requireInstanceAccess(principal.userId, nodeId);
    } catch (error) {
        throw forbidden(error);
    }
    return nodeId;
}

function resolveLocalOnlyNode(runtime: Runtime, rawNode: unknown): void {
    if (rawNode === undefined || rawNode === null || rawNode === "") {
        return;
    }
    if (typeof rawNode !== "string") {
        throw new McpToolError("validation", "Node must be a string");
    }
    const nodeId = rawNode.trim();
    if (nodeId.length === 0) {
        return;
    }
    const localNodeId = (runtime as { peerManager?: { localNodeId?: string } }).peerManager?.localNodeId;
    if (localNodeId && nodeId === localNodeId) {
        return;
    }
    throw new McpToolError("forbidden", "Settings tools are local to this node; remote node routing is not supported.");
}

function settingsAuditDetails(
    toolName: string,
    args: Record<string, unknown>,
    payload?: Record<string, unknown>,
): Record<string, unknown> | undefined {
    if (!SETTINGS_TOOL_NAMES.has(toolName)) {
        return undefined;
    }
    if (toolName === "settings_get") {
        const settings = payload?.settings;
        const count =
            settings !== null && typeof settings === "object" && !Array.isArray(settings)
                ? Object.keys(settings as Record<string, unknown>).length
                : undefined;
        return count === undefined ? { node: "local" } : { node: "local", count };
    }
    const raw = args.settings;
    const attempted =
        raw !== null && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw as Record<string, unknown>).slice(0, 50) : [];
    if (!payload) {
        return { node: "local", attempted };
    }
    const changedRaw = payload.changed;
    const changed = Array.isArray(changedRaw)
        ? changedRaw.filter((value): value is string => typeof value === "string").slice(0, 50)
        : attempted;
    return { node: "local", changed, attempted };
}

async function remoteStackExists(runtime: Runtime, nodeId: string, stackName: string): Promise<boolean> {
    const result = await callRemoteTool(runtime, nodeId, "stacks_list", {});
    const stacks = Array.isArray(result.stacks) ? result.stacks : [];
    return stacks.some(
        (stack) => stack !== null && typeof stack === "object" && !Array.isArray(stack) && (stack as { name?: unknown }).name === stackName,
    );
}

function applyRemoteResult(
    runtime: Runtime,
    principal: ApiTokenPrincipal,
    toolName: string,
    nodeId: string,
    args: Record<string, unknown>,
    payload: Record<string, unknown>,
): Record<string, unknown> {
    if (toolName === "stacks_list") {
        const user = runtime.authz.requireUser(principal.userId);
        const stacks = Array.isArray(payload.stacks) ? payload.stacks : [];
        const visible = stacks
            .filter((stack) => {
                const name =
                    stack !== null && typeof stack === "object" && !Array.isArray(stack) ? (stack as { name?: unknown }).name : undefined;
                return typeof name === "string" && runtime.authz.canViewStack(user, nodeId, name);
            })
            .map((stack) => {
                const name = (stack as { name: string }).name;
                return {
                    ...(stack as Record<string, unknown>),
                    endpoint: nodeId,
                    tags: runtime.authz.getStackTags(nodeId, name),
                };
            });
        return { ...payload, stacks: visible };
    }
    if (toolName === "stack_get" && payload.stack && typeof payload.stack === "object" && !Array.isArray(payload.stack)) {
        const stack = payload.stack as Record<string, unknown>;
        const name = typeof stack.name === "string" ? stack.name : String(args.stack);
        return {
            ...payload,
            stack: { ...stack, endpoint: nodeId, tags: runtime.authz.getStackTags(nodeId, name) },
        };
    }
    return payload;
}

/** Execute a node-aware MCP tool on this node for an authenticated paired peer. */
export async function executeMcpToolForPeer(runtime: Runtime, toolName: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    try {
        const tool = MCP_TOOL_BY_NAME.get(toolName);
        if (!tool || !tool.nodeAware) {
            return { ok: false, error: { code: "forbidden", message: "Tool not allowed over peer tunnel: " + toolName } };
        }
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
            return { ok: false, error: { code: "validation", message: "Tool arguments must be an object" } };
        }
        const parsed = z.object(tool.inputSchema).safeParse(rawArgs ?? {});
        if (!parsed.success) {
            const message = parsed.error.issues
                .map((issue) => (issue.path.length > 0 ? issue.path.join(".") + ": " : "") + issue.message)
                .join("; ");
            return { ok: false, error: { code: "validation", message: message || "Invalid tool arguments" } };
        }
        return await tool.run(runtime, PEER_PRINCIPAL, parsed.data, { peer: true });
    } catch (error) {
        const toolError = toToolError(error);
        return { ok: false, error: { code: toolError.code, message: toolError.message }, ...toolError.details };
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
    let auditDetails: Record<string, unknown> | undefined;
    try {
        if (!hasScope(principal.scopes, tool.scope)) {
            throw new McpToolError("forbidden", "Token lacks required scope: " + tool.scope);
        }
        const { node: rawNode, ...toolArgs } = args;
        if (SETTINGS_TOOL_NAMES.has(tool.name)) {
            resolveLocalOnlyNode(runtime, rawNode);
        }
        const endpoint = tool.nodeAware ? resolveTargetNode(runtime, principal, rawNode) : "";
        if (SNAPSHOT_TOOL_NAMES.has(tool.name)) {
            const rawTarget = toolArgs.target;
            if (rawTarget !== undefined && rawTarget !== null) {
                if (typeof rawTarget !== "string") {
                    throw new McpToolError("validation", "Target store must be a string");
                }
                const targetStore = rawTarget.trim();
                if (targetStore.length > 0 && targetStore !== "local") {
                    requireMcpInstance(runtime, principal.userId, targetStore);
                }
            }
        }
        let createdStack: string | null = null;
        let createdTags: unknown;
        if (tool.name === "stack_save") {
            const stackName = typeof toolArgs.stack === "string" ? toolArgs.stack : "";
            if (!STACK_NAME_RE.test(stackName)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const exists = endpoint
                ? await remoteStackExists(runtime, endpoint, stackName)
                : typeof runtime.stacksDir === "string" && fs.existsSync(path.join(runtime.stacksDir, stackName));
            if (exists) {
                requireMcpStack(runtime, principal.userId, endpoint, stackName, "manage");
            } else {
                requireMcpCreate(runtime, principal.userId, endpoint, toolArgs.tags);
                createdStack = stackName;
                createdTags = toolArgs.tags;
            }
        } else if (tool.name === "docker_stats" || tool.name === "gateway_save_settings" || tool.name === "settings_update") {
            requireMcpAdmin(runtime, principal.userId);
        } else if (OPS_TOOL_NAMES.has(tool.name)) {
            requireMcpAdmin(runtime, principal.userId);
        } else if (tool.name === "stack_snapshot_restore") {
            const stackName = typeof toolArgs.stack === "string" ? toolArgs.stack : "";
            if (!STACK_NAME_RE.test(stackName)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            const targetStack = toolArgs.targetStack;
            if (typeof targetStack !== "string" || targetStack.length === 0) {
                throw new McpToolError("validation", "Invalid target stack name");
            }
            requireMcpStack(runtime, principal.userId, endpoint, stackName, "manage");
            requireMcpCreate(runtime, principal.userId, endpoint, runtime.authz.getStackTags(endpoint, stackName));
        } else if (tool.name === "gateway_status" || tool.name === "gateway_save_route" || tool.name === "gateway_delete_route") {
            const stackName = typeof toolArgs.stack === "string" ? toolArgs.stack : "";
            if (stackName.length > 0) {
                if (!STACK_NAME_RE.test(stackName)) {
                    throw new McpToolError("validation", "Invalid stack name");
                }
                requireMcpStack(runtime, principal.userId, endpoint, stackName, MCP_STACK_ACCESS[tool.name]);
            } else {
                requireMcpAdmin(runtime, principal.userId);
            }
        } else if (tool.name in MCP_STACK_ACCESS) {
            const stackName = typeof toolArgs.stack === "string" ? toolArgs.stack : "";
            if (!STACK_NAME_RE.test(stackName)) {
                throw new McpToolError("validation", "Invalid stack name");
            }
            requireMcpStack(runtime, principal.userId, endpoint, stackName, MCP_STACK_ACCESS[tool.name]);
        }
        let payload: Record<string, unknown>;
        if (endpoint) {
            const forwardArgs = { ...toolArgs };
            // Tags live in the primary database on this node; the remote node
            // does not know them, so keep them out of the relayed save.
            if (tool.name === "stack_save") {
                delete forwardArgs.tags;
            }
            payload = applyRemoteResult(
                runtime,
                principal,
                tool.name,
                endpoint,
                toolArgs,
                await callRemoteTool(
                    runtime,
                    endpoint,
                    tool.name,
                    forwardArgs,
                    tool.name === "stack_snapshot_create" || tool.name === "stack_snapshot_restore"
                        ? MCP_SNAPSHOT_REMOTE_TIMEOUT_MS
                        : MCP_REMOTE_TIMEOUT_MS,
                ),
            );
        } else {
            payload = await tool.run(runtime, principal, toolArgs);
        }
        if (createdStack && createdTags !== undefined) {
            runtime.accessControl.setStackTagsInternal(principal.userId, endpoint, createdStack, createdTags);
        }
        if (tool.name === "stack_delete" && typeof toolArgs.stack === "string") {
            runtime.accessControl.clearStackTags(endpoint, toolArgs.stack);
        }
        if (tool.name === "stack_snapshot_restore" && endpoint && typeof toolArgs.targetStack === "string") {
            const sourceStack = typeof toolArgs.stack === "string" ? toolArgs.stack : "";
            runtime.accessControl.setStackTagsInternal(
                principal.userId,
                endpoint,
                toolArgs.targetStack,
                runtime.authz.getStackTags(endpoint, sourceStack),
            );
        }
        auditDetails = settingsAuditDetails(tool.name, args, payload);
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
            const entry: McpAuditEntry = {
                tokenId: principal.tokenId,
                userId: principal.userId,
                tool: tool.name,
                requiredScope: tool.scope,
                ok,
                errorCode,
                durationMs: Date.now() - startedAt,
            };
            const details = auditDetails ?? settingsAuditDetails(tool.name, args);
            if (details) {
                entry.details = details;
            }
            runtime.mcpAudit?.record(entry);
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
        const description = tool.nodeAware
            ? tool.description + " Optional `node` targets a paired peer by nodeId from nodes_list (default: this node)."
            : tool.description;
        const inputSchema = tool.nodeAware ? { ...tool.inputSchema, node: NODE_SCHEMA } : tool.inputSchema;
        server.registerTool(
            tool.name,
            {
                description,
                inputSchema,
                annotations: tool.annotations,
            },
            async (args) => executeTool(tool, runtime, principal, args as Record<string, unknown>),
        );
    }
    return server;
}
