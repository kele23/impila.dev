import { constants as fsConstants, promises as fsAsync } from "node:fs";
import type { Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import * as path from "node:path";
import {
    SNAPSHOT_CHUNK_BYTES,
    SNAPSHOT_ID_RE,
    SNAPSHOT_MANIFEST_FILE,
    SNAPSHOT_MAX_MANIFEST_BYTES,
    SnapshotError,
    summarizeSnapshotManifest,
    validateOwnerNodeId,
    validateSnapshotId,
    validateSnapshotManifest,
    validateSnapshotPartRelPath,
    validateSnapshotStackName,
    type SnapshotManifest,
    type SnapshotSummary,
} from "./snapshot-types";

/**
 * Pure filesystem backup store: <root>/<ownerNodeId>/<stackName>/<snapshotId>/...
 *
 * Every path is built from validated owner ids, stack names, snapshot ids and
 * part paths, and every existing component is checked with lstat so symlinks
 * can never redirect a read, write or delete outside the snapshot directory.
 */

export const SNAPSHOT_STORE_MIN_FREE_BYTES = 16 * 1024 * 1024;

const STORE_DIR_MODE = 0o700;
const STORE_FILE_MODE = 0o600;

export interface SnapshotStoreInfo {
    freeBytes: number;
    totalBytes: number;
}

function checkRootArgument(root: unknown): string {
    if (typeof root !== "string" || root.length === 0 || root.includes("\0")) {
        throw new SnapshotError("Invalid snapshot store root");
    }
    return path.resolve(root);
}

async function lstatOrNull(target: string): Promise<Stats | null> {
    try {
        return await fsAsync.lstat(target);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return null;
        }
        throw error;
    }
}

/** Make sure the store root exists and return its canonical path. */
async function ensureStoreRoot(root: string): Promise<string> {
    const absRoot = checkRootArgument(root);
    const existing = await lstatOrNull(absRoot);
    if (existing) {
        if (existing.isSymbolicLink()) {
            const target = await fsAsync.stat(absRoot).catch(() => null);
            if (!target || !target.isDirectory()) {
                throw new SnapshotError("Snapshot store root is not a directory");
            }
        } else if (!existing.isDirectory()) {
            throw new SnapshotError("Snapshot store root is not a directory");
        }
    } else {
        await fsAsync.mkdir(absRoot, { recursive: true, mode: STORE_DIR_MODE });
    }
    return fsAsync.realpath(absRoot);
}

/** Resolve an existing store root without creating it. */
async function resolveStoreRoot(root: string): Promise<string | null> {
    const absRoot = checkRootArgument(root);
    try {
        return await fsAsync.realpath(absRoot);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
            return null;
        }
        throw error;
    }
}

/** Create an owner or stack directory entry with private permissions, refusing symlinks. */
async function ensureOwnedDir(parent: string, name: string, label: string): Promise<string> {
    const target = path.join(parent, name);
    let stat = await lstatOrNull(target);
    if (stat) {
        if (stat.isSymbolicLink()) {
            throw new SnapshotError(label + " is a symlink");
        }
        if (!stat.isDirectory()) {
            throw new SnapshotError(label + " is not a directory");
        }
        return target;
    }
    try {
        await fsAsync.mkdir(target, { mode: STORE_DIR_MODE });
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
            throw error;
        }
    }
    stat = await fsAsync.lstat(target);
    if (stat.isSymbolicLink()) {
        throw new SnapshotError(label + " is a symlink");
    }
    if (!stat.isDirectory()) {
        throw new SnapshotError(label + " is not a directory");
    }
    return target;
}

interface SnapshotLocation {
    realRoot: string;
    ownerDir: string;
    stackDir: string;
    snapshotDir: string;
}

