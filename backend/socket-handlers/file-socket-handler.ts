import { SocketHandler } from "../socket-handler.js";
import { DockgeServer } from "../dockge-server";
import { checkLogin, DockgeSocket, ValidationError } from "../util-server";
import { promises as fsAsync } from "fs";
import path from "path";
import { Stack } from "../stack";
import { log } from "../log";

/**
 * File APIs for the stack explorer (P6). Everything is confined to
 * <stacksDir>/<stackName>; traversal, absolute paths, oversized files and
 * binary content are refused with a machine-readable code so the frontend
 * can translate instead of surfacing raw backend prose.
 */

const MAX_READ_BYTES = 256 * 1024;
// Must stay under socket.io's default maxHttpBufferSize (1,000,000 bytes):
// above that the transport kills the connection before the app can politely
// reject with code=tooLarge (proved by extra/e2e-file-api.ts).
const MAX_WRITE_BYTES = 768 * 1024;
const MAX_LIST_ENTRIES = 500;

// No leading dot: keeps ".", ".." and hidden junk out of the API surface.
const STACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface FileEntry {
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
}

class FileApiError extends Error {
    code: string;
    constructor(code : string, message : string) {
        super(message);
        this.code = code;
    }
}

/** Resolve rel under root, refusing anything that escapes it. */
export function resolveInsideStack(root : string, rel : string) : string {
    if (path.isAbsolute(rel)) {
        throw new FileApiError("absolutePath", "Path must be relative to the stack directory");
    }
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) {
        throw new FileApiError("traversal", "Path escapes the stack directory");
    }
    return target;
}

const CANONICAL_COMPOSE_NAMES = new Set([ "compose.yaml", "docker-compose.yml" ]);

/** Root files that carry stack identity: explorer must never create,
 *  rename or delete them (write remains the save path). */
const RESERVED_ROOT_NAMES = new Set([ "compose.yaml", "docker-compose.yml", ".env" ]);

/**
 * A canonical file written through the explorer IS a stack save: Dockge's
 * source of truth for compose/env text is disk (Stack getters read it).
 * Validate before touching the filesystem - Stack.validate runs the same
 * checks saveStack does, with the untouched counterpart read from disk -
 * and report whether callers should refresh the stack list afterwards.
 */
function validateCanonicalWrite(server : DockgeServer, stackName : string, rel : string, content : string) : boolean {
    if (rel.includes("/")) {
        return false;
    }
    const isCompose = CANONICAL_COMPOSE_NAMES.has(rel);
    const isEnv = rel === ".env";
    if (!isCompose && !isEnv) {
        return false;
    }
    const stack = new Stack(server, stackName, isCompose ? content : undefined, isEnv ? content : undefined, false);
    stack.validate();
    return true;
}

/**
 * Lexical resolve plus symlink containment. Walks to the nearest existing
 * ancestor and realpath-checks it, so "escape -> /etc" style symlinks and
 * not-yet-created paths under an escaping parent are both refused.
 */
