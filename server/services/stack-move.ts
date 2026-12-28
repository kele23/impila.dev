import { hasActiveConflict, type PortBinding, type PortInventoryEntry, type PortRemapEntry } from "../../common/ports";
import { isCanonicalComposeFile, isCanonicalRootFile } from "../../common/stack-file-policy";
import { acceptedComposeFileNames } from "../../common/util-common";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { hasScope } from "./api-tokens";
import { MAX_DATA_CHUNK_BYTES, MAX_IMPORT_BYTES, MAX_IMPORT_FILES, MAX_READ_BYTES, STACK_NAME_RE } from "./files";
import { MOVE_V2_REMOTE_TIMEOUT_MS, emitMoveProgress, peerSupportsMoveV2 } from "./move-v2";
import { parseStoredPeerScopes, peerSupportsPortInventory } from "./peers";
import {
    applyPortRemapToBindings,
    describeActiveConflicts,
    describeUnreachablePortInventory,
    findStackPortConflicts,
    getNodePortInventory,
    isPortInventorySupported,
    isPortInventoryUnreachable,
    portBindingFromEntry,
    redactHostPaths,
    validatePortRemap,
} from "./port-inventory";
import { applyPortRemapToCompose, applyPortRemapToFiles, parsePortRemapInput } from "./port-remap";
import { clearStackBackupState } from "./snapshot-jobs";
import { MIGRATION_RESTORE_EVENT } from "./snapshot-types";
import { createStackSnapshot, deleteStackSnapshot } from "./snapshots";
import { importAndStartStack, importStackFiles, removeImportedStack, startImportedStack } from "./stack-import";
import { acquireStackLocks } from "./stack-locks";
import type { TerminalSink } from "./terminals";

const FILE_CALL_TIMEOUT_MS = 30_000;
const STACK_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const DATA_CALL_TIMEOUT_MS = 60_000;
const MAX_DEPTH = 16;
export const MAX_STACK_DATA_BYTES = 1024 * 1024 * 1024;
export const MAX_STACK_DATA_ENTRIES = 5000;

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
    copyData?: unknown;
    keepSource?: unknown;
    portRemap?: unknown;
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

interface StackDataEntry {
    name: string;
    type: "file" | "directory" | "symlink" | "other";
    size: number;
}