/** Resolve an existing snapshot directory, refusing symlinked components. */
async function locateSnapshot(
    root: string,
    owner: string,
    stackName: string,
    snapshotId: string,
    missing: "ignore" | "throw",
): Promise<SnapshotLocation | null> {
    const realRoot = await resolveStoreRoot(root);
    if (!realRoot) {
        if (missing === "throw") {
            throw new SnapshotError("Snapshot does not exist");
        }
        return null;
    }
    const rootStat = await lstatOrNull(realRoot);
    if (!rootStat || !rootStat.isDirectory()) {
        if (missing === "throw") {
            throw new SnapshotError("Snapshot does not exist");
        }
        return null;
    }
    const ownerDir = path.join(realRoot, owner);
    const ownerStat = await lstatOrNull(ownerDir);
    if (!ownerStat) {
        if (missing === "throw") {
            throw new SnapshotError("Snapshot does not exist");
        }
        return null;
    }
    if (ownerStat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot owner path is a symlink");
    }
    if (!ownerStat.isDirectory()) {
        throw new SnapshotError("Snapshot owner path is not a directory");
    }
    const stackDir = path.join(ownerDir, stackName);
    const stackStat = await lstatOrNull(stackDir);
    if (!stackStat) {
        if (missing === "throw") {
            throw new SnapshotError("Snapshot does not exist");
        }
        return null;
    }
    if (stackStat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot stack path is a symlink");
    }
    if (!stackStat.isDirectory()) {
        throw new SnapshotError("Snapshot stack path is not a directory");
    }
    const snapshotDir = path.join(stackDir, snapshotId);
    const snapshotStat = await lstatOrNull(snapshotDir);
    if (!snapshotStat) {
        if (missing === "throw") {
            throw new SnapshotError("Snapshot does not exist");
        }
        return null;
    }
    if (snapshotStat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot path is a symlink");
    }
    if (!snapshotStat.isDirectory()) {
        throw new SnapshotError("Snapshot path is not a directory");
    }
    return { realRoot, ownerDir, stackDir, snapshotDir };
}

async function requireSnapshotDir(root: string, ownerNodeId: unknown, stackName: unknown, snapshotId: unknown): Promise<SnapshotLocation> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const location = await locateSnapshot(root, owner, name, id, "throw");
    if (!location) {
        throw new SnapshotError("Snapshot does not exist");
    }
    return location;
}

async function assertStoreFreeSpace(realRoot: string): Promise<void> {
    const stats = await fsAsync.statfs(realRoot);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (freeBytes < SNAPSHOT_STORE_MIN_FREE_BYTES) {
        throw new SnapshotError("Not enough free space in the backup store");
    }
}

export async function getStoreInfo(root: string): Promise<SnapshotStoreInfo> {
    const realRoot = await ensureStoreRoot(root);
    const stats = await fsAsync.statfs(realRoot);
    return {
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
        totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
}

export async function beginSnapshot(root: string, ownerNodeId: unknown, stackName: unknown, snapshotId: unknown): Promise<void> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const realRoot = await ensureStoreRoot(root);
    const ownerDir = await ensureOwnedDir(realRoot, owner, "Snapshot owner directory");
    const stackDir = await ensureOwnedDir(ownerDir, name, "Snapshot stack directory");
    const snapshotDir = path.join(stackDir, id);
    const existing = await lstatOrNull(snapshotDir);
    if (existing) {
        if (existing.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path is a symlink");
        }
        throw new SnapshotError("Snapshot already exists");
    }
    try {
        await fsAsync.mkdir(snapshotDir, { mode: STORE_DIR_MODE });
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
            throw new SnapshotError("Snapshot already exists");
        }
        throw error;
    }
    const created = await fsAsync.lstat(snapshotDir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new SnapshotError("Snapshot path is not a directory");
    }
}

/** Create missing parent directories of a part inside the snapshot dir, never following symlinks. */
async function ensureSafePartParents(snapshotDir: string, relPath: string): Promise<string> {
    const segments = relPath.split("/");
    const fileName = segments[segments.length - 1];
    let current = snapshotDir;
    for (const segment of segments.slice(0, -1)) {
        const next = path.join(current, segment);
        let stat = await lstatOrNull(next);
        if (!stat) {
            try {
                await fsAsync.mkdir(next, { mode: STORE_DIR_MODE });
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
                    throw error;
                }
            }
            stat = await lstatOrNull(next);
        }
        if (!stat) {
            throw new SnapshotError("Snapshot path is not accessible");
        }
        if (stat.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path contains a symlink");
        }
        if (!stat.isDirectory()) {
            throw new SnapshotError("Snapshot path component is not a directory");
        }
        current = next;
    }
    return path.join(current, fileName);
}

/** Resolve an existing part file, refusing symlinks in every path component. */
async function requireSafePartFile(snapshotDir: string, relPath: string): Promise<string> {
    const segments = relPath.split("/");
    let current = snapshotDir;
    for (let index = 0; index < segments.length; index += 1) {
        current = path.join(current, segments[index]);
        const stat = await lstatOrNull(current);
        if (!stat) {
            throw new SnapshotError("Snapshot part does not exist");
        }
        if (stat.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path contains a symlink");
        }
        if (index < segments.length - 1) {
            if (!stat.isDirectory()) {
                throw new SnapshotError("Snapshot path component is not a directory");
            }
        } else if (!stat.isFile()) {
            throw new SnapshotError("Snapshot part is not a regular file");
        }
    }
    return current;
}

