import { promises as fsAsync } from "node:fs";
import * as path from "node:path";
import { log } from "../log";
import { ValidationError } from "../util";
import {
    isCanonicalComposeFile,
    isCanonicalRootFile,
    isGeneratedStackRootFile,
    isReservedStackRootName,
} from "../../common/stack-file-policy";
import { isGeneratedLogRotationFile } from "../../common/log-rotation";
import type { StackService } from "./stacks";
import { assertStackMutable, assertStackNameNotReserved } from "./managed-stack";

/**
 * File APIs for the stack explorer. Everything is confined to
 * <stacksDir>/<stackName>; traversal, absolute paths, oversized files and
 * binary content are refused with a machine-readable code so the frontend
 * can translate instead of surfacing raw backend prose.
 */

export const MAX_READ_BYTES = 256 * 1024;
// Deliberately below the legacy Socket.IO 1 MB frame limit; the WS transport
// allows 16 MiB but the editor contract keeps the same write budget.
export const MAX_WRITE_BYTES = 768 * 1024;
export const MAX_LIST_ENTRIES = 500;
export const MAX_IMPORT_FILES = 100;
export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
export const MAX_DATA_CHUNK_BYTES = 1024 * 1024;
export const MAX_DATA_LIST_ENTRIES = 5000;

// No leading dot: keeps ".", ".." and hidden junk out of the API surface.
export const STACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface FileEntry {
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
}

export interface StackDataEntry {
    name: string;
    type: "file" | "directory" | "symlink" | "other";
    size: number;
}

export class FileApiError extends Error {
    code: string;
    constructor(code: string, message: string) {
        super(message);
        this.code = code;
    }
}

/** Resolve rel under root, refusing anything that escapes it. */
export function resolveInsideStack(root: string, rel: string): string {
    if (path.isAbsolute(rel)) {
        throw new FileApiError("absolutePath", "Path must be relative to the stack directory");
    }
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) {
        throw new FileApiError("traversal", "Path escapes the stack directory");
    }
    return target;
}

/**
 * Lexical resolve plus symlink containment. Walks to the nearest existing
 * ancestor and realpath-checks it, so "escape -> /etc" style symlinks and
 * not-yet-created paths under an escaping parent are both refused.
 */
export async function resolveSafe(root: string, rel: string): Promise<string> {
    const target = resolveInsideStack(root, rel);
    const realRoot = await fsAsync.realpath(root).catch(() => root);
    let probe = target;
    while (probe !== path.dirname(probe)) {
        try {
            const real = await fsAsync.realpath(probe);
            if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
                throw new FileApiError("traversal", "Path escapes the stack directory through a symlink");
            }
            return target;
        } catch (err) {
            if (err instanceof FileApiError) {
                throw err;
            }
            probe = path.dirname(probe);
        }
    }
    return target;
}

export interface FileActor {
    /** Null (or omitted) identifies a system actor (for example automatic placement). */
    userId?: number | null;
}

export class FileService {
    constructor(
        private stacksDir: string,
        private stackService: StackService,
    ) {}

    private stackRoot(stackName: string): string {
        if (typeof stackName !== "string" || !STACK_NAME_RE.test(stackName)) {
            throw new FileApiError("invalidStackName", "Invalid stack name");
        }
        return path.join(this.stacksDir, stackName);
    }

