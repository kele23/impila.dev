import { promises as fsAsync } from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RpcContext, RpcHandler } from "../ws/context";
import {
    SNAPSHOT_CHUNK_BYTES,
    SNAPSHOT_MAX_MANIFEST_BYTES,
    SNAPSHOT_STORE_EVENTS,
    SnapshotError,
    type SnapshotManifest,
    type SnapshotPart,
} from "./snapshot-types";
import {
    SNAPSHOT_STORE_MIN_FREE_BYTES,
    abortSnapshot,
    beginSnapshot,
    deleteSnapshot,
    finalizeSnapshot,
    getStoreInfo,
    listSnapshots,
    readSnapshotChunk,
    readSnapshotManifest,
    writeSnapshotChunk,
} from "./snapshot-store";
import { snapshotStoreHandlers } from "../ws/handlers/snapshot-store";

const OWNER = "node-a";
const OWNER_2 = "node-b";
const STACK = "demo";
const ID = "20240102-030405-abcd";
const ID_2 = "20240601-010203-bcde";
const ID_ABORT = "20240202-000000-dddd";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-snapshot-store-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            await fsAsync.rm(dir, { recursive: true, force: true });
        }
    }
});

function sha256(data: Buffer | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function stackPart(relPath: string, data: Buffer): SnapshotPart {
    return { path: relPath, kind: "stack-file", size: data.length, sha256: sha256(data) };
}

function volumePart(key: string, data: Buffer): SnapshotPart {
    return {
        path: "volumes/" + key + ".tar.gz",
        kind: "volume",
        volumeKey: key,
        size: data.length,
        sha256: sha256(data),
    };
}

function makeManifest(parts: SnapshotPart[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        format: 1,
        snapshotId: ID,
        stackName: STACK,
        createdAt: "2024-01-02T03:04:05.000Z",
        nodeId: OWNER,
        impilaVersion: "1.5.0-test",
        consistency: "stopped",
        compose: {
            projectName: STACK,
            volumes: [{ key: "data", name: "demo_data", external: false }],
        },
        parts,
        warnings: [],
        ...overrides,
    };
}

async function writePart(root: string, owner: string, id: string, relPath: string, data: Buffer, chunkSize = 4): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
        const end = Math.min(offset + chunkSize, data.length);
        await writeSnapshotChunk(root, owner, STACK, id, relPath, offset, data.subarray(offset, end));
        offset = end;
    }
}

async function pathExists(target: string): Promise<boolean> {
    try {
        await fsAsync.lstat(target);
        return true;
    } catch {
        return false;
    }
}

async function expectSnapshotError(promise: Promise<unknown>, pattern?: RegExp): Promise<void> {
    let caught: unknown;
    try {
        await promise;
    } catch (error) {
        caught = error;
    }
    expect(caught, "expected a SnapshotError").toBeInstanceOf(SnapshotError);
    if (pattern) {
        expect((caught as Error).message).toMatch(pattern);
    }
}

function handlerContext(backupDir: string, peerNodeId = OWNER): RpcContext {
    return { runtime: { config: { backupDir } }, session: { peerNodeId } } as unknown as RpcContext;
}

async function invoke(handler: RpcHandler, ctx: RpcContext, args: unknown[]): Promise<Record<string, unknown>> {
    let payload: Record<string, unknown> | undefined;
    await handler(ctx, args, (...replyArgs: unknown[]) => {
        payload = replyArgs[0] as Record<string, unknown>;
    });
    if (!payload) {
        throw new Error("handler did not reply");
    }
    return payload;
}