export async function writeSnapshotChunk(
    root: string,
    ownerNodeId: unknown,
    stackName: unknown,
    snapshotId: unknown,
    relPath: unknown,
    offset: unknown,
    data: Buffer,
): Promise<{ size: number }> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const rel = validateSnapshotPartRelPath(relPath);
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new SnapshotError("Invalid snapshot chunk offset");
    }
    if (!Buffer.isBuffer(data)) {
        throw new SnapshotError("Snapshot chunk data must be a Buffer");
    }
    if (data.length > SNAPSHOT_CHUNK_BYTES) {
        throw new SnapshotError("Snapshot chunk exceeds the maximum chunk size");
    }
    const { snapshotDir, realRoot } = await requireSnapshotDir(root, owner, name, id);
    const target = await ensureSafePartParents(snapshotDir, rel);
    let size: number;
    const existing = await lstatOrNull(target);
    if (existing) {
        if (existing.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path contains a symlink");
        }
        if (!existing.isFile()) {
            throw new SnapshotError("Snapshot part is not a regular file");
        }
        if (existing.size !== offset) {
            throw new SnapshotError("Unexpected snapshot chunk offset");
        }
        const handle = await fsAsync.open(target, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) {
                throw new SnapshotError("Snapshot part is not a regular file");
            }
            if (stat.size !== offset) {
                throw new SnapshotError("Unexpected snapshot chunk offset");
            }
            await handle.chmod(STORE_FILE_MODE);
            await handle.write(data, 0, data.length, offset);
        } finally {
            await handle.close();
        }
        size = offset + data.length;
    } else {
        if (offset !== 0) {
            throw new SnapshotError("Unexpected snapshot chunk offset");
        }
        const handle = await fsAsync
            .open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, STORE_FILE_MODE)
            .catch((error: unknown) => {
                if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
                    throw new SnapshotError("Snapshot part already exists");
                }
                throw error;
            });
        try {
            await handle.chmod(STORE_FILE_MODE);
            await handle.write(data, 0, data.length, 0);
        } finally {
            await handle.close();
        }
        size = data.length;
    }
    await assertStoreFreeSpace(realRoot);
    return { size };
}

async function hashFile(file: string, expectedSize: number, label: string): Promise<string> {
    const handle = await fsAsync.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
            throw new SnapshotError("Snapshot part is not a regular file");
        }
        if (stat.size !== expectedSize) {
            throw new SnapshotError("Snapshot part size mismatch: " + label);
        }
        const hash = createHash("sha256");
        const buffer = Buffer.alloc(1024 * 1024);
        let position = 0;
        while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (bytesRead === 0) {
                break;
            }
            hash.update(buffer.subarray(0, bytesRead));
            position += bytesRead;
            if (position > expectedSize) {
                throw new SnapshotError("Snapshot part size mismatch: " + label);
            }
        }
        if (position !== expectedSize) {
            throw new SnapshotError("Snapshot part size mismatch: " + label);
        }
        return hash.digest("hex");
    } finally {
        await handle.close();
    }
}

async function assertExpectedEntries(snapshotDir: string, expectedFiles: Set<string>, expectedDirs: Set<string>): Promise<void> {
    const walk = async (dir: string, prefix: string): Promise<void> => {
        const entries = await fsAsync.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            const rel = prefix ? prefix + "/" + entry.name : entry.name;
            const full = path.join(dir, entry.name);
            const stat = await fsAsync.lstat(full);
            if (stat.isSymbolicLink()) {
                throw new SnapshotError("Snapshot path contains a symlink: " + rel);
            }
            if (expectedFiles.has(rel)) {
                if (!stat.isFile()) {
                    throw new SnapshotError("Unexpected entry in snapshot: " + rel);
                }
                continue;
            }
            if (expectedDirs.has(rel)) {
                if (!stat.isDirectory()) {
                    throw new SnapshotError("Unexpected entry in snapshot: " + rel);
                }
                await walk(full, rel);
                continue;
            }
            throw new SnapshotError("Unexpected entry in snapshot: " + rel);
        }
    };
    await walk(snapshotDir, "");
}