interface CollectedSource {
    files: Record<string, string>;
    dirs: string[];
    dataFiles: Array<{ rel: string; size: number }>;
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
                        (event === "listStackDir" ||
                        event === "readStackFile" ||
                        event === "listStackDataDir" ||
                        event === "readStackDataChunk"
                            ? "source"
                            : "target") +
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

async function listSourceDataDir(
    runtime: Runtime,
    endpoint: string,
    stackName: string,
    subPath: string,
): Promise<{ entries: StackDataEntry[]; truncated: boolean }> {
    if (!endpoint) {
        return runtime.fileService.listStackDataDir(stackName, subPath);
    }
    const res = await callRemote(runtime, endpoint, "listStackDataDir", [stackName, subPath], DATA_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
    const entries = Array.isArray(res.entries) ? (res.entries as StackDataEntry[]) : [];
    return { entries, truncated: res.truncated === true };
}

function canonicalFileError(rel: string, error: unknown): StackMoveError {
    const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
    if (code === "binary" || code === "tooLarge" || code === "notFile") {
        return new StackMoveError(
            "Stack compose and .env files must be plain text files under the " +
                Math.floor(MAX_READ_BYTES / 1024) +
                " KiB source limit: " +
                rel,
        );
    }
    return new StackMoveError("Failed to read " + rel + ": " + messageOf(error));
}

async function readSourceCanonicalText(runtime: Runtime, endpoint: string, stackName: string, rel: string): Promise<string> {
    if (!endpoint) {
        try {
            return (await runtime.fileService.read(stackName, rel)).content;
        } catch (error) {
            throw canonicalFileError(rel, error);
        }
    }
    const res = await callRemote(runtime, endpoint, "readStackFile", [stackName, rel], FILE_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw canonicalFileError(rel, { code: res.code });
    }
    if (typeof res.content !== "string") {
        throw new StackMoveError("Source node returned invalid file content");
    }
    return res.content;
}

async function readSourceDataChunk(
    runtime: Runtime,
    endpoint: string,
    stackName: string,
    rel: string,
    offset: number,
    length: number,
): Promise<{ data: Buffer; size: number }> {
    if (!endpoint) {
        return runtime.fileService.readStackDataChunk(stackName, rel, offset, length);
    }
    const res = await callRemote(runtime, endpoint, "readStackDataChunk", [stackName, rel, offset, length], DATA_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError("Failed to read " + rel + ": " + errorText(res));
    }
    if (typeof res.data !== "string" || typeof res.size !== "number") {
        throw new StackMoveError("Source node returned invalid data for " + rel);
    }
    const data = Buffer.from(res.data, "base64");
    if (data.length > length) {
        throw new StackMoveError("Source node returned too much data for " + rel);
    }
    return { data, size: res.size };
}

async function collectSourceWithData(
    list: (subPath: string) => Promise<{ entries: StackDataEntry[]; truncated: boolean }>,
    readText: (rel: string) => Promise<string>,
): Promise<CollectedSource> {
    const dirs: string[] = [];
    const allFiles: Array<{ rel: string; size: number }> = [];
    let entries = 0;
    let totalBytes = 0;
    async function walk(subPath: string, depth: number): Promise<void> {
        if (depth > MAX_DEPTH) {
            throw new StackMoveError("Stack directory tree is too deep to move");
        }
        let res: { entries: StackDataEntry[]; truncated: boolean };
        try {
            res = await list(subPath);
        } catch (error) {
            if (error instanceof StackMoveError) {
                throw error;
            }
            throw new StackMoveError("Failed to list source stack files: " + messageOf(error));
        }
        if (res.truncated) {
            throw new StackMoveError("Stack has too many entries to copy (limit " + MAX_STACK_DATA_ENTRIES + ")");
        }
        for (const entry of res.entries) {
            const rel = subPath ? subPath + "/" + entry.name : entry.name;
            entries += 1;
            if (entries > MAX_STACK_DATA_ENTRIES) {
                throw new StackMoveError("Stack has too many entries to copy (limit " + MAX_STACK_DATA_ENTRIES + ")");
            }
            if (entry.type === "symlink") {
                throw new StackMoveError("Stack contains a symbolic link, which cannot be copied: " + rel);
            }
            if (entry.type !== "directory" && entry.type !== "file") {
                throw new StackMoveError("Stack contains an unsupported file type: " + rel);
            }
            if (entry.type === "directory") {
                dirs.push(rel);
                await walk(rel, depth + 1);
                continue;
            }
            if (!Number.isFinite(entry.size) || entry.size < 0) {
                throw new StackMoveError("Source node returned an invalid size for " + rel);
            }
            totalBytes += entry.size;
            if (totalBytes > MAX_STACK_DATA_BYTES) {
                throw new StackMoveError("Stack is too large to copy (limit 1 GiB of stack data)");
            }
            allFiles.push({ rel, size: entry.size });
        }
    }
    await walk("", 0);
    if (allFiles.length === 0) {
        throw new StackMoveError("Source stack has no files to move");
    }
    if (!allFiles.some((file) => isCanonicalComposeFile(file.rel))) {
        throw new StackMoveError("Source stack has no compose file at its root");
    }
    const files: Record<string, string> = {};
    let textBytes = 0;
    for (const file of allFiles.filter((entry) => isCanonicalRootFile(entry.rel))) {
        const content = await readText(file.rel);
        const bytes = Buffer.byteLength(content, "utf8");
        textBytes += bytes;
        if (textBytes > MAX_IMPORT_BYTES) {
            throw new StackMoveError("Stack compose and .env files exceed the 4 MiB import limit");
        }
        files[file.rel] = content;
    }
    if (!Object.keys(files).some((rel) => isCanonicalComposeFile(rel))) {
        throw new StackMoveError("Source stack has no compose file at its root");
    }
    const textPaths = new Set(Object.keys(files));
    return {
        files,
        dirs,
        dataFiles: allFiles.filter((file) => !textPaths.has(file.rel)),
    };
}

async function collectFromLocalWithData(runtime: Runtime, stackName: string): Promise<CollectedSource> {
    return collectSourceWithData(
        (subPath) => runtime.fileService.listStackDataDir(stackName, subPath),
        (rel) => readSourceCanonicalText(runtime, "", stackName, rel),
    );
}

async function collectFromRemoteWithData(runtime: Runtime, endpoint: string, stackName: string): Promise<CollectedSource> {
    return collectSourceWithData(
        (subPath) => listSourceDataDir(runtime, endpoint, stackName, subPath),
        (rel) => readSourceCanonicalText(runtime, endpoint, stackName, rel),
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

/**
 * Check the target node ports before anything is stopped: active conflicts
 * with a running target stack block the move. When a port remap is given it is
 * validated against the source bindings and applied before the final check.
 * A node without the port-inventory capability skips the check (pre-existing
 * behavior) unless a remap requires it; a node that advertised the capability
 * but could not return an inventory fails closed before anything is touched.
 */
async function verifyTargetPorts(runtime: Runtime, ctx: MoveContext, remap: readonly PortRemapEntry[]): Promise<void> {
    const targetInventory = await getNodePortInventory(runtime, ctx.target);
    if (isPortInventoryUnreachable(targetInventory.status)) {
        throw new StackMoveError(describeUnreachablePortInventory("target"));
    }
    if (!isPortInventorySupported(targetInventory.status)) {
        if (remap.length > 0) {
            throw new StackMoveError("Unable to read the target node port inventory required by portRemap");
        }
        return;
    }
    const sourceInventory = await getNodePortInventory(runtime, ctx.source);
    if (isPortInventoryUnreachable(sourceInventory.status)) {
        throw new StackMoveError(describeUnreachablePortInventory("source"));
    }
    if (!isPortInventorySupported(sourceInventory.status)) {
        if (remap.length > 0) {
            throw new StackMoveError("Unable to read the source node port inventory required by portRemap");
        }
        return;
    }
    const sourceBindings = sourceInventory.entries.filter((entry) => entry.stackName === ctx.stackName).map(portBindingFromEntry);
    const targetEntries: PortInventoryEntry[] = targetInventory.entries;
    let remaps: ReturnType<typeof validatePortRemap> = [];
    if (remap.length > 0) {
        try {
            remaps = validatePortRemap(remap, sourceBindings, targetEntries, { excludeStack: ctx.stackName });
        } catch (error) {
            throw new StackMoveError(messageOf(error));
        }
    }
    const effectiveBindings: PortBinding[] = applyPortRemapToBindings(sourceBindings, remaps);
    const conflicts = findStackPortConflicts(effectiveBindings, targetEntries, { excludeStack: ctx.stackName });
    if (hasActiveConflict(conflicts)) {
        throw new StackMoveError("Port conflict on the target node: " + describeActiveConflicts(conflicts));
    }
}

/** Read the root compose file of the source stack (local file service or peer). */
async function readSourceRootCompose(runtime: Runtime, ctx: MoveContext): Promise<{ name: string; content: string }> {
    let entries: SourceEntry[];
    if (!ctx.source) {
        try {
            const listed = await runtime.fileService.listDir(ctx.stackName, "");
            entries = listed.entries as SourceEntry[];
        } catch (error) {
            throw new StackMoveError("Failed to list source stack files: " + messageOf(error));
        }
    } else {
        const res = await callRemote(runtime, ctx.source, "listStackDir", [ctx.stackName, ""], FILE_CALL_TIMEOUT_MS);
        if (!res.ok) {
            throw new StackMoveError("Failed to list source stack files: " + errorText(res));
        }
        entries = Array.isArray(res.entries) ? (res.entries as SourceEntry[]) : [];
    }
    const names = entries.filter((entry) => entry && entry.isDirectory !== true).map((entry) => entry.name);
    const composeName = acceptedComposeFileNames.find((name) => names.includes(name));
    if (!composeName) {
        throw new StackMoveError("Source stack has no compose file at its root to remap");
    }
    const content = await readSourceCanonicalText(runtime, ctx.source, ctx.stackName, composeName);
    return { name: composeName, content };
}

/**
 * Validate in the preflight (before a snapshot or any stop/change) that every
 * portRemap entry can actually be applied to the source stack's root compose
 * file. Inventory bindings may come from resolved compose config, variables,
 * includes or extends, none of which the literal compose rewrite can edit: such
 * remaps must fail here instead of after the source was stopped.
 */
async function verifyRemapApplicable(runtime: Runtime, ctx: MoveContext, remap: readonly PortRemapEntry[]): Promise<void> {
    if (remap.length === 0) {
        return;
    }
    let sourceCompose: { name: string; content: string };
    try {
        sourceCompose = await readSourceRootCompose(runtime, ctx);
    } catch (error) {
        throw new StackMoveError(redactHostPaths(messageOf(error)));
    }
    try {
        applyPortRemapToCompose(sourceCompose.content, remap);
    } catch (error) {
        throw new StackMoveError("Cannot apply portRemap to source compose file " + sourceCompose.name + ": " + messageOf(error));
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

async function writeTargetDataChunk(ctx: MoveContext, runtime: Runtime, rel: string, offset: number, data: Buffer): Promise<void> {
    if (!ctx.target) {
        await runtime.fileService.writeStackDataChunk(ctx.stackName, rel, offset, data);
        return;
    }
    const res = await callRemote(
        runtime,
        ctx.target,
        "writeStackDataChunk",
        [ctx.stackName, rel, offset, data.toString("base64")],
        DATA_CALL_TIMEOUT_MS,
    );
    if (!res.ok) {
        throw new StackMoveError("Failed to write " + rel + " on the target node: " + errorText(res));
    }
}

async function prepareTargetImport(ctx: MoveContext, runtime: Runtime, files: Record<string, string>, dirs: string[]): Promise<void> {
    if (!ctx.target) {
        await importStackFiles(runtime, ctx.stackName, files, dirs, { userId: ctx.userId });
        return;
    }
    const res = await callRemote(runtime, ctx.target, "importStackFiles", [ctx.stackName, files, dirs], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

async function removeTargetImport(ctx: MoveContext, runtime: Runtime): Promise<void> {
    if (!ctx.target) {
        await removeImportedStack(runtime, ctx.stackName);
        return;
    }
    const res = await callRemote(runtime, ctx.target, "removeImportedStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

async function startPreparedTarget(ctx: MoveContext, runtime: Runtime, sink: TerminalSink): Promise<void> {
    if (!ctx.target) {
        await startImportedStack(runtime, sink, ctx.stackName);
        return;
    }
    const res = await callRemote(runtime, ctx.target, "startImportedStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
    if (!res.ok) {
        throw new StackMoveError(errorText(res));
    }
}

async function copyStackToTarget(ctx: MoveContext, runtime: Runtime, sink: TerminalSink, collected: CollectedSource): Promise<void> {
    await prepareTargetImport(ctx, runtime, collected.files, collected.dirs);
    try {
        for (const file of collected.dataFiles) {
            if (file.size === 0) {
                await writeTargetDataChunk(ctx, runtime, file.rel, 0, Buffer.alloc(0));
                continue;
            }
            for (let offset = 0; offset < file.size; offset += MAX_DATA_CHUNK_BYTES) {
                const length = Math.min(MAX_DATA_CHUNK_BYTES, file.size - offset);
                const chunk = await readSourceDataChunk(runtime, ctx.source, ctx.stackName, file.rel, offset, length);
                if (chunk.size !== file.size) {
                    throw new StackMoveError("Source stack changed during the move: " + file.rel);
                }
                if (chunk.data.length !== length) {
                    throw new StackMoveError("Source node returned an incomplete chunk for " + file.rel);
                }
                await writeTargetDataChunk(ctx, runtime, file.rel, offset, chunk.data);
            }
        }
    } catch (error) {
        try {
            await removeTargetImport(ctx, runtime);
        } catch (cleanupError) {
            throw new StackMoveError(
                messageOf(error) + ". Removing the partial copy on the target node also failed: " + messageOf(cleanupError),
            );
        }
        throw error instanceof StackMoveError ? error : new StackMoveError(messageOf(error));
    }
    await startPreparedTarget(ctx, runtime, sink);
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
        try {
            clearStackBackupState(runtime, ctx.stackName);
        } catch (error) {
            log.warn("server", "Failed to clear backup state for moved stack: " + messageOf(error));
        }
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
    mode?: "v2";
}

function snapshotPhaseToMovePhase(phase: string): string | null {
    switch (phase) {
        case "starting":
            return "preflight";
        case "stopping":
            return "stopping";
        case "capturing":
            return "capturing";
        case "uploading":
            return "uploading";
        case "finalizing":
            return "finalizing";
        case "restarting":
            return "finalizing";
        default:
            return null;
    }
}

async function moveStackV2(
    runtime: Runtime,
    sink: TerminalSink,
    ctx: MoveContext,
    userId: number,
    tags: string[],
    keepSource: boolean,
    portRemap: readonly PortRemapEntry[],
): Promise<MoveStackResult> {
    let snapshotId: string | null = null;
    let restoreStarted = false;
    try {
        const snapshot = await createStackSnapshot(
            runtime,
            sink,
            { userId, endpoint: "" },
            {
                stackName: ctx.stackName,
                target: ctx.target,
                lock: false,
                onProgress: (phase: string) => {
                    const mapped = snapshotPhaseToMovePhase(phase);
                    if (mapped) {
                        emitMoveProgress(runtime, ctx.stackName, mapped);
                    }
                },
                onFinalized: (finalized) => {
                    snapshotId = finalized.snapshotId;
                },
            },
        );
        snapshotId = snapshot.snapshotId;
        emitMoveProgress(runtime, ctx.stackName, "restoring");
        // From this point the target owns staged-snapshot cleanup: the migrationRestore
        // handler removes it in its own finally, even if this call times out here.
        restoreStarted = true;
        const restoreArgs: unknown[] = [ctx.stackName, snapshot.snapshotId, true];
        if (portRemap.length > 0) {
            restoreArgs.push(portRemap);
        }
        let reply: Record<string, unknown>;
        try {
            reply = await callRemote(runtime, ctx.target, MIGRATION_RESTORE_EVENT, restoreArgs, MOVE_V2_REMOTE_TIMEOUT_MS);
        } catch (error) {
            throw error instanceof StackMoveError ? error : new StackMoveError(messageOf(error));
        }
        if (reply.ok !== true) {
            throw new StackMoveError(errorText(reply));
        }
        emitMoveProgress(runtime, ctx.stackName, "starting-target");
        runtime.accessControl.setStackTagsInternal(userId, ctx.target, ctx.stackName, tags);
        if (!keepSource) {
            emitMoveProgress(runtime, ctx.stackName, "deleting-source");
            try {
                await deleteSourceStack(ctx, runtime, sink);
            } catch (error) {
                throw new StackMoveError("Stack is running on the target node, but removing the source failed: " + messageOf(error));
            }
            runtime.accessControl.clearStackTags(ctx.source, ctx.stackName);
        }
        notifyStackList(runtime);
        emitMoveProgress(runtime, ctx.stackName, "done");
        return { stackName: ctx.stackName, source: ctx.source, target: ctx.target, mode: "v2" };
    } catch (error) {
        const failure = error instanceof StackMoveError ? error : new StackMoveError(messageOf(error));
        emitMoveProgress(runtime, ctx.stackName, "failed", failure.message);
        throw failure;
    } finally {
        // A snapshot finalized by a capture that then failed before the target restore
        // was invoked was never handed to the target, so it is still ours to remove.
        if (snapshotId && !restoreStarted) {
            try {
                await deleteStackSnapshot(runtime, {
                    stackName: ctx.stackName,
                    snapshotId,
                    target: ctx.target,
                    lock: false,
                });
            } catch (error) {
                log.warn("stack-move", "Failed to remove staged snapshot " + snapshotId + " from the target node: " + messageOf(error));
            }
        }
    }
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
    if (input.copyData !== undefined && typeof input.copyData !== "boolean") {
        throw new StackMoveError("copyData must be a boolean");
    }
    if (input.keepSource !== undefined && typeof input.keepSource !== "boolean") {
        throw new StackMoveError("keepSource must be a boolean");
    }
    let remapEntries: PortRemapEntry[];
    try {
        remapEntries = parsePortRemapInput(input.portRemap);
    } catch (error) {
        throw new StackMoveError(messageOf(error));
    }
    const keepSource = input.keepSource === true;
    const copyData = input.copyData === true;
    const ctx: MoveContext = { stackName, source, target, userId };
    if (source) {
        requireRemoteEndpoint(runtime, source, "source");
    }
    if (target) {
        requireRemoteEndpoint(runtime, target, "target");
    }
    const useV2 = source === "" && target !== "" && peerSupportsMoveV2(runtime, target);
    if (keepSource && !useV2) {
        throw new StackMoveError("keepSource requires a target node that supports move-v2");
    }
    if (remapEntries.length > 0) {
        if (target !== "" && !peerSupportsPortInventory(runtime, target)) {
            throw new StackMoveError("portRemap requires a target node that supports port-inventory");
        }
        if (source !== "" && !peerSupportsPortInventory(runtime, source)) {
            throw new StackMoveError("portRemap requires a source node that supports port-inventory");
        }
    }
    let releaseStackLock: () => void;
    try {
        releaseStackLock = acquireStackLocks([stackName]);
    } catch (error) {
        if (error instanceof Error) {
            throw new StackMoveError("Another move is already in progress for stack " + stackName);
        }
        throw error;
    }
    try {
        runtime.authz.requireStackAccess(userId, source, stackName, "manage");
        const tags = runtime.authz.getStackTags(source, stackName);
        runtime.authz.requireStackCreate(userId, target, tags);

        await verifySource(ctx, runtime);
        await verifyTargetEmpty(ctx, runtime);
        await verifyTargetPorts(runtime, ctx, remapEntries);
        await verifyRemapApplicable(runtime, ctx, remapEntries);
        if (useV2) {
            return await moveStackV2(runtime, sink, ctx, userId, tags, keepSource, remapEntries);
        }
        let collected: CollectedSource;
        if (copyData) {
            collected = source
                ? await collectFromRemoteWithData(runtime, source, stackName)
                : await collectFromLocalWithData(runtime, stackName);
        } else {
            const files = source ? await collectFromRemote(runtime, source, stackName) : await collectFromLocal(runtime, stackName);
            collected = { files, dirs: [], dataFiles: [] };
        }
        if (remapEntries.length > 0) {
            try {
                collected.files = applyPortRemapToFiles(collected.files, remapEntries);
            } catch (error) {
                throw new StackMoveError(messageOf(error));
            }
        }

        await stopSourceStack(ctx, runtime, sink);

        try {
            if (copyData) {
                await copyStackToTarget(ctx, runtime, sink, collected);
            } else {
                await startTargetStack(ctx, runtime, sink, collected.files);
            }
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
            const prefix = copyData ? "Failed to copy the stack to the target node: " : "Failed to start the stack on the target node: ";
            throw new StackMoveError(prefix + messageOf(error) + suffix);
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
        releaseStackLock();
    }
}