    async listDir(stackName: string, subPath: unknown): Promise<{ entries: FileEntry[]; truncated: boolean }> {
        const root = this.stackRoot(stackName);
        const dir = await resolveSafe(root, typeof subPath === "string" ? subPath : "");
        const stat = await fsAsync.stat(dir);
        if (!stat.isDirectory()) {
            throw new FileApiError("notDirectory", "Not a directory");
        }
        const dirents = await fsAsync.readdir(dir, { withFileTypes: true });
        const entries: FileEntry[] = [];
        const isRoot = dir === root;
        for (const dirent of dirents.slice(0, MAX_LIST_ENTRIES)) {
            if (isRoot && isGeneratedLogRotationFile(dirent.name)) {
                continue;
            }
            let s = { size: 0, mtimeMs: 0 };
            try {
                const st = await fsAsync.stat(path.join(dir, dirent.name));
                s = { size: st.size, mtimeMs: st.mtimeMs };
            } catch {
                // broken symlink or race: still surface the name
            }
            entries.push({
                name: dirent.name,
                isDirectory: dirent.isDirectory(),
                size: s.size,
                mtimeMs: s.mtimeMs,
            });
        }
        entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
        return {
            entries,
            truncated: dirents.length > MAX_LIST_ENTRIES,
        };
    }

    async listStackDataDir(stackName: string, subPath: unknown): Promise<{ entries: StackDataEntry[]; truncated: boolean }> {
        const root = this.stackRoot(stackName);
        const dir = await resolveSafe(root, typeof subPath === "string" ? subPath : "");
        const stat = await fsAsync.lstat(dir).catch(() => null);
        if (!stat) {
            throw new FileApiError("notFound", "Does not exist");
        }
        if (!stat.isDirectory()) {
            throw new FileApiError("notDirectory", "Not a directory");
        }
        const dirents = await fsAsync.readdir(dir, { withFileTypes: true });
        const entries: StackDataEntry[] = [];
        const isRoot = dir === root;
        for (const dirent of dirents.slice(0, MAX_DATA_LIST_ENTRIES)) {
            if (isRoot && isGeneratedLogRotationFile(dirent.name)) {
                continue;
            }
            const entryPath = path.join(dir, dirent.name);
            const st = await fsAsync.lstat(entryPath).catch(() => null);
            if (!st) {
                entries.push({ name: dirent.name, type: "other", size: 0 });
            } else if (st.isSymbolicLink()) {
                entries.push({ name: dirent.name, type: "symlink", size: 0 });
            } else if (st.isDirectory()) {
                entries.push({ name: dirent.name, type: "directory", size: 0 });
            } else if (st.isFile()) {
                entries.push({ name: dirent.name, type: "file", size: st.size });
            } else {
                entries.push({ name: dirent.name, type: "other", size: 0 });
            }
        }
        entries.sort((a, b) => {
            const aDir = a.type === "directory" ? 0 : 1;
            const bDir = b.type === "directory" ? 0 : 1;
            return aDir === bDir ? a.name.localeCompare(b.name) : aDir - bDir;
        });
        return {
            entries,
            truncated: dirents.length > MAX_DATA_LIST_ENTRIES,
        };
    }

