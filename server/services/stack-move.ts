import fs from "node:fs";
import * as path from "node:path";
import { hasActiveConflict, type PortBinding, type PortInventoryEntry, type PortRemapEntry } from "../../common/ports";
import { STACK_ENV_FILE_NAME, isCanonicalComposeFile, isCanonicalRootFile } from "../../common/stack-file-policy";
import { isGeneratedLogRotationFile } from "../../common/log-rotation";
import { acceptedComposeFileNames } from "../../common/util-common";
import { log } from "../log";
import type { Runtime } from "../runtime";
import { hasScope } from "./api-tokens";
import { MAX_DATA_CHUNK_BYTES, MAX_IMPORT_BYTES, MAX_IMPORT_FILES, MAX_READ_BYTES, STACK_NAME_RE } from "./files";
import { MOVE_V2_REMOTE_TIMEOUT_MS, emitMoveProgress, peerSupportsMoveV2 } from "./move-v2";
import { assertRemoteSourceHasNoGatewayRoutes, prepareGatewayMove, type GatewayMovePlan } from "./gateway-move";
import { parseStoredPeerScopes, peerSupportsPortInventory, peerSupportsPortRemapTransfer } from "./peers";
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
import { applyPortRemap, applyPortRemapToFiles, parsePortRemapInput, type PortRemapTransfer } from "./port-remap";
import { notifyGatewayMoveIssue } from "./ops-alerts";
import { clearStackBackupState } from "./snapshot-jobs";
import { isReservedStackName } from "./managed-stack";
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

/** Internal call options; not accepted from WS/MCP callers. */
export interface MoveStackOptions {
    /** Placement records its own placement alerts instead of gateway-move alerts. */
    suppressGatewayAlerts?: boolean;
}

