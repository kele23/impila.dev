import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fsAsync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileApiError, FileService, MAX_DATA_CHUNK_BYTES, MAX_DATA_LIST_ENTRIES, type StackDataEntry } from "./files";
import type { StackService } from "./stacks";

const dirs: string[] = [];

async function makeService() {
    const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-stack-data-"));
    dirs.push(dir);
    const stackService = { validateCanonicalWrite: vi.fn(() => true) };
    const service = new FileService(dir, stackService as unknown as StackService);
    return { dir, service, stackService };
}

afterEach(async () => {
    for (const dir of dirs.splice(0)) {
        await fsAsync.rm(dir, { recursive: true, force: true });
    }
});

describe("FileService.listStackDataDir", () => {
    it("classifies files, directories, symlinks and other entries without following symlinks", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(path.join(stack, "dir-a"), { recursive: true });
        await fsAsync.mkdir(path.join(stack, "dir-b"), { recursive: true });
        await fsAsync.writeFile(path.join(stack, "file-a.txt"), "hello");
        await fsAsync.writeFile(path.join(stack, "file-b.txt"), "xy");
        await fsAsync.symlink("file-a.txt", path.join(stack, "link"));
        const windows = process.platform === "win32";
        if (!windows) {
            execFileSync("mkfifo", [path.join(stack, "pipe")]);
        }

        const result = await service.listStackDataDir("web", "");
        expect(result.truncated).toBe(false);
        const expected: StackDataEntry[] = [
            { name: "dir-a", type: "directory", size: 0 },
            { name: "dir-b", type: "directory", size: 0 },
            { name: "file-a.txt", type: "file", size: 5 },
            { name: "file-b.txt", type: "file", size: 2 },
            { name: "link", type: "symlink", size: 0 },
        ];
        if (!windows) {
            expected.push({ name: "pipe", type: "other", size: 0 });
        }
        expect(result.entries).toEqual(expected);
    });

    it("lists subdirectories and refuses non-directories", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(path.join(stack, "nested", "deep"), { recursive: true });
        await fsAsync.writeFile(path.join(stack, "nested", "deep", "x.bin"), "abc");

        const result = await service.listStackDataDir("web", "nested/deep");
        expect(result.entries).toEqual([{ name: "x.bin", type: "file", size: 3 }]);
        await expect(service.listStackDataDir("web", "nested/deep/x.bin")).rejects.toMatchObject({ code: "notDirectory" });
        await expect(service.listStackDataDir("web", "../escape")).rejects.toBeInstanceOf(FileApiError);
    });

    it("limits the number of entries and reports truncation", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);
        const names = Array.from({ length: MAX_DATA_LIST_ENTRIES + 1 }, (_, i) => "f" + String(i).padStart(5, "0"));
        for (let i = 0; i < names.length; i += 200) {
            await Promise.all(names.slice(i, i + 200).map((name) => fsAsync.writeFile(path.join(stack, name), "")));
        }

        const result = await service.listStackDataDir("web", "");
        expect(result.truncated).toBe(true);
        expect(result.entries).toHaveLength(MAX_DATA_LIST_ENTRIES);
        const sortedNames = result.entries.map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
        expect(result.entries.map((entry) => entry.name)).toEqual(sortedNames);
    }, 60_000);
});

describe("FileService.readStackDataChunk", () => {
    it("reads chunks at offsets and stops at EOF", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);
        await fsAsync.writeFile(path.join(stack, "data.bin"), Buffer.from("0123456789"));

        const first = await service.readStackDataChunk("web", "data.bin", 0, 4);
        expect(Buffer.isBuffer(first.data)).toBe(true);
        expect(first.size).toBe(10);
        expect(first.data.toString()).toBe("0123");

        const middle = await service.readStackDataChunk("web", "data.bin", 4, 100);
        expect(middle.size).toBe(10);
        expect(middle.data.toString()).toBe("456789");

        const eof = await service.readStackDataChunk("web", "data.bin", 10, 4);
        expect(eof.size).toBe(10);
        expect(eof.data).toHaveLength(0);
    });

    it("rejects invalid offsets, invalid lengths, directories and symlinks", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(path.join(stack, "dir"), { recursive: true });
        await fsAsync.writeFile(path.join(stack, "data.bin"), "abc");
        await fsAsync.symlink("data.bin", path.join(stack, "link.bin"));

        await expect(service.readStackDataChunk("web", "data.bin", -1, 1)).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.readStackDataChunk("web", "data.bin", 1.5, 1)).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.readStackDataChunk("web", "data.bin", 4, 1)).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.readStackDataChunk("web", "data.bin", 0, 0)).rejects.toMatchObject({ code: "invalidLength" });
        await expect(service.readStackDataChunk("web", "data.bin", 0, -1)).rejects.toMatchObject({ code: "invalidLength" });
        await expect(service.readStackDataChunk("web", "data.bin", 0, MAX_DATA_CHUNK_BYTES + 1)).rejects.toMatchObject({
            code: "invalidLength",
        });
        await expect(service.readStackDataChunk("web", "link.bin", 0, 1)).rejects.toMatchObject({ code: "notFile" });
        await expect(service.readStackDataChunk("web", "dir", 0, 1)).rejects.toMatchObject({ code: "notFile" });
        await expect(service.readStackDataChunk("web", "../escape", 0, 1)).rejects.toBeInstanceOf(FileApiError);
    });
});

