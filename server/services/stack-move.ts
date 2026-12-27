import { isCanonicalComposeFile } from "../../common/stack-file-policy";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { hasScope } from "./api-tokens";
import { MAX_IMPORT_BYTES, MAX_IMPORT_FILES, STACK_NAME_RE } from "./files";
import { parseStoredPeerScopes } from "./peers";
import { importAndStartStack } from "./stack-import";
import type { TerminalSink } from "./terminals";

const FILE_CALL_TIMEOUT_MS = 30_000;
const STACK_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_DEPTH = 16;
const activeStackMoves = new Set<string>();

export class StackMoveError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StackMoveError";
    }
}

export interface MoveStackInput {
    stackName: unknown;
    source: unknown;
    target: unknown;
}

interface MoveContext {
    stackName: string;
    source: string;
    target: string;
    userId: number;
}

interface SourceEntry {
    name: string;
    isDirectory: boolean;
    size: number;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function errorText(reply: Record<string, unknown>): string {
    if (typeof reply.msg === "string" && reply.msg.length > 0) {
        return reply.msg;
    }
    if (typeof reply.message === "string" && reply.message.length > 0) {
        return reply.message;
    }
    return "Unexpected node response";
}

function notifyStackList(runtime: Runtime): void {
    try {
        const pending = runtime.sendStackList();
        if (pending && typeof pending.catch === "function") {
            void pending.catch((error) => {
                log.error("stack-move", error);
            });
        }
    } catch (error) {
        log.debug("stack-move", "sendStackList unavailable: " + messageOf(error));
    }
}

function callRemote(
    runtime: Runtime,
    endpoint: string,
    event: string,
    args: unknown[],
    timeoutMs: number,
): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            reject(
                new StackMoveError(
                    "Timed out waiting for the " +
                        event +
                        " response from the " +
                        (event === "listStackDir" ? "source" : "target") +
                        " node",
                ),
            );
        }, timeoutMs);
        timer.unref?.();
        const finish = (value: Record<string, unknown>) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        try {
            runtime.peerManager.call(endpoint, event, args, (replyArgs: unknown[]) => {
                const first = Array.isArray(replyArgs) ? replyArgs[0] : replyArgs;
                if (first && typeof first === "object" && !Array.isArray(first)) {
                    finish(first as Record<string, unknown>);
                } else {
                    finish({ ok: false, msg: "Invalid response from the node" });
                }
            });
        } catch (error) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

function requireRemoteEndpoint(runtime: Runtime, endpoint: string, role: "source" | "target"): void {
    const row = runtime.peers.get(endpoint);
    if (!row || !runtime.peerManager.hasPeer(endpoint)) {
        throw new StackMoveError("Unknown node: " + endpoint);
    }
    if (runtime.peerManager.getStatus(endpoint) !== "online") {
        throw new StackMoveError((role === "source" ? "Source" : "Target") + " node is offline: " + row.name);
    }
    if (!hasScope(parseStoredPeerScopes(row.scopes), "admin")) {
        throw new StackMoveError(
            (role === "source" ? "Source" : "Target") + " node '" + row.name + "' does not grant the admin scope required to move stacks",
        );
    }
}

async function collectSourceFiles(
    list: (subPath: string) => Promise<{ entries: SourceEntry[]; truncated: boolean }>,
    read: (relPath: string) => Promise<string>,
): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    let count = 0;
    let totalBytes = 0;
    async function walk(subPath: string, depth: number): Promise<void> {
        if (depth > MAX_DEPTH) {
            throw new StackMoveError("Stack directory tree is too deep to move");
        }
        let res: { entries: SourceEntry[]; truncated: boolean };
        try {
            res = await list(subPath);
        } catch (error) {
            if (error instanceof StackMoveError) {
                throw error;
            }
            throw new StackMoveError("Failed to list source stack files: " + messageOf(error));
        }
        if (res.truncated) {
            throw new StackMoveError("Stack has too many entries to move");
        }
        for (const entry of res.entries) {
            const rel = subPath ? subPath + "/" + entry.name : entry.name;
            if (entry.isDirectory) {
                await walk(rel, depth + 1);
                continue;
            }
            if (count >= MAX_IMPORT_FILES) {
                throw new StackMoveError("Stack has too many files to move (limit " + MAX_IMPORT_FILES + ")");
            }
            if (entry.size > MAX_IMPORT_BYTES || totalBytes + entry.size > MAX_IMPORT_BYTES) {
                throw new StackMoveError("Stack is too large to move (limit 4 MiB of text files)");
            }
            let content: string;
            try {
                content = await read(rel);
            } catch (error) {
                if (error instanceof StackMoveError) {
                    throw error;
                }
                throw new StackMoveError("Failed to read " + rel + ": " + messageOf(error));
            }
            totalBytes += Buffer.byteLength(content, "utf8");
            if (totalBytes > MAX_IMPORT_BYTES) {
                throw new StackMoveError("Stack is too large to move (limit 4 MiB of text files)");
            }
            files[rel] = content;
            count += 1;
        }
    }
    await walk("", 0);
    if (Object.keys(files).length === 0) {
        throw new StackMoveError("Source stack has no files to move");
    }
    if (!Object.keys(files).some((rel) => isCanonicalComposeFile(rel))) {
        throw new StackMoveError("Source stack has no compose file at its root");
    }
    return files;
}