export async function resolveSafe(root : string, rel : string) : Promise<string> {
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

export class FileSocketHandler extends SocketHandler {
    create(socket : DockgeSocket, server : DockgeServer) {

        const stackRoot = (stackName : string) : string => {
            if (typeof stackName !== "string" || !STACK_NAME_RE.test(stackName)) {
                throw new FileApiError("invalidStackName", "Invalid stack name");
            }
            return path.join(server.stacksDir, stackName);
        };

        const fail = (callback : unknown, err : unknown) => {
            const e = err as { code ?: string; message ?: string };
            const payload = {
                ok: false,
                code: e?.code ?? (e instanceof ValidationError ? "validation" : "error"),
                message: String(e?.message ?? e),
            };
            if (typeof callback === "function") {
                callback(payload);
            } else {
                log.error("file", "Unacked file API failure: " + payload.message);
            }
        };

        socket.on("listStackDir", async (stackName : string, subPath : string, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
                const dir = await resolveSafe(root, typeof subPath === "string" ? subPath : "");
                const stat = await fsAsync.stat(dir);
                if (!stat.isDirectory()) {
                    throw new FileApiError("notDirectory", "Not a directory");
                }
                const dirents = await fsAsync.readdir(dir, { withFileTypes: true });
                const entries : FileEntry[] = [];
                for (const dirent of dirents.slice(0, MAX_LIST_ENTRIES)) {
                    let s = { size: 0,
                        mtimeMs: 0 };
                    try {
                        const st = await fsAsync.stat(path.join(dir, dirent.name));
                        s = { size: st.size,
                            mtimeMs: st.mtimeMs };
                    } catch {
                        // broken symlink or race: still surface the name
                    }
                    entries.push({ name: dirent.name,
                        isDirectory: dirent.isDirectory(),
                        size: s.size,
                        mtimeMs: s.mtimeMs });
                }
                entries.sort((a, b) => a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : (a.isDirectory ? -1 : 1));
                callback({ ok: true,
                    entries,
                    truncated: dirents.length > MAX_LIST_ENTRIES });
            } catch (err) {
                fail(callback, err);
            }
        });

        socket.on("readStackFile", async (stackName : string, relPath : string, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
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
                callback({ ok: true,
                    content: buf.toString("utf-8"),
                    size: stat.size,
                    mtimeMs: stat.mtimeMs });
            } catch (err) {
                fail(callback, err);
            }
        });

        socket.on("writeStackFile", async (stackName : string, relPath : string, content : unknown, expectedMtimeMs : unknown, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
                const file = await resolveSafe(root, String(relPath ?? ""));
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
                const canonical = validateCanonicalWrite(server, stackName, String(relPath ?? ""), content);
                const tmp = file + ".dockge-tmp-" + Date.now();
                await fsAsync.writeFile(tmp, content, "utf-8");
                await fsAsync.rename(tmp, file);
                const after = await fsAsync.stat(file);
                if (canonical) {
                    // Same notification saveStack emits, so dashboards refresh now.
                    server.sendStackList();
                }
                log.info("file", `Stack file written by user ${socket.userID}: ${stackName}/${relPath}`);
                callback({ ok: true,
                    mtimeMs: after.mtimeMs,
                    size: after.size });
            } catch (err) {
                fail(callback, err);
            }
        });

        socket.on("createStackFile", async (stackName : string, relPath : unknown, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
                const rel = String(relPath ?? "");
                if (rel === "" || rel.endsWith("/")) {
                    throw new FileApiError("invalidName", "Missing file name");
                }
                const file = await resolveSafe(root, rel);
                if (!rel.includes("/") && RESERVED_ROOT_NAMES.has(rel)) {
                    throw new FileApiError("reservedName", "Reserved stack file");
                }
                await fsAsync.mkdir(path.dirname(file), { recursive: true });
                // "wx" makes the exists-check and the touch atomic.
                await fsAsync.writeFile(file, "", { flag: "wx" });
                log.info("file", `Stack file created by user ${socket.userID}: ${stackName}/${rel}`);
                callback({ ok: true });
            } catch (err) {
                const e = err as NodeJS.ErrnoException;
                if (e?.code === "EEXIST") {
                    fail(callback, new FileApiError("exists", "A file with this name already exists"));
                } else {
                    fail(callback, err);
                }
            }
        });

        socket.on("renameStackFile", async (stackName : string, fromRel : unknown, toRel : unknown, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
                const from = String(fromRel ?? "");
                const to = String(toRel ?? "");
                if (from === "" || to === "" || to.endsWith("/") || to.includes("..")) {
                    throw new FileApiError("invalidName", "Missing or invalid file name");
                }
                if ((! from.includes("/") && RESERVED_ROOT_NAMES.has(from)) || (! to.includes("/") && RESERVED_ROOT_NAMES.has(to))) {
                    throw new FileApiError("reservedName", "Reserved stack file");
                }
                const src = await resolveSafe(root, from);
                const dst = await resolveSafe(root, to);
                if (! await fsAsync.lstat(src).catch(() => null)) {
                    throw new FileApiError("notFound", "Source does not exist");
                }
                if (await fsAsync.lstat(dst).catch(() => null)) {
                    throw new FileApiError("exists", "Target already exists");
                }
                await fsAsync.rename(src, dst);
                log.info("file", `Stack entry renamed by user ${socket.userID}: ${stackName}/${from} -> ${to}`);
                callback({ ok: true });
            } catch (err) {
                fail(callback, err);
            }
        });

        socket.on("deleteStackFile", async (stackName : string, relPath : unknown, callback) => {
            try {
                checkLogin(socket);
                const root = stackRoot(stackName);
                const rel = String(relPath ?? "");
                if (rel === "") {
                    throw new FileApiError("invalidName", "Missing path");
                }
                if (!rel.includes("/") && RESERVED_ROOT_NAMES.has(rel)) {
                    throw new FileApiError("reservedName", "Reserved stack file");
                }
                const target = await resolveSafe(root, rel);
                const stat = await fsAsync.lstat(target).catch(() => null);
                if (! stat) {
                    throw new FileApiError("notFound", "Does not exist");
                }
                if (stat.isDirectory()) {
                    // rmdir refuses non-empty folders: no recursive deletes
                    // through the explorer, by design.
                    await fsAsync.rmdir(target);
                } else {
                    await fsAsync.unlink(target);
                }
                log.info("file", `Stack entry deleted by user ${socket.userID}: ${stackName}/${rel}`);
                callback({ ok: true });
            } catch (err) {
                const e = err as NodeJS.ErrnoException;
                if (e?.code === "ENOTEMPTY" || e?.code === "ENOTDIR") {
                    fail(callback, new FileApiError("notEmpty", "Folder is not empty"));
                } else {
                    fail(callback, err);
                }
            }
        });
    }
}