export async function finalizeSnapshot(
    root: string,
    ownerNodeId: unknown,
    stackName: unknown,
    snapshotId: unknown,
    manifestValue: unknown,
): Promise<void> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const manifest = validateSnapshotManifest(manifestValue);
    if (manifest.nodeId !== owner || manifest.snapshotId !== id || manifest.stackName !== name) {
        throw new SnapshotError("Snapshot manifest does not match snapshot");
    }
    const { snapshotDir } = await requireSnapshotDir(root, owner, name, id);
    const manifestPath = path.join(snapshotDir, SNAPSHOT_MANIFEST_FILE);
    const existingManifest = await lstatOrNull(manifestPath);
    if (existingManifest) {
        if (existingManifest.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path contains a symlink");
        }
        if (!existingManifest.isFile()) {
            throw new SnapshotError("Snapshot manifest is not a regular file");
        }
        const existing = await readManifestFile(snapshotDir, owner, name, id);
        if (JSON.stringify(existing) === JSON.stringify(manifest)) {
            return;
        }
        throw new SnapshotError("Snapshot is already finalized");
    }
    const expectedFiles = new Set<string>();
    const expectedDirs = new Set<string>();
    for (const part of manifest.parts) {
        expectedFiles.add(part.path);
        const segments = part.path.split("/");
        for (let index = 1; index < segments.length; index += 1) {
            expectedDirs.add(segments.slice(0, index).join("/"));
        }
    }
    for (const part of manifest.parts) {
        const file = await requireSafePartFile(snapshotDir, part.path);
        const digest = await hashFile(file, part.size, part.path);
        if (digest !== part.sha256) {
            throw new SnapshotError("Snapshot part checksum mismatch: " + part.path);
        }
    }
    await assertExpectedEntries(snapshotDir, expectedFiles, expectedDirs);
    const tempPath = path.join(snapshotDir, ".manifest-" + randomBytes(8).toString("hex") + ".tmp");
    let renamed = false;
    try {
        const handle = await fsAsync.open(
            tempPath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
            STORE_FILE_MODE,
        );
        try {
            await handle.writeFile(JSON.stringify(manifest), "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        const raced = await lstatOrNull(manifestPath);
        if (raced) {
            throw new SnapshotError("Snapshot manifest already exists");
        }
        await fsAsync.rename(tempPath, manifestPath);
        renamed = true;
    } finally {
        if (!renamed) {
            await fsAsync.unlink(tempPath).catch(() => undefined);
        }
    }
}

export async function abortSnapshot(root: string, ownerNodeId: unknown, stackName: unknown, snapshotId: unknown): Promise<void> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const location = await locateSnapshot(root, owner, name, id, "ignore");
    if (!location) {
        return;
    }
    const manifestPath = path.join(location.snapshotDir, SNAPSHOT_MANIFEST_FILE);
    const manifestStat = await lstatOrNull(manifestPath);
    if (manifestStat) {
        if (manifestStat.isSymbolicLink()) {
            throw new SnapshotError("Snapshot path contains a symlink");
        }
        if (!manifestStat.isFile()) {
            throw new SnapshotError("Snapshot manifest is not a regular file");
        }
        await readManifestFile(location.snapshotDir, owner, name, id);
        return;
    }
    try {
        await fsAsync.rm(location.snapshotDir, { recursive: true, force: false });
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw error;
        }
    }
}

export async function deleteSnapshot(root: string, ownerNodeId: unknown, stackName: unknown, snapshotId: unknown): Promise<void> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const location = await locateSnapshot(root, owner, name, id, "throw");
    if (!location) {
        return;
    }
    try {
        await fsAsync.rm(location.snapshotDir, { recursive: true, force: false });
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            throw new SnapshotError("Snapshot does not exist");
        }
        throw error;
    }
}

async function readManifestFile(
    snapshotDir: string,
    ownerNodeId: string,
    stackName: string,
    snapshotId: string,
): Promise<SnapshotManifest> {
    const manifestPath = path.join(snapshotDir, SNAPSHOT_MANIFEST_FILE);
    const stat = await lstatOrNull(manifestPath);
    if (!stat) {
        throw new SnapshotError("Snapshot manifest not found");
    }
    if (stat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot path contains a symlink");
    }
    if (!stat.isFile()) {
        throw new SnapshotError("Snapshot manifest is not a regular file");
    }
    if (stat.size > SNAPSHOT_MAX_MANIFEST_BYTES) {
        throw new SnapshotError("Snapshot manifest is too large");
    }
    const handle = await fsAsync.open(manifestPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    let text: string;
    try {
        const openedStat = await handle.stat();
        if (!openedStat.isFile()) {
            throw new SnapshotError("Snapshot manifest is not a regular file");
        }
        if (openedStat.size > SNAPSHOT_MAX_MANIFEST_BYTES) {
            throw new SnapshotError("Snapshot manifest is too large");
        }
        const chunks: Buffer[] = [];
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        let position = 0;
        while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (bytesRead === 0) {
                break;
            }
            total += bytesRead;
            if (total > SNAPSHOT_MAX_MANIFEST_BYTES) {
                throw new SnapshotError("Snapshot manifest is too large");
            }
            chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
            position += bytesRead;
        }
        text = Buffer.concat(chunks).toString("utf8");
    } finally {
        await handle.close();
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new SnapshotError("Invalid snapshot manifest: invalid JSON");
    }
    const manifest = validateSnapshotManifest(parsed);
    if (manifest.nodeId !== ownerNodeId || manifest.snapshotId !== snapshotId || manifest.stackName !== stackName) {
        throw new SnapshotError("Snapshot manifest does not match snapshot");
    }
    return manifest;
}