async function collectFromLocal(runtime: Runtime, stackName: string): Promise<Record<string, string>> {
    return collectSourceFiles(
        async (subPath) => runtime.fileService.listDir(stackName, subPath),
        async (relPath) => (await runtime.fileService.read(stackName, relPath)).content,
    );
}

async function collectFromRemote(runtime: Runtime, endpoint: string, stackName: string): Promise<Record<string, string>> {
    return collectSourceFiles(
        async (subPath) => {
            const res = await callRemote(runtime, endpoint, "listStackDir", [stackName, subPath], FILE_CALL_TIMEOUT_MS);
            if (!res.ok) {
                throw new StackMoveError(errorText(res));
            }
            const entries = Array.isArray(res.entries) ? (res.entries as SourceEntry[]) : [];
            return { entries, truncated: res.truncated === true };
        },
        async (relPath) => {
            const res = await callRemote(runtime, endpoint, "readStackFile", [stackName, relPath], FILE_CALL_TIMEOUT_MS);
            if (!res.ok) {
                throw new StackMoveError(errorText(res));
            }
            if (typeof res.content !== "string") {
                throw new StackMoveError("Source node returned invalid file content");
            }
            return res.content;
        },
    );
}

async function verifySource(ctx: MoveContext, runtime: Runtime): Promise<void> {
    if (!ctx.source) {
        let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
        try {
            stack = await runtime.stackService.getStack(ctx.stackName);
        } catch (error) {
            throw new StackMoveError(messageOf(error) || "Stack not found");
        }
        if (!stack.isManagedByDockge) {
            throw new StackMoveError("Source stack files are not managed in the stacks directory");
        }
        if (stack.getOperation("")) {
            throw new StackMoveError("A stack operation is already running on the source node");
        }
        return;
    }
    const res = await callRemote(runtime, ctx.source, "getStack", [ctx.stackName], FILE_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res) || "Stack not found");
    }
    const stack = res.stack;
    if (!stack || typeof stack !== "object" || Array.isArray(stack)) {
        throw new StackMoveError("Source node returned an invalid stack description");
    }
    const typed = stack as { isManagedByDockge?: unknown; operation?: unknown };
    if (typed.isManagedByDockge === false) {
        throw new StackMoveError("Source stack files are not managed in the stacks directory");
    }
    if (typed.operation) {
        throw new StackMoveError("A stack operation is already running on the source node");
    }
}

async function verifyTargetEmpty(ctx: MoveContext, runtime: Runtime): Promise<void> {
    if (!ctx.target) {
        try {
            await runtime.stackService.getStack(ctx.stackName);
        } catch (error) {
            if (messageOf(error) === "Stack not found") {
                return;
            }
            throw new StackMoveError("Unable to check target stack: " + messageOf(error));
        }
        throw new StackMoveError("Target node already has a stack named " + ctx.stackName);
    }
    const res = await callRemote(runtime, ctx.target, "getStack", [ctx.stackName], FILE_CALL_TIMEOUT_MS);
    if (res.ok) {
        throw new StackMoveError("Target node already has a stack named " + ctx.stackName);
    }
    const error = errorText(res);
    if (error !== "Stack not found") {
        throw new StackMoveError("Unable to check target stack: " + error);
    }
}