describe("snapshot store filesystem", () => {
    it("round-trips begin/write/finalize/list/manifest/chunks and reports store info", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const info = await getStoreInfo(store);
        expect(typeof info.freeBytes).toBe("number");
        expect(typeof info.totalBytes).toBe("number");
        expect(Number.isFinite(info.freeBytes)).toBe(true);
        expect(Number.isFinite(info.totalBytes)).toBe(true);
        expect(info.freeBytes).toBeGreaterThanOrEqual(0);
        expect(info.totalBytes).toBeGreaterThan(0);
        expect(await pathExists(store)).toBe(true);
        expect(SNAPSHOT_STORE_MIN_FREE_BYTES).toBe(16 * 1024 * 1024);

        const stackData = Buffer.from("services:\n  web:\n    image: nginx\n");
        const volumeData = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/app.yml", stackData, 5);
        await writePart(store, OWNER, ID, "volumes/data.tar.gz", volumeData, 3);
        await finalizeSnapshot(
            store,
            OWNER,
            STACK,
            ID,
            makeManifest([stackPart("stack/app.yml", stackData), volumePart("data", volumeData)]),
        );

        const snapshotDir = path.join(store, OWNER, STACK, ID);
        const entries = await fsAsync.readdir(snapshotDir);
        expect(entries.sort()).toEqual(["manifest.json", "stack", "volumes"]);

        const stored = await readSnapshotManifest(store, OWNER, STACK, ID);
        expect(stored.snapshotId).toBe(ID);
        expect(stored.stackName).toBe(STACK);
        expect(stored.nodeId).toBe(OWNER);
        expect(stored.parts).toHaveLength(2);
        expect(stored.parts[0]).toEqual({
            path: "stack/app.yml",
            kind: "stack-file",
            size: stackData.length,
            sha256: sha256(stackData),
        });
        expect(stored.parts[1]).toEqual({
            path: "volumes/data.tar.gz",
            kind: "volume",
            volumeKey: "data",
            size: volumeData.length,
            sha256: sha256(volumeData),
        });

        const listed = await listSnapshots(store, OWNER, STACK);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toEqual({
            snapshotId: ID,
            stackName: STACK,
            createdAt: "2024-01-02T03:04:05.000Z",
            sizeBytes: stackData.length + volumeData.length,
            nodeId: OWNER,
            impilaVersion: "1.5.0-test",
            consistency: "stopped",
            warnings: [],
            volumes: ["data"],
        });

        const first = await readSnapshotChunk(store, OWNER, STACK, ID, "stack/app.yml", 0, 5);
        expect(first.data.toString()).toBe("servi");
        expect(first.size).toBe(stackData.length);
        const rest = await readSnapshotChunk(store, OWNER, STACK, ID, "stack/app.yml", 5, 100);
        expect(rest.data.equals(stackData.subarray(5))).toBe(true);
        expect(rest.size).toBe(stackData.length);
        const tail = await readSnapshotChunk(store, OWNER, STACK, ID, "volumes/data.tar.gz", volumeData.length - 2, 2);
        expect(tail.data.equals(volumeData.subarray(volumeData.length - 2))).toBe(true);
        expect(tail.size).toBe(volumeData.length);
        const atEnd = await readSnapshotChunk(store, OWNER, STACK, ID, "stack/app.yml", stackData.length, 1);
        expect(atEnd.data.length).toBe(0);
        expect(atEnd.size).toBe(stackData.length);
    });

    it("creates private directories and part files", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const data = Buffer.from("secret-payload");
        await beginSnapshot(store, OWNER, STACK, ID);
        await writeSnapshotChunk(store, OWNER, STACK, ID, "stack/secret.txt", 0, data.subarray(0, 6));
        await writeSnapshotChunk(store, OWNER, STACK, ID, "stack/secret.txt", 6, data.subarray(6));
        const snapshotDir = path.join(store, OWNER, STACK, ID);
        const partFile = path.join(snapshotDir, "stack", "secret.txt");
        const posix = process.platform !== "win32";
        for (const dir of [store, path.join(store, OWNER), path.join(store, OWNER, STACK), snapshotDir]) {
            const stat = await fsAsync.stat(dir);
            expect(stat.isDirectory()).toBe(true);
            if (posix) {
                expect(stat.mode & 0o077).toBe(0);
            }
        }
        if (posix) {
            expect((await fsAsync.stat(partFile)).mode & 0o077).toBe(0);
        }
        await finalizeSnapshot(store, OWNER, STACK, ID, makeManifest([stackPart("stack/secret.txt", data)]));
        const manifestFile = path.join(snapshotDir, "manifest.json");
        if (posix) {
            expect((await fsAsync.stat(manifestFile)).mode & 0o077).toBe(0);
        }
    });

    it("enforces sequential offsets and chunk bounds", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        await beginSnapshot(store, OWNER, STACK, ID);
        const first = await writeSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 0, Buffer.from("abc"));
        expect(first.size).toBe(3);
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 1, Buffer.from("x")), /offset/i);
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 4, Buffer.from("x")), /offset/i);
        const second = await writeSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 3, Buffer.from("def"));
        expect(second.size).toBe(6);
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 0, Buffer.from("z")), /offset/i);
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/other.bin", 1, Buffer.from("x")), /offset/i);
        const third = await writeSnapshotChunk(store, OWNER, STACK, ID, "stack/other.bin", 0, Buffer.from("ok"));
        expect(third.size).toBe(2);
        await expectSnapshotError(
            writeSnapshotChunk(store, OWNER, STACK, ID, "stack/big.bin", 0, Buffer.alloc(SNAPSHOT_CHUNK_BYTES + 1)),
            /chunk size/i,
        );
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/bad.bin", -1, Buffer.from("x")), /offset/i);
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/bad.bin", 0.5, Buffer.from("x")), /offset/i);
        await expectSnapshotError(readSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", -1, 1), /offset/i);
        await expectSnapshotError(readSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 0, 0), /length/i);
        await expectSnapshotError(readSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 0, SNAPSHOT_CHUNK_BYTES + 1), /length/i);
        await expectSnapshotError(readSnapshotChunk(store, OWNER, STACK, ID, "stack/data.bin", 7, 1), /offset/i);
        await expectSnapshotError(readSnapshotChunk(store, OWNER, STACK, ID, "stack/missing.bin", 0, 1), /does not exist/i);
    });

    it("rejects unsafe owner ids, stack names, snapshot ids and part paths", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        await expectSnapshotError(beginSnapshot(store, "../evil", STACK, ID), /node id/i);
        await expectSnapshotError(beginSnapshot(store, "bad/owner", STACK, ID), /node id/i);
        await expectSnapshotError(beginSnapshot(store, "a".repeat(129), STACK, ID), /node id/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, "../evil", ID), /stack name/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, "bad/name", ID), /stack name/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, "a".repeat(65), ID), /stack name/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, STACK, "../id"), /snapshot id/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, STACK, "not-an-id"), /snapshot id/i);
        await expectSnapshotError(beginSnapshot(store, OWNER, STACK, ID.toUpperCase()), /snapshot id/i);
        await expectSnapshotError(listSnapshots(store, "../evil", STACK), /node id/i);
        await expectSnapshotError(listSnapshots(store, OWNER, "../evil"), /stack name/i);
        await expectSnapshotError(readSnapshotManifest(store, "../evil", STACK, ID), /node id/i);
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, "../id"), /snapshot id/i);
        await expectSnapshotError(deleteSnapshot(store, OWNER, STACK, "../id"), /snapshot id/i);
        await expectSnapshotError(abortSnapshot(store, "../evil", STACK, ID), /node id/i);

        await beginSnapshot(store, OWNER, STACK, ID);
        await expectSnapshotError(beginSnapshot(store, OWNER, STACK, ID), /already exists/i);
        const unsafePaths = [
            "../escape",
            "stack/../../escape",
            "/abs",
            "stack//double",
            "stack/.",
            "stack/..",
            "manifest.json",
            "volumes/evil.txt",
            "volumes/bad key.tar.gz",
            "other/file.txt",
            "stack\\evil",
        ];
        for (const relPath of unsafePaths) {
            await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, relPath, 0, Buffer.from("x")), /path/i);
        }
        expect(await pathExists(path.join(base, "escape"))).toBe(false);
        expect(await pathExists(path.join(base, "store", "escape"))).toBe(false);
    });

    it("refuses symlinked owner, stack and snapshot directories and part components", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const outside = path.join(base, "outside");
        await fsAsync.mkdir(outside, { recursive: true });
        const marker = path.join(outside, "marker.txt");
        await fsAsync.writeFile(marker, "keep");

        const ownerSymlinkStore = path.join(base, "store2");
        await fsAsync.mkdir(ownerSymlinkStore, { recursive: true });
        await fsAsync.symlink(outside, path.join(ownerSymlinkStore, OWNER));
        await expectSnapshotError(beginSnapshot(ownerSymlinkStore, OWNER, STACK, ID), /symlink/i);
        await expectSnapshotError(listSnapshots(ownerSymlinkStore, OWNER, STACK), /symlink/i);

        const stackSymlinkStore = path.join(base, "store3");
        await fsAsync.mkdir(path.join(stackSymlinkStore, OWNER), { recursive: true });
        await fsAsync.symlink(outside, path.join(stackSymlinkStore, OWNER, STACK));
        await expectSnapshotError(beginSnapshot(stackSymlinkStore, OWNER, STACK, ID), /symlink/i);
        await expectSnapshotError(listSnapshots(stackSymlinkStore, OWNER, STACK), /symlink/i);

        await beginSnapshot(store, OWNER, STACK, ID);
        await fsAsync.symlink(outside, path.join(store, OWNER, STACK, ID, "stack"));
        await expectSnapshotError(writeSnapshotChunk(store, OWNER, STACK, ID, "stack/evil.txt", 0, Buffer.from("data")), /symlink/i);
        expect(await pathExists(path.join(outside, "evil.txt"))).toBe(false);

        const snapshotSymlinkStore = path.join(base, "store4");
        await beginSnapshot(snapshotSymlinkStore, OWNER, STACK, ID);
        const snapshotDir = path.join(snapshotSymlinkStore, OWNER, STACK, ID);
        await fsAsync.rm(snapshotDir, { recursive: true, force: true });
        await fsAsync.symlink(outside, snapshotDir);
        const manifest = makeManifest([]);
        await expectSnapshotError(
            writeSnapshotChunk(snapshotSymlinkStore, OWNER, STACK, ID, "stack/a.txt", 0, Buffer.from("x")),
            /symlink/i,
        );
        await expectSnapshotError(finalizeSnapshot(snapshotSymlinkStore, OWNER, STACK, ID, manifest), /symlink/i);
        await expectSnapshotError(readSnapshotManifest(snapshotSymlinkStore, OWNER, STACK, ID), /symlink/i);
        await expectSnapshotError(readSnapshotChunk(snapshotSymlinkStore, OWNER, STACK, ID, "stack/a.txt", 0, 1), /symlink/i);
        await expectSnapshotError(abortSnapshot(snapshotSymlinkStore, OWNER, STACK, ID), /symlink/i);
        await expectSnapshotError(deleteSnapshot(snapshotSymlinkStore, OWNER, STACK, ID), /symlink/i);
        expect(await listSnapshots(snapshotSymlinkStore, OWNER, STACK)).toEqual([]);
        expect(await pathExists(marker)).toBe(true);
    });

    it("finalize rejects size/hash/name mismatches and unexpected entries", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const stackData = Buffer.from("hello world");
        const volumeData = Buffer.from("volume-bytes");
        const parts = [stackPart("stack/a.txt", stackData), volumePart("data", volumeData)];
        const snapshotDir = path.join(store, OWNER, STACK, ID);
        const manifestPath = path.join(snapshotDir, "manifest.json");
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/a.txt", stackData);
        await writePart(store, OWNER, ID, "volumes/data.tar.gz", volumeData, 5);

        const wrongSizeParts = [{ ...parts[0], size: stackData.length + 1 }, parts[1]];
        await expectSnapshotError(
            finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(wrongSizeParts as SnapshotPart[])),
            /size mismatch/i,
        );
        const actualSha = sha256(stackData);
        const wrongSha = (actualSha.startsWith("0") ? "1" : "0") + actualSha.slice(1);
        const wrongHashParts = [{ ...parts[0], sha256: wrongSha }, parts[1]];
        await expectSnapshotError(
            finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(wrongHashParts as SnapshotPart[])),
            /checksum mismatch/i,
        );
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts, { snapshotId: ID_2 })), /does not match/i);
        await expectSnapshotError(
            finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts, { stackName: "other" })),
            /does not match/i,
        );
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts, { nodeId: OWNER_2 })), /does not match/i);
        expect(await pathExists(manifestPath)).toBe(false);

        const extraFile = path.join(snapshotDir, "stack", "extra.txt");
        await fsAsync.writeFile(extraFile, "extra");
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts)), /unexpected entry/i);
        await fsAsync.unlink(extraFile);

        const extraDir = path.join(snapshotDir, "stack", "emptydir");
        await fsAsync.mkdir(extraDir);
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts)), /unexpected entry/i);
        await fsAsync.rmdir(extraDir);

        const rootExtra = path.join(snapshotDir, "notes.txt");
        await fsAsync.writeFile(rootExtra, "note");
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts)), /unexpected entry/i);
        await fsAsync.unlink(rootExtra);

        const missingPart = stackPart("stack/missing.txt", Buffer.from("missing"));
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest([...parts, missingPart])), /does not exist/i);

        await fsAsync.writeFile(manifestPath, "{broken");
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts)), /invalid json/i);
        expect(await fsAsync.readFile(manifestPath, "utf8")).toBe("{broken");
        await fsAsync.unlink(manifestPath);

        const leftover = (await fsAsync.readdir(snapshotDir)).filter((name) => name.includes(".manifest-"));
        expect(leftover).toEqual([]);

        await finalizeSnapshot(store, OWNER, STACK, ID, makeManifest(parts));
        expect(await pathExists(manifestPath)).toBe(true);
        const stored = await readSnapshotManifest(store, OWNER, STACK, ID);
        expect(stored.parts).toHaveLength(2);
    });

    it("protects finalized snapshots from abort and keeps finalize idempotent", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const data = Buffer.from("finalized");
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/a.txt", data);
        const manifest = makeManifest([stackPart("stack/a.txt", data)]);
        await finalizeSnapshot(store, OWNER, STACK, ID, manifest);
        const snapshotDir = path.join(store, OWNER, STACK, ID);
        const manifestPath = path.join(snapshotDir, "manifest.json");
        const before = await fsAsync.readFile(manifestPath, "utf8");

        await finalizeSnapshot(store, OWNER, STACK, ID, manifest);
        expect(await fsAsync.readFile(manifestPath, "utf8")).toBe(before);

        const different = makeManifest([stackPart("stack/a.txt", data)], {
            createdAt: "2025-01-01T00:00:00.000Z",
        });
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, different), /already finalized/i);
        expect(await fsAsync.readFile(manifestPath, "utf8")).toBe(before);

        await abortSnapshot(store, OWNER, STACK, ID);
        expect(await pathExists(snapshotDir)).toBe(true);
        expect(await fsAsync.readFile(manifestPath, "utf8")).toBe(before);
        expect((await readSnapshotManifest(store, OWNER, STACK, ID)).createdAt).toBe("2024-01-02T03:04:05.000Z");
        expect((await listSnapshots(store, OWNER, STACK)).map((item) => item.snapshotId)).toEqual([ID]);

        await deleteSnapshot(store, OWNER, STACK, ID);
        expect(await pathExists(snapshotDir)).toBe(false);
    });

    it("aborts and deletes only the snapshot directory", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const data = Buffer.from("data");
        const stackDir = path.join(store, OWNER, STACK);
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/a.txt", data);
        await beginSnapshot(store, OWNER, STACK, ID_2);
        await writePart(store, OWNER, ID_2, "stack/b.txt", data);

        await abortSnapshot(store, OWNER, STACK, ID);
        expect(await pathExists(path.join(stackDir, ID))).toBe(false);
        expect(await pathExists(stackDir)).toBe(true);
        expect(await pathExists(path.join(stackDir, ID_2))).toBe(true);
        expect(await pathExists(store)).toBe(true);
        await abortSnapshot(store, OWNER, STACK, ID);
        await abortSnapshot(path.join(base, "missing-store"), OWNER, STACK, ID);
        await abortSnapshot(store, OWNER, "missing-stack", ID);

        await deleteSnapshot(store, OWNER, STACK, ID_2);
        expect(await pathExists(path.join(stackDir, ID_2))).toBe(false);
        expect(await pathExists(stackDir)).toBe(true);
        expect(await pathExists(store)).toBe(true);
        await expectSnapshotError(deleteSnapshot(store, OWNER, STACK, ID_2), /does not exist/i);
        await expectSnapshotError(deleteSnapshot(path.join(base, "missing-store"), OWNER, STACK, ID_2), /does not exist/i);
        await expectSnapshotError(deleteSnapshot(store, OWNER, STACK, "bad-id"), /snapshot id/i);
    });

    it("lists only valid snapshots and sorts newest createdAt first", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const data = Buffer.from("abc");
        const createValid = async (id: string, createdAt: string): Promise<void> => {
            await beginSnapshot(store, OWNER, STACK, id);
            await writePart(store, OWNER, id, "stack/a.txt", data);
            await finalizeSnapshot(store, OWNER, STACK, id, makeManifest([stackPart("stack/a.txt", data)], { snapshotId: id, createdAt }));
        };
        await createValid(ID, "2024-01-02T03:04:05.000Z");
        await createValid(ID_2, "2024-06-01T01:02:03.000Z");

        const incompleteId = "20240501-000000-aaaa";
        await beginSnapshot(store, OWNER, STACK, incompleteId);
        await writePart(store, OWNER, incompleteId, "stack/a.txt", data);

        const badJsonId = "20240301-000000-bbbb";
        await beginSnapshot(store, OWNER, STACK, badJsonId);
        await fsAsync.writeFile(path.join(store, OWNER, STACK, badJsonId, "manifest.json"), "not-json");

        const mismatchId = "20240302-000000-cccc";
        await beginSnapshot(store, OWNER, STACK, mismatchId);
        await fsAsync.writeFile(
            path.join(store, OWNER, STACK, mismatchId, "manifest.json"),
            JSON.stringify(makeManifest([], { snapshotId: ID, createdAt: "2024-01-01T00:00:00.000Z" })),
        );

        await fsAsync.mkdir(path.join(store, OWNER, STACK, "not-a-snapshot"));
        await fsAsync.writeFile(path.join(store, OWNER, STACK, "stray-file.txt"), "x");

        const listed = await listSnapshots(store, OWNER, STACK);
        expect(listed.map((item) => item.snapshotId)).toEqual([ID_2, ID]);
        expect(await listSnapshots(store, OWNER, "missing-stack")).toEqual([]);
        expect(await listSnapshots(store, OWNER_2, STACK)).toEqual([]);
        expect(await listSnapshots(path.join(base, "missing-store"), OWNER, STACK)).toEqual([]);
    });

    it("isolates snapshots by owner node id", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const dataA = Buffer.from("owner-a-data");
        const dataB = Buffer.from("owner-b-data-longer");
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/data.txt", dataA);
        await finalizeSnapshot(store, OWNER, STACK, ID, makeManifest([stackPart("stack/data.txt", dataA)], { nodeId: OWNER }));
        await beginSnapshot(store, OWNER_2, STACK, ID);
        await writePart(store, OWNER_2, ID, "stack/data.txt", dataB);
        await finalizeSnapshot(store, OWNER_2, STACK, ID, makeManifest([stackPart("stack/data.txt", dataB)], { nodeId: OWNER_2 }));
        expect(await pathExists(path.join(store, OWNER, STACK, ID, "manifest.json"))).toBe(true);
        expect(await pathExists(path.join(store, OWNER_2, STACK, ID, "manifest.json"))).toBe(true);

        const listA = await listSnapshots(store, OWNER, STACK);
        const listB = await listSnapshots(store, OWNER_2, STACK);
        expect(listA).toHaveLength(1);
        expect(listB).toHaveLength(1);
        expect(listA[0]).toMatchObject({ snapshotId: ID, nodeId: OWNER, sizeBytes: dataA.length });
        expect(listB[0]).toMatchObject({ snapshotId: ID, nodeId: OWNER_2, sizeBytes: dataB.length });

        const chunkA = await readSnapshotChunk(store, OWNER, STACK, ID, "stack/data.txt", 0, dataA.length);
        expect(chunkA.data.equals(dataA)).toBe(true);
        const chunkB = await readSnapshotChunk(store, OWNER_2, STACK, ID, "stack/data.txt", 0, dataB.length);
        expect(chunkB.data.equals(dataB)).toBe(true);

        await abortSnapshot(store, OWNER, STACK, ID);
        await deleteSnapshot(store, OWNER, STACK, ID);
        expect(await pathExists(path.join(store, OWNER, STACK, ID))).toBe(false);
        expect(await pathExists(path.join(store, OWNER_2, STACK, ID))).toBe(true);
        expect((await listSnapshots(store, OWNER_2, STACK)).map((item) => item.snapshotId)).toEqual([ID]);
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /does not exist/i);
    });

    it("rejects and skips manifests whose nodeId does not match the owner", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const data = Buffer.from("data");
        await beginSnapshot(store, OWNER, STACK, ID);
        await writePart(store, OWNER, ID, "stack/a.txt", data);
        const mismatched = makeManifest([stackPart("stack/a.txt", data)], { nodeId: OWNER_2 });
        await expectSnapshotError(finalizeSnapshot(store, OWNER, STACK, ID, mismatched), /does not match/i);
        expect(await pathExists(path.join(store, OWNER, STACK, ID, "manifest.json"))).toBe(false);

        const valid = makeManifest([stackPart("stack/a.txt", data)]);
        await finalizeSnapshot(store, OWNER, STACK, ID, valid);
        const manifestPath = path.join(store, OWNER, STACK, ID, "manifest.json");
        await fsAsync.writeFile(manifestPath, JSON.stringify(mismatched));
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /does not match/i);
        expect(await listSnapshots(store, OWNER, STACK)).toEqual([]);
        await expectSnapshotError(readSnapshotManifest(store, OWNER_2, STACK, ID), /does not exist/i);
    });

    it("validates manifest reads and caps manifest size", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /does not exist/i);
        await beginSnapshot(store, OWNER, STACK, ID);
        const manifestPath = path.join(store, OWNER, STACK, ID, "manifest.json");
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /not found/i);
        await fsAsync.writeFile(manifestPath, "{broken");
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /invalid json/i);
        await fsAsync.writeFile(manifestPath, JSON.stringify(makeManifest([], { stackName: "other" })));
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /does not match/i);
        await fsAsync.writeFile(manifestPath, JSON.stringify(makeManifest([], { nodeId: OWNER_2, snapshotId: ID })));
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /does not match/i);
        await fsAsync.writeFile(manifestPath, Buffer.alloc(SNAPSHOT_MAX_MANIFEST_BYTES + 1, 0x20));
        await expectSnapshotError(readSnapshotManifest(store, OWNER, STACK, ID), /too large/i);
    });
});

