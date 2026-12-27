import type { RpcContext, RpcHandler, RpcReply } from "../context";
import { log } from "../../log";
import { SNAPSHOT_CHUNK_BYTES, SNAPSHOT_STORE_EVENTS, SnapshotError } from "../../services/snapshot-types";
import {
    abortSnapshot,
    beginSnapshot,
    deleteSnapshot,
    finalizeSnapshot,
    getStoreInfo,
    listSnapshots,
    readSnapshotChunk,
    readSnapshotManifest,
    writeSnapshotChunk,
} from "../../services/snapshot-store";

/** Peer-only handlers: a paired node stores/reads snapshots in this node's backup directory. */

const MAX_BASE64_CHUNK_CHARS = Math.ceil(SNAPSHOT_CHUNK_BYTES / 3) * 4;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function peerOwnerNodeId(ctx: RpcContext): string {
    const candidate = ctx.session as { peerNodeId?: unknown } | undefined;
    if (typeof candidate?.peerNodeId !== "string" || candidate.peerNodeId.length === 0) {
        throw new SnapshotError("Snapshot store events require a peer session");
    }
    return candidate.peerNodeId;
}

/** The snapshot store is namespaced by the calling peer node; the owner never comes from RPC args. */
function peerStore(ctx: RpcContext): { root: string; ownerNodeId: string } {
    return {
        root: ctx.runtime.config.backupDir,
        ownerNodeId: peerOwnerNodeId(ctx),
    };
}

function fail(reply: RpcReply, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    reply({ ok: false, msg: message });
    if (!(error instanceof SnapshotError)) {
        log.debug("snapshot-store", "Unexpected snapshot store failure: " + message);
    }
}

const snapshotStoreInfo: RpcHandler = async (ctx, _args, reply) => {
    try {
        const store = peerStore(ctx);
        const info = await getStoreInfo(store.root);
        reply({ ok: true, freeBytes: info.freeBytes, totalBytes: info.totalBytes });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreBegin: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId] = args;
    try {
        const store = peerStore(ctx);
        await beginSnapshot(store.root, store.ownerNodeId, stackName, snapshotId);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreWriteChunk: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId, relPath, offset, dataBase64] = args;
    try {
        const store = peerStore(ctx);
        if (typeof offset !== "number" || !Number.isFinite(offset)) {
            throw new SnapshotError("Chunk offset must be a number");
        }
        if (typeof dataBase64 !== "string") {
            throw new SnapshotError("Chunk data must be a base64 string");
        }
        if (dataBase64.length > MAX_BASE64_CHUNK_CHARS || dataBase64.length % 4 !== 0 || !BASE64_RE.test(dataBase64)) {
            throw new SnapshotError("Chunk data is not valid base64 within the chunk limit");
        }
        const data = Buffer.from(dataBase64, "base64");
        if (data.length > SNAPSHOT_CHUNK_BYTES) {
            throw new SnapshotError("Chunk data exceeds the maximum chunk size");
        }
        const result = await writeSnapshotChunk(store.root, store.ownerNodeId, stackName, snapshotId, relPath, offset, data);
        reply({ ok: true, size: result.size });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreReadChunk: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId, relPath, offset, length] = args;
    try {
        const store = peerStore(ctx);
        if (typeof offset !== "number" || !Number.isFinite(offset)) {
            throw new SnapshotError("Chunk offset must be a number");
        }
        if (typeof length !== "number" || !Number.isFinite(length)) {
            throw new SnapshotError("Chunk length must be a number");
        }
        const result = await readSnapshotChunk(store.root, store.ownerNodeId, stackName, snapshotId, relPath, offset, length);
        reply({ ok: true, data: result.data.toString("base64"), size: result.size });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreReadManifest: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId] = args;
    try {
        const store = peerStore(ctx);
        const manifest = await readSnapshotManifest(store.root, store.ownerNodeId, stackName, snapshotId);
        reply({ ok: true, manifest });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreFinalize: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId, manifest] = args;
    try {
        const store = peerStore(ctx);
        await finalizeSnapshot(store.root, store.ownerNodeId, stackName, snapshotId, manifest);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreAbort: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId] = args;
    try {
        const store = peerStore(ctx);
        await abortSnapshot(store.root, store.ownerNodeId, stackName, snapshotId);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreList: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        const store = peerStore(ctx);
        const snapshots = await listSnapshots(store.root, store.ownerNodeId, stackName);
        reply({ ok: true, snapshots });
    } catch (error) {
        fail(reply, error);
    }
};

const snapshotStoreDelete: RpcHandler = async (ctx, args, reply) => {
    const [stackName, snapshotId] = args;
    try {
        const store = peerStore(ctx);
        await deleteSnapshot(store.root, store.ownerNodeId, stackName, snapshotId);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

export const snapshotStoreHandlers: Record<string, RpcHandler> = {
    [SNAPSHOT_STORE_EVENTS.info]: snapshotStoreInfo,
    [SNAPSHOT_STORE_EVENTS.begin]: snapshotStoreBegin,
    [SNAPSHOT_STORE_EVENTS.writeChunk]: snapshotStoreWriteChunk,
    [SNAPSHOT_STORE_EVENTS.readChunk]: snapshotStoreReadChunk,
    [SNAPSHOT_STORE_EVENTS.readManifest]: snapshotStoreReadManifest,
    [SNAPSHOT_STORE_EVENTS.finalize]: snapshotStoreFinalize,
    [SNAPSHOT_STORE_EVENTS.abort]: snapshotStoreAbort,
    [SNAPSHOT_STORE_EVENTS.list]: snapshotStoreList,
    [SNAPSHOT_STORE_EVENTS.delete]: snapshotStoreDelete,
};
