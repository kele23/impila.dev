import { promises as fsAsync } from "node:fs";
import * as path from "node:path";
import { log } from "../log";
import { ValidationError } from "../util";
import { isReservedStackRootName } from "../../common/stack-file-policy";
import type { StackService } from "./stacks";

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

// No leading dot: keeps ".", ".." and hidden junk out of the API surface.
export const STACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface FileEntry {
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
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
    userId?: number;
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
        for (const dirent of dirents.slice(0, MAX_LIST_ENTRIES)) {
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

    async read(stackName: string, relPath: unknown): Promise<{ content: string; size: number; mtimeMs: number }> {
        const root = this.stackRoot(stackName);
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
        const rel = String(relPath ?? "");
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
        const rel = String(relPath ?? "");
        if (rel === "" || rel.endsWith("/")) {
            throw new FileApiError("invalidName", "Missing file name");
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
        const from = String(fromRel ?? "");
        const to = String(toRel ?? "");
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
        const rel = String(relPath ?? "");
        if (rel === "") {
            throw new FileApiError("invalidName", "Missing path");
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

    /** Map an error to the file API ack shape's first code choice. */
    static errorCode(error: unknown): string {
        const e = error as { code?: string };
        return e?.code ?? (error instanceof ValidationError ? "validation" : "error");
    }
}
