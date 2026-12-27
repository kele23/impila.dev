import type { RpcHandler } from "../context";
import { MAX_DATA_CHUNK_BYTES } from "../../services/files";
import { ValidationError } from "../../util";
import { fail, requireStack } from "./files";

const MAX_BASE64_CHUNK_CHARS = Math.ceil(MAX_DATA_CHUNK_BYTES / 3) * 4;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const listStackDataDir: RpcHandler = async (ctx, args, reply) => {
    const [stackName, subPath] = args;
    try {
        requireStack(ctx, stackName, "view");
        const res = await ctx.runtime.fileService.listStackDataDir(stackName as string, subPath);
        reply({
            ok: true,
            entries: res.entries,
            truncated: res.truncated,
        });
    } catch (err) {
        fail(reply, err);
    }
};

const readStackDataChunk: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath, offset, length] = args;
    try {
        requireStack(ctx, stackName, "view");
        if (typeof offset !== "number" || !Number.isFinite(offset)) {
            throw new ValidationError("Chunk offset must be a number");
        }
        if (typeof length !== "number" || !Number.isFinite(length)) {
            throw new ValidationError("Chunk length must be a number");
        }
        const res = await ctx.runtime.fileService.readStackDataChunk(stackName as string, relPath, offset, length);
        reply({
            ok: true,
            data: res.data.toString("base64"),
            size: res.size,
        });
    } catch (err) {
        fail(reply, err);
    }
};

const writeStackDataChunk: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath, offset, dataBase64] = args;
    try {
        requireStack(ctx, stackName, "manage");
        if (typeof offset !== "number" || !Number.isFinite(offset)) {
            throw new ValidationError("Chunk offset must be a number");
        }
        if (typeof dataBase64 !== "string") {
            throw new ValidationError("Chunk data must be a base64 string");
        }
        if (dataBase64.length > MAX_BASE64_CHUNK_CHARS || dataBase64.length % 4 !== 0 || !BASE64_RE.test(dataBase64)) {
            throw new ValidationError("Chunk data is not valid base64 within the chunk limit");
        }
        const data = Buffer.from(dataBase64, "base64");
        if (data.length > MAX_DATA_CHUNK_BYTES) {
            throw new ValidationError("Chunk data exceeds the maximum chunk size");
        }
        const res = await ctx.runtime.fileService.writeStackDataChunk(stackName as string, relPath, offset, data);
        reply({
            ok: true,
            size: res.size,
        });
    } catch (err) {
        fail(reply, err);
    }
};

export const stackDataHandlers: Record<string, RpcHandler> = {
    listStackDataDir,
    readStackDataChunk,
    writeStackDataChunk,
};