interface MoveContext {
    stackName: string;
    source: string;
    target: string;
    userId: number | null;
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

function gatewayRollbackSummary(message: string): string {
    if (/rollback also failed/i.test(message) || /restoring the source gateway routes also failed/i.test(message)) {
        return "rollback-failed";
    }
    if (/target state is uncertain|check the target/i.test(message)) {
        return "uncertain";
    }
    if (/restored|restarted/i.test(message)) {
        return "restored";
    }
    return "reported-in-error";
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
            if (subPath === "" && !entry.isDirectory && isGeneratedLogRotationFile(entry.name)) {
                continue;
            }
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
            if (subPath === "" && entry.type === "file" && isGeneratedLogRotationFile(entry.name)) {
                continue;
            }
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
        if (stack.managedKind) {
            throw new StackMoveError("Stacks managed by Impila cannot be moved");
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
    const typed = stack as { isManagedByDockge?: unknown; operation?: unknown; managedKind?: unknown };
    if (typed.isManagedByDockge === false) {
        throw new StackMoveError("Source stack files are not managed in the stacks directory");
    }
    if (typed.managedKind) {
        throw new StackMoveError("Stacks managed by Impila cannot be moved");
    }
    if (typed.operation) {
        throw new StackMoveError("A stack operation is already running on the source node");
    }
}

async function verifyTargetEmpty(ctx: MoveContext, runtime: Runtime): Promise<void> {
    if (isReservedStackName(ctx.stackName)) {
        throw new StackMoveError("Target stack name is reserved: " + ctx.stackName);
    }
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
    const targetInventory = await getNodePortInventory(runtime, ctx.target, { fresh: true });
    if (isPortInventoryUnreachable(targetInventory.status)) {
        throw new StackMoveError(describeUnreachablePortInventory("target"));
    }
    if (!isPortInventorySupported(targetInventory.status)) {
        if (remap.length > 0) {
            throw new StackMoveError("Unable to read the target node port inventory required by portRemap");
        }
        return;
    }
    const sourceInventory = await getNodePortInventory(runtime, ctx.source, { fresh: true });
    if (isPortInventoryUnreachable(sourceInventory.status)) {
        throw new StackMoveError(describeUnreachablePortInventory("source"));
    }
    if (!isPortInventorySupported(sourceInventory.status)) {
        if (remap.length > 0) {
            throw new StackMoveError("Unable to read the source node port inventory required by portRemap");
        }
        return;
    }
    const sourceBindings = sourceInventory.entries
        .filter((entry) => entry.stackName === ctx.stackName && entry.declared !== false)
        .map(portBindingFromEntry);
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

/** Read the local global.env text when present (best-effort environment base). */
function readLocalGlobalEnv(runtime: Runtime): string | null {
    try {
        const stacksDir = runtime.config?.stacksDir;
        if (typeof stacksDir !== "string" || stacksDir.length === 0) {
            return null;
        }
        const globalEnvPath = path.join(stacksDir, "global.env");
        if (!fs.existsSync(globalEnvPath)) {
            return null;
        }
        return fs.readFileSync(globalEnvPath, "utf8");
    } catch {
        return null;
    }
}

/** Read the root compose file and root .env of the source stack (local file service or peer). */
async function readSourceRootCompose(
    runtime: Runtime,
    ctx: MoveContext,
): Promise<{ name: string; content: string; envText: string | null }> {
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
    const envText = names.includes(STACK_ENV_FILE_NAME)
        ? await readSourceCanonicalText(runtime, ctx.source, ctx.stackName, STACK_ENV_FILE_NAME)
        : null;
    return { name: composeName, content, envText };
}

/**
 * Validate in the preflight (before a snapshot or any stop/change) that every
 * portRemap entry can actually be applied to the source stack's root compose
 * file (and root .env for variable-driven host ports). Inventory bindings may
 * come from resolved compose config, variables, includes or extends, none of
 * which the compose rewrite can edit: such remaps must fail here instead of
 * after the source was stopped.
 */
export interface SourceRemapResolution {
    /** Source-resolved values of the variables touched by this remap, carried to the target node. */
    carriedEnv: Record<string, string>;
    /** True when the remap updates at least one variable in the stack .env. */
    envChanged: boolean;
}

/**
 * Validate in the preflight (before a snapshot or any stop/change) that every
 * portRemap entry can actually be applied to the source stack's root compose
 * file (and root .env for variable-driven host ports). Source resolution uses
 * only source-side environment: a local source uses local process env + stack
 * .env + local global.env; a peer source uses only its root compose and root
 * .env (the coordinator's process env and global.env are never consulted, and
 * a peer variable resolved only from the peer's process env or global.env is
 * reported unresolved - the existing peer read scope cannot see those).
 * Target process-environment locks are intentionally checked on the target.
 */
export async function verifySourceRemapApplicable(
    runtime: Runtime,
    input: { stackName: string; source: string },
    remap: readonly PortRemapEntry[],
): Promise<SourceRemapResolution> {
    if (remap.length === 0) {
        return { carriedEnv: {}, envChanged: false };
    }
    const ctx: MoveContext = { stackName: input.stackName, source: input.source, target: "", userId: 0 };
    let sourceCompose: { name: string; content: string; envText: string | null };
    try {
        sourceCompose = await readSourceRootCompose(runtime, ctx);
    } catch (error) {
        throw new StackMoveError(redactHostPaths(messageOf(error)));
    }
    const isPeerSource = input.source !== "";
    try {
        const result = applyPortRemap(sourceCompose.content, remap, {
            envText: sourceCompose.envText,
            globalEnvText: isPeerSource ? null : readLocalGlobalEnv(runtime),
            processEnvironment: isPeerSource ? {} : process.env,
            // The target node owns the process-environment lock check.
            lockEnvironment: {},
        });
        return { carriedEnv: result.carriedEnv, envChanged: result.envChanged };
    } catch (error) {
        throw new StackMoveError("Cannot apply portRemap to source compose file " + sourceCompose.name + ": " + messageOf(error));
    }
}

async function verifyRemapApplicable(runtime: Runtime, ctx: MoveContext, remap: readonly PortRemapEntry[]): Promise<SourceRemapResolution> {
    return verifySourceRemapApplicable(runtime, { stackName: ctx.stackName, source: ctx.source }, remap);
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

/**
 * Roll back a move whose destination gateway route could not be activated:
 * remove destination routes, remove the target stack, restart the source stack
 * and re-enable the source routes/announcements. Returns human-readable notes
 * for every best-effort step that also failed.
 */
async function rollbackGatewayTargetMove(ctx: MoveContext, runtime: Runtime, sink: TerminalSink, plan: GatewayMovePlan): Promise<string[]> {
    const notes: string[] = [];
    await plan.rollbackTarget();
    if (ctx.target) {
        try {
            const res = await callRemote(runtime, ctx.target, "deleteStack", [ctx.stackName], STACK_CALL_TIMEOUT_MS);
            if (!res.ok) {
                notes.push("removing the target stack failed: " + errorText(res));
            }
        } catch (error) {
            notes.push("removing the target stack failed: " + messageOf(error));
        }
    }
    try {
        await startSourceStack(ctx, runtime, sink);
    } catch (error) {
        notes.push("restarting the source stack failed: " + messageOf(error));
    }
    try {
        await plan.restoreSource();
    } catch (error) {
        notes.push("restoring the source gateway routes failed: " + messageOf(error));
    }
    return notes;
}

async function startTargetStack(
    ctx: MoveContext,
    runtime: Runtime,
    sink: TerminalSink,
    files: Record<string, string>,
    remapTransfer?: PortRemapTransfer,
): Promise<void> {
    if (!ctx.target) {
        await importAndStartStack(runtime, sink, ctx.stackName, files, { userId: ctx.userId }, remapTransfer);
        return;
    }
    const args: unknown[] = [ctx.stackName, files];
    if (remapTransfer) {
        args.push(remapTransfer);
    }
    const res = await callRemote(runtime, ctx.target, "importStack", args, STACK_CALL_TIMEOUT_MS);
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

async function prepareTargetImport(
    ctx: MoveContext,
    runtime: Runtime,
    files: Record<string, string>,
    dirs: string[],
    remapTransfer?: PortRemapTransfer,
): Promise<void> {
    if (!ctx.target) {
        await importStackFiles(runtime, ctx.stackName, files, dirs, { userId: ctx.userId }, remapTransfer);
        return;
    }
    const args: unknown[] = [ctx.stackName, files, dirs];
    if (remapTransfer) {
        args.push(remapTransfer);
    }
    const res = await callRemote(runtime, ctx.target, "importStackFiles", args, STACK_CALL_TIMEOUT_MS);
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

async function copyStackToTarget(
    ctx: MoveContext,
    runtime: Runtime,
    sink: TerminalSink,
    collected: CollectedSource,
    remapTransfer?: PortRemapTransfer,
): Promise<void> {
    await prepareTargetImport(ctx, runtime, collected.files, collected.dirs, remapTransfer);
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
    userId: number | null,
    tags: string[],
    keepSource: boolean,
    portRemap: readonly PortRemapEntry[],
    carriedEnv: Record<string, string>,
    gatewayPlan: GatewayMovePlan | null = null,
): Promise<MoveStackResult> {
    let snapshotId: string | null = null;
    let restoreStarted = false;
    let sourceStoppedByMove = false;
    let targetRestored = false;
    let restoreAttempted = false;
    let restoreNotStarted = false;
    const targetUncertainSuffix =
        ". The source stack was left stopped and the target state is uncertain; check the target before retrying.";
    // A normal move keeps the previously-running source stopped until the target restore
    // succeeded; a clone (keepSource) keeps the snapshot's immediate restart behavior.
    const keepStopped = !keepSource;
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
                keepStopped,
                onSourceStopped: () => {
                    sourceStoppedByMove = true;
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
            if (Object.keys(carriedEnv).length > 0) {
                restoreArgs.push({ env: carriedEnv });
            }
        }
        restoreAttempted = true;
        let reply: Record<string, unknown>;
        try {
            reply = await callRemote(runtime, ctx.target, MIGRATION_RESTORE_EVENT, restoreArgs, MOVE_V2_REMOTE_TIMEOUT_MS);
        } catch (error) {
            const failure = error instanceof StackMoveError ? error : new StackMoveError(messageOf(error));
            throw new StackMoveError(failure.message + targetUncertainSuffix);
        }
        if (reply.ok !== true) {
            if (reply.started === false) {
                restoreNotStarted = true;
                throw new StackMoveError(errorText(reply));
            }
            throw new StackMoveError(errorText(reply) + targetUncertainSuffix);
        }
        targetRestored = true;
        if (gatewayPlan) {
            try {
                await gatewayPlan.activateTarget();
            } catch (error) {
                const notes = await rollbackGatewayTargetMove(ctx, runtime, sink, gatewayPlan);
                throw new StackMoveError(
                    messageOf(error) +
                        (notes.length > 0
                            ? ". Rollback also failed: " + notes.join("; ")
                            : ". The source stack and source routes were restored."),
                );
            }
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
            if (gatewayPlan) {
                try {
                    await gatewayPlan.completeSourceAfterMove(false);
                } catch (error) {
                    throw new StackMoveError(
                        "Stack is running on the target node, but cleaning up the source gateway routes failed: " + messageOf(error),
                    );
                }
            }
        } else if (gatewayPlan) {
            try {
                await gatewayPlan.completeSourceAfterMove(true);
            } catch (error) {
                throw new StackMoveError(
                    "Stack is cloned on the target node, but restoring the source gateway routes failed: " + messageOf(error),
                );
            }
        }
        notifyStackList(runtime);
        emitMoveProgress(runtime, ctx.stackName, "done");
        return { stackName: ctx.stackName, source: ctx.source, target: ctx.target, mode: "v2" };
    } catch (error) {
        let failure = error instanceof StackMoveError ? error : new StackMoveError(messageOf(error));
        // Only restart the source when the target is definitively not running: failures
        // after the source stopped before the restore call, or explicit started:false
        // replies. Timeouts/network errors and started/ambiguous replies leave the
        // source stopped so the target state can be checked before a retry.
        const targetMayBeRunning = restoreAttempted && !restoreNotStarted;
        if (!keepSource && sourceStoppedByMove && !targetRestored && !targetMayBeRunning) {
            let suffix: string;
            try {
                await startSourceStack(ctx, runtime, sink);
                suffix = ". The source stack was restarted.";
            } catch (restartError) {
                suffix = ". Restarting the source stack also failed: " + messageOf(restartError);
            }
            failure = new StackMoveError(failure.message + suffix);
        }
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
export async function moveStack(
    runtime: Runtime,
    sink: TerminalSink,
    userId: number | null,
    input: MoveStackInput,
    options: MoveStackOptions = {},
): Promise<MoveStackResult> {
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
    const alertGateway = async (status: "refused" | "failed", message: string, rollback?: string | null): Promise<void> => {
        if (options.suppressGatewayAlerts) {
            return;
        }
        await notifyGatewayMoveIssue(runtime, {
            stackName,
            source: source ?? "",
            target: target ?? "",
            status,
            message,
            ...(rollback ? { rollback } : {}),
        });
    };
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
    let gatewayPlan: GatewayMovePlan | null = null;
    let gatewayAlerted = false;
    try {
        const tags = runtime.authz.getStackTags(source, stackName);
        if (userId !== null) {
            runtime.authz.requireStackAccess(userId, source, stackName, "manage");
            runtime.authz.requireStackCreate(userId, target, tags);
        }

        await verifySource(ctx, runtime);
        await verifyTargetEmpty(ctx, runtime);
        await verifyTargetPorts(runtime, ctx, remapEntries);
        const sourceRemap = await verifyRemapApplicable(runtime, ctx, remapEntries);
        if (source) {
            try {
                await assertRemoteSourceHasNoGatewayRoutes(runtime, source, stackName);
            } catch (error) {
                await alertGateway("refused", messageOf(error));
                throw error;
            }
        } else {
            try {
                gatewayPlan = await prepareGatewayMove(runtime, sink, stackName, target);
            } catch (error) {
                await alertGateway("refused", messageOf(error));
                throw error;
            }
        }
        if (useV2) {
            return await moveStackV2(runtime, sink, ctx, userId, tags, keepSource, remapEntries, sourceRemap.carriedEnv, gatewayPlan);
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
        let remapTransfer: PortRemapTransfer | undefined;
        if (remapEntries.length > 0) {
            if (!target) {
                // The coordinator process is the local target: resolve with the carried
                // source environment and enforce the coordinator process-env locks here.
                try {
                    collected.files = applyPortRemapToFiles(collected.files, remapEntries, {
                        envText: Object.prototype.hasOwnProperty.call(collected.files, STACK_ENV_FILE_NAME)
                            ? collected.files[STACK_ENV_FILE_NAME]
                            : null,
                        globalEnvText: null,
                        environment: sourceRemap.carriedEnv,
                        processEnvironment: {},
                        lockEnvironment: process.env,
                    });
                } catch (error) {
                    throw new StackMoveError(messageOf(error));
                }
            } else if (sourceRemap.envChanged && peerSupportsPortRemapTransfer(runtime, ctx.target)) {
                // Variable-driven remap: the remote target understands the import remap
                // transfer and applies it with its own process environment and lock
                // validation before starting.
                remapTransfer = { portRemap: [...remapEntries], env: { ...sourceRemap.carriedEnv } };
            } else if (sourceRemap.envChanged) {
                // Variable-driven remap to an old legacy peer that ignores the extra
                // import argument: pre-apply the remap on the source copy by writing the
                // new host port literally into the compose bindings (and updating the
                // stack .env copy). The literal binding cannot be overridden by the
                // target process environment, so the target does not need remap support
                // or a target-side lock check to apply it.
                try {
                    collected.files = applyPortRemapToFiles(collected.files, remapEntries, {
                        envText: Object.prototype.hasOwnProperty.call(collected.files, STACK_ENV_FILE_NAME)
                            ? collected.files[STACK_ENV_FILE_NAME]
                            : null,
                        globalEnvText: null,
                        environment: sourceRemap.carriedEnv,
                        processEnvironment: {},
                        lockEnvironment: {},
                        literalHostPorts: true,
                    });
                } catch (error) {
                    throw new StackMoveError(messageOf(error));
                }
            } else {
                // Literal-only remap: pre-apply on the source so old peers that ignore
                // the optional target remap argument still work.
                try {
                    collected.files = applyPortRemapToFiles(collected.files, remapEntries);
                } catch (error) {
                    throw new StackMoveError(messageOf(error));
                }
            }
        }

        await stopSourceStack(ctx, runtime, sink);

        try {
            if (copyData) {
                await copyStackToTarget(ctx, runtime, sink, collected, remapTransfer);
            } else {
                await startTargetStack(ctx, runtime, sink, collected.files, remapTransfer);
            }
            if (gatewayPlan) {
                await gatewayPlan.activateTarget();
            }
        } catch (error) {
            let rollbackError = "";
            if (gatewayPlan && !gatewayPlan.committed) {
                const notes = await rollbackGatewayTargetMove(ctx, runtime, sink, gatewayPlan);
                rollbackError = notes.join("; ");
            } else {
                try {
                    await startSourceStack(ctx, runtime, sink);
                } catch (rollback) {
                    rollbackError = messageOf(rollback);
                }
            }
            const suffix = gatewayPlan
                ? rollbackError
                    ? ". Rollback also failed: " + rollbackError
                    : ". The source stack and source routes were restored."
                : rollbackError
                  ? ". Restarting the source stack also failed: " + rollbackError
                  : ". The source stack was restarted.";
            const prefix = copyData ? "Failed to copy the stack to the target node: " : "Failed to start the stack on the target node: ";
            const failureMessage = prefix + messageOf(error) + suffix;
            if (gatewayPlan) {
                await alertGateway("failed", failureMessage, rollbackError ? "rollback-failed" : "restored");
                gatewayAlerted = true;
            }
            throw new StackMoveError(failureMessage);
        }

        runtime.accessControl.setStackTagsInternal(userId, target, stackName, tags);
        try {
            await deleteSourceStack(ctx, runtime, sink);
        } catch (error) {
            const failureMessage = "Stack is running on the target node, but removing the source failed: " + messageOf(error);
            if (gatewayPlan) {
                await alertGateway("failed", failureMessage);
                gatewayAlerted = true;
            }
            throw new StackMoveError(failureMessage);
        }
        runtime.accessControl.clearStackTags(source, stackName);
        if (gatewayPlan) {
            try {
                await gatewayPlan.completeSourceAfterMove(false);
            } catch (error) {
                const failureMessage =
                    "Stack is running on the target node, but cleaning up the source gateway routes failed: " + messageOf(error);
                await alertGateway("failed", failureMessage);
                gatewayAlerted = true;
                throw new StackMoveError(failureMessage);
            }
        }
        notifyStackList(runtime);
        return { stackName, source, target };
    } catch (error) {
        let finalError: unknown = error;
        if (gatewayPlan && !gatewayPlan.committed) {
            let note = "";
            try {
                await gatewayPlan.restoreSource();
            } catch (restoreError) {
                note = " Restoring the source gateway routes also failed: " + messageOf(restoreError);
            }
            if (note) {
                finalError =
                    error instanceof StackMoveError
                        ? new StackMoveError(error.message + note)
                        : new StackMoveError(messageOf(error) + note);
            }
        }
        if (gatewayPlan && !gatewayAlerted) {
            const failureMessage = messageOf(finalError);
            await alertGateway("failed", failureMessage, gatewayRollbackSummary(failureMessage));
            gatewayAlerted = true;
        }
        throw finalError;
    } finally {
        releaseStackLock();
    }
}