async function stopSourceStack(ctx: MoveContext, runtime: Runtime, sink: TerminalSink): Promise<void> {
    if (!ctx.source) {
        let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
        try {
            stack = await runtime.stackService.getStack(ctx.stackName);
        } catch (error) {
            throw new StackMoveError("Source stack not found: " + messageOf(error));
        }
        try {
            await stack.stop(sink);
        } catch (error) {
            throw new StackMoveError("Failed to stop the source stack: " + messageOf(error));
        }
        notifyStackList(runtime);
        return;
    }
    const res = await callRemote(runtime, ctx.source, "stopStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError("Failed to stop the source stack: " + errorText(res));
    }
}

async function startSourceStack(ctx: MoveContext, runtime: Runtime, sink: TerminalSink): Promise<void> {
    if (!ctx.source) {
        const stack = await runtime.stackService.getStack(ctx.stackName);
        await stack.start(sink);
        notifyStackList(runtime);
        return;
    }
    const res = await callRemote(runtime, ctx.source, "startStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

async function startTargetStack(ctx: MoveContext, runtime: Runtime, sink: TerminalSink, files: Record<string, string>): Promise<void> {
    if (!ctx.target) {
        await importAndStartStack(runtime, sink, ctx.stackName, files, { userId: ctx.userId });
        return;
    }
    const res = await callRemote(runtime, ctx.target, "importStack", [ctx.stackName, files], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

async function deleteSourceStack(ctx: MoveContext, runtime: Runtime, sink: TerminalSink): Promise<void> {
    if (!ctx.source) {
        let stack: Awaited<ReturnType<Runtime["stackService"]["getStack"]>>;
        try {
            stack = await runtime.stackService.getStack(ctx.stackName);
        } catch (error) {
            throw new StackMoveError(messageOf(error));
        }
        await stack.delete(sink);
        notifyStackList(runtime);
        return;
    }
    const res = await callRemote(runtime, ctx.source, "deleteStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

export interface MoveStackResult {
    stackName: string;
    source: string;
    target: string;
}

/**
 * Move a compose stack between the local node and paired peers: stop the
 * source, import and start the stack on the target, then remove the source.
 */
export async function moveStack(runtime: Runtime, sink: TerminalSink, userId: number, input: MoveStackInput): Promise<MoveStackResult> {
    const stackName = typeof input.stackName === "string" ? input.stackName.trim() : "";
    const source = typeof input.source === "string" ? input.source : null;
    const target = typeof input.target === "string" ? input.target : null;
    if (!stackName || !STACK_NAME_RE.test(stackName)) {
        throw new StackMoveError("Invalid stack name");
    }
    if (source === null || target === null) {
        throw new StackMoveError("Source and target nodes must be strings");
    }
    if (source === target) {
        throw new StackMoveError("Source and target nodes must be different");
    }
    const ctx: MoveContext = { stackName, source, target, userId };
    if (source) {
        requireRemoteEndpoint(runtime, source, "source");
    }
    if (target) {
        requireRemoteEndpoint(runtime, target, "target");
    }
    if (activeStackMoves.has(stackName)) {
        throw new StackMoveError("Another move is already in progress for stack " + stackName);
    }
    activeStackMoves.add(stackName);
    try {
        runtime.authz.requireStackAccess(userId, source, stackName, "manage");
        const tags = runtime.authz.getStackTags(source, stackName);
        runtime.authz.requireStackCreate(userId, target, tags);

        await verifySource(ctx, runtime);
        await verifyTargetEmpty(ctx, runtime);
        const files = source ? await collectFromRemote(runtime, source, stackName) : await collectFromLocal(runtime, stackName);

        await stopSourceStack(ctx, runtime, sink);

        try {
            await startTargetStack(ctx, runtime, sink, files);
        } catch (error) {
            let rollbackError = "";
            try {
                await startSourceStack(ctx, runtime, sink);
            } catch (rollback) {
                rollbackError = messageOf(rollback);
            }
            const suffix = rollbackError
                ? ". Restarting the source stack also failed: " + rollbackError
                : ". The source stack was restarted.";
            throw new StackMoveError("Failed to start the stack on the target node: " + messageOf(error) + suffix);
        }

        runtime.accessControl.setStackTagsInternal(userId, target, stackName, tags);
        try {
            await deleteSourceStack(ctx, runtime, sink);
        } catch (error) {
            throw new StackMoveError("Stack is running on the target node, but removing the source failed: " + messageOf(error));
        }
        runtime.accessControl.clearStackTags(source, stackName);
        notifyStackList(runtime);
        return { stackName, source, target };
    } finally {
        activeStackMoves.delete(stackName);
    }
}