export async function readSnapshotManifest(
    root: string,
    ownerNodeId: unknown,
    stackName: unknown,
    snapshotId: unknown,
): Promise<SnapshotManifest> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const { snapshotDir } = await requireSnapshotDir(root, owner, name, id);
    return readManifestFile(snapshotDir, owner, name, id);
}

export async function listSnapshots(root: string, ownerNodeId: unknown, stackName: unknown): Promise<SnapshotSummary[]> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const realRoot = await resolveStoreRoot(root);
    if (!realRoot) {
        return [];
    }
    const rootStat = await lstatOrNull(realRoot);
    if (!rootStat || !rootStat.isDirectory()) {
        return [];
    }
    const ownerDir = path.join(realRoot, owner);
    const ownerStat = await lstatOrNull(ownerDir);
    if (!ownerStat) {
        return [];
    }
    if (ownerStat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot owner path is a symlink");
    }
    if (!ownerStat.isDirectory()) {
        throw new SnapshotError("Snapshot owner path is not a directory");
    }
    const stackDir = path.join(ownerDir, name);
    const stackStat = await lstatOrNull(stackDir);
    if (!stackStat) {
        return [];
    }
    if (stackStat.isSymbolicLink()) {
        throw new SnapshotError("Snapshot stack path is a symlink");
    }
    if (!stackStat.isDirectory()) {
        throw new SnapshotError("Snapshot stack path is not a directory");
    }
    const entries = await fsAsync.readdir(stackDir, { withFileTypes: true });
    const snapshots: SnapshotSummary[] = [];
    for (const entry of entries) {
        if (!SNAPSHOT_ID_RE.test(entry.name)) {
            continue;
        }
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
            continue;
        }
        try {
            const manifest = await readSnapshotManifest(realRoot, owner, name, entry.name);
            if (manifest.nodeId !== owner) {
                continue;
            }
            snapshots.push(summarizeSnapshotManifest(manifest));
        } catch {
            // Incomplete or invalid snapshot entries are skipped.
        }
    }
    snapshots.sort((left, right) => {
        const diff = Date.parse(right.createdAt) - Date.parse(left.createdAt);
        if (diff !== 0) {
            return diff;
        }
        return right.snapshotId.localeCompare(left.snapshotId);
    });
    return snapshots;
}

export async function readSnapshotChunk(
    root: string,
    ownerNodeId: unknown,
    stackName: unknown,
    snapshotId: unknown,
    relPath: unknown,
    offset: unknown,
    length: unknown,
): Promise<{ data: Buffer; size: number }> {
    const owner = validateOwnerNodeId(ownerNodeId);
    const name = validateSnapshotStackName(stackName);
    const id = validateSnapshotId(snapshotId);
    const rel = validateSnapshotPartRelPath(relPath);
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        throw new SnapshotError("Invalid snapshot chunk offset");
    }
    if (typeof length !== "number" || !Number.isInteger(length) || length <= 0 || length > SNAPSHOT_CHUNK_BYTES) {
        throw new SnapshotError("Invalid snapshot chunk length");
    }
    const { snapshotDir } = await requireSnapshotDir(root, owner, name, id);
    const file = await requireSafePartFile(snapshotDir, rel);
    const handle = await fsAsync.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
            throw new SnapshotError("Snapshot part is not a regular file");
        }
        if (offset > stat.size) {
            throw new SnapshotError("Invalid snapshot chunk offset");
        }
        const buffer = Buffer.alloc(Math.min(length, stat.size - offset));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        return { data: buffer.subarray(0, bytesRead), size: stat.size };
    } finally {
        await handle.close();
    }
}