describe("FileService.writeStackDataChunk", () => {
    it("creates a nested file and appends chunks in order", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);

        const first = await service.writeStackDataChunk("web", "sub/data.bin", 0, Buffer.from("hello"));
        expect(first).toEqual({ size: 5 });
        const second = await service.writeStackDataChunk("web", "sub/data.bin", 5, Buffer.from(" world"));
        expect(second).toEqual({ size: 11 });
        expect(await fsAsync.readFile(path.join(stack, "sub", "data.bin"), "utf8")).toBe("hello world");

        const empty = await service.writeStackDataChunk("web", "empty.bin", 0, new Uint8Array(0));
        expect(empty).toEqual({ size: 0 });
        expect((await fsAsync.stat(path.join(stack, "empty.bin"))).size).toBe(0);
    });

    it("refuses to overwrite on exclusive create and rejects unexpected offsets", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);
        await service.writeStackDataChunk("web", "data.bin", 0, Buffer.from("abc"));

        await expect(service.writeStackDataChunk("web", "data.bin", 0, Buffer.from("z"))).rejects.toMatchObject({ code: "exists" });
        expect(await fsAsync.readFile(path.join(stack, "data.bin"), "utf8")).toBe("abc");

        await expect(service.writeStackDataChunk("web", "data.bin", 2, Buffer.from("z"))).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.writeStackDataChunk("web", "data.bin", 4, Buffer.from("z"))).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.writeStackDataChunk("web", "missing.bin", 1, Buffer.from("z"))).rejects.toMatchObject({ code: "notFound" });
        await expect(service.writeStackDataChunk("web", "data.bin", -1, Buffer.from("z"))).rejects.toMatchObject({ code: "invalidOffset" });
        await expect(service.writeStackDataChunk("web", "data.bin", 1.5, Buffer.from("z"))).rejects.toMatchObject({
            code: "invalidOffset",
        });
        expect(await fsAsync.readFile(path.join(stack, "data.bin"), "utf8")).toBe("abc");
    });

    it("rejects traversal, root targets, invalid names, non-byte payloads and oversized chunks", async () => {
        const { dir, service } = await makeService();
        await fsAsync.mkdir(path.join(dir, "web"));

        await expect(service.writeStackDataChunk("web", "../escape.bin", 0, Buffer.from("x"))).rejects.toMatchObject({ code: "traversal" });
        await expect(service.writeStackDataChunk("web", ".", 0, Buffer.from("x"))).rejects.toMatchObject({ code: "invalidName" });
        await expect(service.writeStackDataChunk("web", "", 0, Buffer.from("x"))).rejects.toMatchObject({ code: "invalidName" });
        await expect(service.writeStackDataChunk("web", "dir/", 0, Buffer.from("x"))).rejects.toMatchObject({ code: "invalidName" });
        await expect(service.writeStackDataChunk("web", "bad\0name", 0, Buffer.from("x"))).rejects.toMatchObject({ code: "invalidName" });
        await expect(service.writeStackDataChunk("web", "data.bin", 0, "text")).rejects.toMatchObject({ code: "invalidContent" });
        await expect(service.writeStackDataChunk("web", "data.bin", 0, Buffer.alloc(MAX_DATA_CHUNK_BYTES + 1))).rejects.toMatchObject({
            code: "tooLarge",
        });
        expect(await fsAsync.stat(path.join(dir, "web", "data.bin")).catch(() => null)).toBeNull();
    });
});

describe("FileService.ensureStackDataDir", () => {
    it("creates nested directories and is idempotent", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);

        await service.ensureStackDataDir("web", "a/b/c");
        expect((await fsAsync.stat(path.join(stack, "a", "b", "c"))).isDirectory()).toBe(true);
        await service.ensureStackDataDir("web", "a/b/c");
        await fsAsync.mkdir(path.join(stack, "empty"));
        await service.ensureStackDataDir("web", "empty");
        expect((await fsAsync.stat(path.join(stack, "empty"))).isDirectory()).toBe(true);
        await service.ensureStackDataDir("web", ".");

        await expect(service.ensureStackDataDir("web", "")).rejects.toMatchObject({ code: "invalidName" });
        await expect(service.ensureStackDataDir("web", "bad\0dir")).rejects.toMatchObject({ code: "invalidName" });
    });

    it("rejects an existing file path and traversal", async () => {
        const { dir, service } = await makeService();
        const stack = path.join(dir, "web");
        await fsAsync.mkdir(stack);
        await fsAsync.writeFile(path.join(stack, "file.txt"), "x");

        await expect(service.ensureStackDataDir("web", "file.txt")).rejects.toMatchObject({
            code: "notDirectory",
            message: "Not a directory",
        });
        await expect(service.ensureStackDataDir("web", "file.txt/nested")).rejects.toMatchObject({ code: "notDirectory" });
        await expect(service.ensureStackDataDir("web", "../escape")).rejects.toMatchObject({ code: "traversal" });
    });
});