describe("snapshot store peer handlers", () => {
    it("registers every SNAPSHOT_STORE_EVENTS handler", () => {
        expect(Object.keys(snapshotStoreHandlers).sort()).toEqual(Object.values(SNAPSHOT_STORE_EVENTS).sort());
        for (const handler of Object.values(snapshotStoreHandlers)) {
            expect(typeof handler).toBe("function");
        }
    });

    it("serves the full peer flow and validates base64 and offsets", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const ctx = handlerContext(store, OWNER);
        const info = await invoke(snapshotStoreHandlers.snapshotStoreInfo, ctx, []);
        expect(info.ok).toBe(true);
        expect(typeof info.freeBytes).toBe("number");
        expect(typeof info.totalBytes).toBe("number");
        expect(await invoke(snapshotStoreHandlers.snapshotStoreBegin, ctx, [STACK, ID])).toEqual({ ok: true });

        const stackData = Buffer.from("handler-payload");
        const dataBase64 = stackData.toString("base64");
        const maxChars = Math.ceil(SNAPSHOT_CHUNK_BYTES / 3) * 4;
        const badAlphabet = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [STACK, ID, "stack/a.txt", 0, "!!!!"]);
        expect(badAlphabet.ok).toBe(false);
        expect(typeof badAlphabet.msg).toBe("string");
        const badPadding = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [STACK, ID, "stack/a.txt", 0, "aGVsbG8"]);
        expect(badPadding.ok).toBe(false);
        const badOffset = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [STACK, ID, "stack/a.txt", null, "aGVsbG8="]);
        expect(badOffset.ok).toBe(false);
        const tooLong = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [
            STACK,
            ID,
            "stack/a.txt",
            0,
            "A".repeat(maxChars + 4),
        ]);
        expect(tooLong.ok).toBe(false);
        const decodesTooLarge = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [
            STACK,
            ID,
            "stack/a.txt",
            0,
            "A".repeat(maxChars),
        ]);
        expect(decodesTooLarge.ok).toBe(false);

        const written = await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctx, [STACK, ID, "stack/a.txt", 0, dataBase64]);
        expect(written).toEqual({ ok: true, size: stackData.length });
        const manifest = makeManifest([stackPart("stack/a.txt", stackData)]);
        expect(await invoke(snapshotStoreHandlers.snapshotStoreFinalize, ctx, [STACK, ID, manifest])).toEqual({
            ok: true,
        });

        const readChunk = await invoke(snapshotStoreHandlers.snapshotStoreReadChunk, ctx, [STACK, ID, "stack/a.txt", 0, 7]);
        expect(readChunk.ok).toBe(true);
        expect(readChunk.size).toBe(stackData.length);
        expect(Buffer.from(readChunk.data as string, "base64").equals(stackData.subarray(0, 7))).toBe(true);
        const badReadOffset = await invoke(snapshotStoreHandlers.snapshotStoreReadChunk, ctx, [STACK, ID, "stack/a.txt", "0", 7]);
        expect(badReadOffset.ok).toBe(false);
        const badReadLength = await invoke(snapshotStoreHandlers.snapshotStoreReadChunk, ctx, [STACK, ID, "stack/a.txt", 0, "7"]);
        expect(badReadLength.ok).toBe(false);

        const readManifest = await invoke(snapshotStoreHandlers.snapshotStoreReadManifest, ctx, [STACK, ID]);
        expect(readManifest.ok).toBe(true);
        expect((readManifest.manifest as SnapshotManifest).snapshotId).toBe(ID);

        const listed = await invoke(snapshotStoreHandlers.snapshotStoreList, ctx, [STACK]);
        expect(listed.ok).toBe(true);
        expect((listed.snapshots as Array<{ snapshotId: string }>).map((item) => item.snapshotId)).toEqual([ID]);

        await invoke(snapshotStoreHandlers.snapshotStoreBegin, ctx, [STACK, ID_ABORT]);
        expect(await invoke(snapshotStoreHandlers.snapshotStoreAbort, ctx, [STACK, ID_ABORT])).toEqual({ ok: true });
        expect(await pathExists(path.join(store, OWNER, STACK, ID_ABORT))).toBe(false);

        expect(await invoke(snapshotStoreHandlers.snapshotStoreDelete, ctx, [STACK, ID])).toEqual({ ok: true });
        expect(await pathExists(path.join(store, OWNER, STACK, ID))).toBe(false);
        const deleteMissing = await invoke(snapshotStoreHandlers.snapshotStoreDelete, ctx, [STACK, ID]);
        expect(deleteMissing.ok).toBe(false);
        expect(typeof deleteMissing.msg).toBe("string");
    });

    it("namespaces peer sessions by owner and rejects sessions without peerNodeId", async () => {
        const base = await makeTempDir();
        const store = path.join(base, "store");
        const ctxA = handlerContext(store, OWNER);
        const ctxB = handlerContext(store, OWNER_2);
        const noPeer = handlerContext(store, "");
        const dataA = Buffer.from("from-a");
        const dataB = Buffer.from("from-b-longer");

        await invoke(snapshotStoreHandlers.snapshotStoreBegin, ctxA, [STACK, ID]);
        await invoke(snapshotStoreHandlers.snapshotStoreBegin, ctxB, [STACK, ID]);
        expect(
            await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctxA, [STACK, ID, "stack/a.txt", 0, dataA.toString("base64")]),
        ).toEqual({ ok: true, size: dataA.length });
        expect(
            await invoke(snapshotStoreHandlers.snapshotStoreWriteChunk, ctxB, [STACK, ID, "stack/a.txt", 0, dataB.toString("base64")]),
        ).toEqual({ ok: true, size: dataB.length });
        await invoke(snapshotStoreHandlers.snapshotStoreFinalize, ctxA, [
            STACK,
            ID,
            makeManifest([stackPart("stack/a.txt", dataA)], { nodeId: OWNER }),
        ]);
        await invoke(snapshotStoreHandlers.snapshotStoreFinalize, ctxB, [
            STACK,
            ID,
            makeManifest([stackPart("stack/a.txt", dataB)], { nodeId: OWNER_2 }),
        ]);
        const listA = await invoke(snapshotStoreHandlers.snapshotStoreList, ctxA, [STACK]);
        const listB = await invoke(snapshotStoreHandlers.snapshotStoreList, ctxB, [STACK]);
        expect((listA.snapshots as Array<{ nodeId: string }>)[0]?.nodeId).toBe(OWNER);
        expect((listB.snapshots as Array<{ nodeId: string }>)[0]?.nodeId).toBe(OWNER_2);
        const chunkA = await invoke(snapshotStoreHandlers.snapshotStoreReadChunk, ctxA, [STACK, ID, "stack/a.txt", 0, dataA.length]);
        expect(Buffer.from(chunkA.data as string, "base64").equals(dataA)).toBe(true);
        const chunkB = await invoke(snapshotStoreHandlers.snapshotStoreReadChunk, ctxB, [STACK, ID, "stack/a.txt", 0, dataB.length]);
        expect(Buffer.from(chunkB.data as string, "base64").equals(dataB)).toBe(true);
        expect(await pathExists(path.join(store, OWNER, STACK, ID, "manifest.json"))).toBe(true);
        expect(await pathExists(path.join(store, OWNER_2, STACK, ID, "manifest.json"))).toBe(true);

        const rejectedCalls: Array<[RpcHandler, unknown[]]> = [
            [snapshotStoreHandlers.snapshotStoreInfo, []],
            [snapshotStoreHandlers.snapshotStoreBegin, [STACK, ID_ABORT]],
            [snapshotStoreHandlers.snapshotStoreWriteChunk, [STACK, ID_ABORT, "stack/a.txt", 0, "eA=="]],
            [snapshotStoreHandlers.snapshotStoreReadChunk, [STACK, ID, "stack/a.txt", 0, 1]],
            [snapshotStoreHandlers.snapshotStoreReadManifest, [STACK, ID]],
            [snapshotStoreHandlers.snapshotStoreFinalize, [STACK, ID_ABORT, makeManifest([])]],
            [snapshotStoreHandlers.snapshotStoreAbort, [STACK, ID_ABORT]],
            [snapshotStoreHandlers.snapshotStoreList, [STACK]],
            [snapshotStoreHandlers.snapshotStoreDelete, [STACK, ID_ABORT]],
        ];
        for (const [handler, args] of rejectedCalls) {
            const reply = await invoke(handler, noPeer, args);
            expect(reply.ok).toBe(false);
            expect(String(reply.msg)).toMatch(/peer/i);
        }
    });
});
