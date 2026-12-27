import { describe, expect, it, vi } from "vitest";
import type { RpcContext } from "../context";
import type { RpcHandler } from "../context";
import { MAX_DATA_CHUNK_BYTES } from "../../services/files";
import { stackDataHandlers } from "./stack-data";

function makeContext(opts: { peerAuthorized?: boolean } = {}) {
    const requireStackAccess = vi.fn();
    const fileService = {
        listStackDataDir: vi.fn(async () => ({
            entries: [{ name: "data.txt", type: "file", size: 5 }],
            truncated: false,
        })),
        readStackDataChunk: vi.fn(async () => ({ data: Buffer.from("hello"), size: 5 })),
        writeStackDataChunk: vi.fn(async () => ({ size: 5 })),
    };
    const session = { userID: 7, endpoint: "node-a", peerAuthorized: opts.peerAuthorized ?? false };
    const ctx = {
        runtime: { fileService, authz: { requireStackAccess } },
        session,
    } as unknown as RpcContext;
    return { ctx, fileService, requireStackAccess };
}

function invoke(handler: RpcHandler, ctx: RpcContext, args: unknown[]): Promise<unknown[]> {
    return new Promise((resolve) => {
        void handler(ctx, args, (...ack: unknown[]) => resolve(ack));
    });
}

describe("stack data handlers", () => {
    it("requires view access for reads and manage access for writes", async () => {
        const { ctx, requireStackAccess } = makeContext();

        const list = await invoke(stackDataHandlers.listStackDataDir, ctx, ["demo", "data"]);
        expect(list).toEqual([
            {
                ok: true,
                entries: [{ name: "data.txt", type: "file", size: 5 }],
                truncated: false,
            },
        ]);
        expect(requireStackAccess).toHaveBeenLastCalledWith(7, "node-a", "demo", "view");

        const write = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "aGVsbG8="]);
        expect(write).toEqual([{ ok: true, size: 5 }]);
        expect(requireStackAccess).toHaveBeenLastCalledWith(7, "node-a", "demo", "manage");
    });

    it("skips local authz for peer sessions", async () => {
        const { ctx, requireStackAccess } = makeContext({ peerAuthorized: true });
        const res = await invoke(stackDataHandlers.listStackDataDir, ctx, ["demo", ""]);
        expect(res).toEqual([
            {
                ok: true,
                entries: [{ name: "data.txt", type: "file", size: 5 }],
                truncated: false,
            },
        ]);
        expect(requireStackAccess).not.toHaveBeenCalled();
    });

    it("reads chunks as base64 and validates offset and length", async () => {
        const { ctx, fileService } = makeContext({ peerAuthorized: true });

        const res = await invoke(stackDataHandlers.readStackDataChunk, ctx, ["demo", "data.bin", 2, 3]);
        expect(res).toEqual([{ ok: true, data: "aGVsbG8=", size: 5 }]);
        expect(fileService.readStackDataChunk).toHaveBeenCalledWith("demo", "data.bin", 2, 3);

        const badOffset = await invoke(stackDataHandlers.readStackDataChunk, ctx, ["demo", "data.bin", "2", 3]);
        expect(badOffset[0]).toMatchObject({ ok: false, code: "validation" });
        const badLength = await invoke(stackDataHandlers.readStackDataChunk, ctx, ["demo", "data.bin", 2]);
        expect(badLength[0]).toMatchObject({ ok: false, code: "validation" });
        expect(fileService.readStackDataChunk).toHaveBeenCalledTimes(1);
    });

    it("validates write chunk base64 and the chunk size limit", async () => {
        const { ctx, fileService } = makeContext({ peerAuthorized: true });

        const ok = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "aGVsbG8="]);
        expect(ok).toEqual([{ ok: true, size: 5 }]);
        expect(fileService.writeStackDataChunk).toHaveBeenCalledWith("demo", "data.bin", 0, Buffer.from("hello"));

        const nonString = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, 123]);
        expect(nonString[0]).toMatchObject({ ok: false, code: "validation" });
        const badAlphabet = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "!!!!"]);
        expect(badAlphabet[0]).toMatchObject({ ok: false, code: "validation" });
        const badLength = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "aGVsbG8"]);
        expect(badLength[0]).toMatchObject({ ok: false, code: "validation" });
        const badOffset = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", null, "aGVsbG8="]);
        expect(badOffset[0]).toMatchObject({ ok: false, code: "validation" });

        const maxChars = Math.ceil(MAX_DATA_CHUNK_BYTES / 3) * 4;
        const tooLong = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "A".repeat(maxChars + 4)]);
        expect(tooLong[0]).toMatchObject({ ok: false, code: "validation" });
        const decodesTooLarge = await invoke(stackDataHandlers.writeStackDataChunk, ctx, ["demo", "data.bin", 0, "A".repeat(maxChars)]);
        expect(decodesTooLarge[0]).toMatchObject({ ok: false, code: "validation" });

        expect(fileService.writeStackDataChunk).toHaveBeenCalledTimes(1);
    });
});