    async readStackDataChunk(
        stackName: string,
        relPath: unknown,
        offset: unknown,
        length: unknown,
    ): Promise<{ data: Buffer; size: number }> {
        const root = this.stackRoot(stackName);
        if (isGeneratedStackRootFile(String(relPath ?? ""))) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const file = await resolveSafe(root, String(relPath ?? ""));
        const stat = await fsAsync.lstat(file).catch(() => null);
        if (!stat) {
            throw new FileApiError("notFound", "Does not exist");
        }
        if (!stat.isFile()) {
            throw new FileApiError("notFile", "Not a regular file");
        }
        if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > stat.size) {
            throw new FileApiError("invalidOffset", "Invalid data chunk offset");
        }
        if (typeof length !== "number" || !Number.isInteger(length) || length <= 0 || length > MAX_DATA_CHUNK_BYTES) {
            throw new FileApiError("invalidLength", "Invalid data chunk length");
        }
        const handle = await fsAsync.open(file, "r");
        try {
            const buf = Buffer.alloc(Math.min(length, stat.size - offset));
            const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
            return { data: buf.subarray(0, bytesRead), size: stat.size };
        } finally {
            await handle.close();
        }
    }

    async writeStackDataChunk(stackName: string, relPath: unknown, offset: unknown, data: unknown): Promise<{ size: number }> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        if (isGeneratedStackRootFile(typeof relPath === "string" ? relPath : "")) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        if (typeof relPath !== "string" || relPath === "" || relPath.endsWith("/") || relPath.includes("\0")) {
            throw new FileApiError("invalidName", "Invalid file path");
        }
        const target = await resolveSafe(root, relPath);
        if (target === root) {
            throw new FileApiError("invalidName", "Invalid file path");
        }
        if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
            throw new FileApiError("invalidOffset", "Invalid data chunk offset");
        }
        if (!(data instanceof Uint8Array)) {
            throw new FileApiError("invalidContent", "Chunk data must be bytes");
        }
        if (data.length > MAX_DATA_CHUNK_BYTES) {
            throw new FileApiError("tooLarge", "Chunk exceeds the " + Math.floor(MAX_DATA_CHUNK_BYTES / 1024) + " KiB limit");
        }
        await fsAsync.mkdir(path.dirname(target), { recursive: true });
        const file = await resolveSafe(root, relPath);
        if (file === root) {
            throw new FileApiError("invalidName", "Invalid file path");
        }
        if (offset === 0) {
            let handle;
            try {
                handle = await fsAsync.open(file, "wx");
            } catch (err) {
                const e = err as NodeJS.ErrnoException;
                if (e?.code === "EEXIST") {
                    throw new FileApiError("exists", "Stack data file already exists");
                }
                throw err;
            }
            try {
                await handle.write(data, 0, data.length, 0);
            } finally {
                await handle.close();
            }
            return { size: data.length };
        }
        let handle;
        try {
            handle = await fsAsync.open(file, "r+");
        } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e?.code === "ENOENT") {
                throw new FileApiError("notFound", "Does not exist");
            }
            throw err;
        }
        try {
            const st = await handle.stat();
            if (!st.isFile()) {
                throw new FileApiError("notFile", "Not a regular file");
            }
            if (st.size !== offset) {
                throw new FileApiError("invalidOffset", "Unexpected data chunk offset");
            }
            await handle.write(data, 0, data.length, offset);
        } finally {
            await handle.close();
        }
        return { size: offset + data.length };
    }

    async ensureStackDataDir(stackName: string, relPath: unknown): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        if (typeof relPath !== "string" || relPath === "" || relPath.includes("\0")) {
            throw new FileApiError("invalidName", "Invalid folder path");
        }
        const target = await resolveSafe(root, relPath);
        if (target === root) {
            return;
        }
        try {
            await fsAsync.mkdir(target, { recursive: true });
        } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e?.code !== "EEXIST" && e?.code !== "ENOTDIR") {
                throw err;
            }
        }
        const dir = await resolveSafe(root, relPath);
        const stat = await fsAsync.lstat(dir).catch(() => null);
        if (!stat || !stat.isDirectory()) {
            throw new FileApiError("notDirectory", "Not a directory");
        }
    }

    async read(stackName: string, relPath: unknown): Promise<{ content: string; size: number; mtimeMs: number }> {
        const root = this.stackRoot(stackName);
        if (isGeneratedStackRootFile(String(relPath ?? ""))) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const file = await resolveSafe(root, String(relPath ?? ""));
        const stat = await fsAsync.stat(file);
        if (!stat.isFile()) {
            throw new FileApiError("notFile", "Not a regular file");
        }
        if (stat.size > MAX_READ_BYTES) {
            throw new FileApiError("tooLarge", "File exceeds the " + Math.floor(MAX_READ_BYTES / 1024) + " KiB viewer limit");
        }
        const buf = await fsAsync.readFile(file);
        if (buf.includes(0)) {
            throw new FileApiError("binary", "Binary files cannot be edited here");
        }
        return {
            content: buf.toString("utf-8"),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    }

    async write(
        stackName: string,
        relPath: unknown,
        content: unknown,
        expectedMtimeMs: unknown,
        actor: FileActor,
    ): Promise<{ mtimeMs: number; size: number; canonical: boolean }> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        const rel = String(relPath ?? "");
        if (isGeneratedStackRootFile(rel)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const file = await resolveSafe(root, rel);
        if (typeof content !== "string") {
            throw new FileApiError("invalidContent", "Content must be text");
        }
        if (Buffer.byteLength(content, "utf-8") > MAX_WRITE_BYTES) {
            throw new FileApiError("tooLarge", "Content exceeds the " + Math.floor(MAX_WRITE_BYTES / 1024) + " KiB editor limit");
        }
        const dir = path.dirname(file);
        await fsAsync.mkdir(dir, { recursive: true });
        const current = await fsAsync.stat(file).catch(() => null);
        if (current && typeof expectedMtimeMs === "number" && Math.abs(current.mtimeMs - expectedMtimeMs) > 1) {
            throw new FileApiError("conflict", "The file changed on disk since it was opened");
        }

        const canonical = this.stackService.validateCanonicalWrite(stackName, rel, content);
        const tmp = file + ".dockge-tmp-" + Date.now();
        await fsAsync.writeFile(tmp, content, "utf-8");
        await fsAsync.rename(tmp, file);
        const after = await fsAsync.stat(file);
        log.info("file", `Stack file written by user ${actor.userId}: ${stackName}/${rel}`);
        return {
            mtimeMs: after.mtimeMs,
            size: after.size,
            canonical,
        };
    }

    async create(stackName: string, relPath: unknown, actor: FileActor): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        const rel = String(relPath ?? "");
        if (rel === "" || rel.endsWith("/")) {
            throw new FileApiError("invalidName", "Missing file name");
        }
        if (isGeneratedStackRootFile(rel)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const file = await resolveSafe(root, rel);
        if (isReservedStackRootName(rel)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        await fsAsync.mkdir(path.dirname(file), { recursive: true });
        try {
            // "wx" makes the exists-check and the touch atomic.
            await fsAsync.writeFile(file, "", { flag: "wx" });
        } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e?.code === "EEXIST") {
                throw new FileApiError("exists", "A file with this name already exists");
            }
            throw err;
        }
        log.info("file", `Stack file created by user ${actor.userId}: ${stackName}/${rel}`);
    }

    async rename(stackName: string, fromRel: unknown, toRel: unknown, actor: FileActor): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        const from = String(fromRel ?? "");
        const to = String(toRel ?? "");
        if (isGeneratedStackRootFile(from) || isGeneratedStackRootFile(to)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        if (from === "" || to === "" || to.endsWith("/") || to.includes("..")) {
            throw new FileApiError("invalidName", "Missing or invalid file name");
        }
        if (isReservedStackRootName(from) || isReservedStackRootName(to)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const src = await resolveSafe(root, from);
        const dst = await resolveSafe(root, to);
        if (!(await fsAsync.lstat(src).catch(() => null))) {
            throw new FileApiError("notFound", "Source does not exist");
        }
        if (await fsAsync.lstat(dst).catch(() => null)) {
            throw new FileApiError("exists", "Target already exists");
        }
        await fsAsync.rename(src, dst);
        log.info("file", `Stack entry renamed by user ${actor.userId}: ${stackName}/${from} -> ${to}`);
    }

    async delete(stackName: string, relPath: unknown, actor: FileActor): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "modified");
        const rel = String(relPath ?? "");
        if (rel === "") {
            throw new FileApiError("invalidName", "Missing path");
        }
        if (isGeneratedStackRootFile(rel)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        if (isReservedStackRootName(rel)) {
            throw new FileApiError("reservedName", "Reserved stack file");
        }
        const target = await resolveSafe(root, rel);
        const stat = await fsAsync.lstat(target).catch(() => null);
        if (!stat) {
            throw new FileApiError("notFound", "Does not exist");
        }
        if (stat.isDirectory()) {
            // rmdir refuses non-empty folders: no recursive deletes
            // through the explorer, by design.
            try {
                await fsAsync.rmdir(target);
            } catch (err) {
                const e = err as NodeJS.ErrnoException;
                if (e?.code === "ENOTEMPTY" || e?.code === "ENOTDIR") {
                    throw new FileApiError("notEmpty", "Folder is not empty");
                }
                throw err;
            }
        } else {
            await fsAsync.unlink(target);
        }
        log.info("file", `Stack entry deleted by user ${actor.userId}: ${stackName}/${rel}`);
    }

    /**
     * Create a new stack directory from a text file map in one operation.
     * Used by cross-node stack moves: the directory is created exclusively and
     * removed again if any validation or write fails, so a failed import never
     * leaves a half-written stack behind.
     */
    async importStack(stackName: string, files: unknown, actor: FileActor): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackNameNotReserved(stackName);
        if (typeof files !== "object" || files === null || Array.isArray(files)) {
            throw new FileApiError("invalidPayload", "Files must be an object");
        }
        const entries = Object.entries(files as Record<string, unknown>);
        if (entries.length === 0) {
            throw new FileApiError("invalidPayload", "No files to import");
        }
        if (entries.length > MAX_IMPORT_FILES) {
            throw new FileApiError("tooLarge", "Too many files to import (limit " + MAX_IMPORT_FILES + ")");
        }
        const prepared: Array<{ rel: string; content: string }> = [];
        let totalBytes = 0;
        let hasCompose = false;
        for (const [rel, raw] of entries) {
            if (typeof raw !== "string") {
                throw new FileApiError("invalidContent", "File content must be text");
            }
            if (!rel || rel.endsWith("/") || rel.includes("\0")) {
                throw new FileApiError("invalidName", "Invalid file path");
            }
            if (isGeneratedStackRootFile(rel)) {
                throw new FileApiError("reservedName", "Reserved stack file");
            }
            const target = resolveInsideStack(root, rel);
            if (target === root) {
                throw new FileApiError("invalidName", "Invalid file path");
            }
            const bytes = Buffer.byteLength(raw, "utf8");
            if (bytes > MAX_WRITE_BYTES) {
                throw new FileApiError("tooLarge", "File exceeds the import limit");
            }
            totalBytes += bytes;
            if (totalBytes > MAX_IMPORT_BYTES) {
                throw new FileApiError("tooLarge", "Stack exceeds the import size limit");
            }
            if (isCanonicalComposeFile(rel)) {
                hasCompose = true;
            }
            if (isCanonicalRootFile(rel)) {
                this.stackService.validateCanonicalWrite(stackName, rel, raw);
            }
            prepared.push({ rel, content: raw });
        }
        if (!hasCompose) {
            throw new FileApiError("invalidPayload", "A compose file is required");
        }
        try {
            await fsAsync.mkdir(root);
        } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e?.code === "EEXIST") {
                throw new FileApiError("exists", "Stack already exists");
            }
            throw err;
        }
        try {
            for (const { rel, content } of prepared) {
                const file = await resolveSafe(root, rel);
                await fsAsync.mkdir(path.dirname(file), { recursive: true });
                await fsAsync.writeFile(file, content, "utf-8");
            }
            const importedBy = actor.userId == null ? "system" : "user " + actor.userId;
            log.info("file", `Stack imported by ${importedBy}: ${stackName}`);
        } catch (error) {
            await fsAsync.rm(root, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
    }

    /** Remove a stack directory without running Docker (used to roll back an import). */
    async removeStackDir(stackName: string): Promise<void> {
        const root = this.stackRoot(stackName);
        assertStackMutable(root, "deleted");
        await fsAsync.rm(root, { recursive: true, force: true });
    }

    /** Map an error to the file API ack shape's first code choice. */
    static errorCode(error: unknown): string {
        const e = error as { code?: string };
        return e?.code ?? (error instanceof ValidationError ? "validation" : "error");
    }
}
