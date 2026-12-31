import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fsAsync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../log";
import { FileApiError, FileService, MAX_IMPORT_FILES } from "./files";
import type { StackService } from "./stacks";

const dirs: string[] = [];

async function makeService() {
    const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "impila-stack-import-"));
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

describe("FileService.importStack", () => {
    it("attributes imports without a user to the system actor", async () => {
        const { service } = await makeService();
        const info = vi.spyOn(log, "info").mockImplementation(() => {});
        try {
            await service.importStack("web", { "compose.yaml": "services: {}\n" }, { userId: null });
            expect(info).toHaveBeenCalledWith("file", "Stack imported by system: web");
        } finally {
            info.mockRestore();
        }
    });

    it("imports a stack directory atomically with nested files", async () => {
        const { dir, service, stackService } = await makeService();
        await service.importStack("web", { "compose.yaml": "services: {}\n", ".env": "A=1\n", "conf/app.conf": "x=1\n" }, { userId: 7 });
        expect(await fsAsync.readFile(path.join(dir, "web", "compose.yaml"), "utf8")).toBe("services: {}\n");
        expect(await fsAsync.readFile(path.join(dir, "web", ".env"), "utf8")).toBe("A=1\n");
        expect(await fsAsync.readFile(path.join(dir, "web", "conf", "app.conf"), "utf8")).toBe("x=1\n");
        expect(stackService.validateCanonicalWrite).toHaveBeenCalledWith("web", "compose.yaml", "services: {}\n");
        expect(stackService.validateCanonicalWrite).toHaveBeenCalledWith("web", ".env", "A=1\n");
    });

    it("refuses to overwrite an existing stack", async () => {
        const { dir, service } = await makeService();
        await service.importStack("web", { "compose.yaml": "services: {}\n" }, { userId: 1 });
        await expect(service.importStack("web", { "compose.yaml": "services: { other: {} }\n" }, { userId: 1 })).rejects.toMatchObject({
            code: "exists",
        });
        expect(await fsAsync.readFile(path.join(dir, "web", "compose.yaml"), "utf8")).toBe("services: {}\n");
    });

    it("rejects traversal, missing compose files and oversized payloads before creating the directory", async () => {
        const { dir, service } = await makeService();
        await expect(
            service.importStack("web", { "compose.yaml": "services: {}\n", "../escape": "x" }, { userId: 1 }),
        ).rejects.toBeInstanceOf(FileApiError);
        expect(await fsAsync.stat(path.join(dir, "web")).catch(() => null)).toBeNull();

        await expect(service.importStack("web", { "notes.txt": "x" }, { userId: 1 })).rejects.toMatchObject({ code: "invalidPayload" });
        await expect(
            service.importStack("web", { "compose.yaml": "services: {}\n", "a.txt": "x", "a.txt/nested": "y" }, { userId: 1 }),
        ).rejects.toBeTruthy();
        expect(await fsAsync.stat(path.join(dir, "web")).catch(() => null)).toBeNull();

        const tooMany: Record<string, string> = { "compose.yaml": "services: {}\n" };
        for (let i = 0; i < MAX_IMPORT_FILES; i++) {
            tooMany["f" + i + ".txt"] = "x";
        }
        await expect(service.importStack("web", tooMany, { userId: 1 })).rejects.toMatchObject({ code: "tooLarge" });

        await expect(
            service.importStack("web", { "compose.yaml": "services: {}\n", "big.txt": "x".repeat(4 * 1024 * 1024 + 1) }, { userId: 1 }),
        ).rejects.toMatchObject({ code: "tooLarge" });
    });

    it("cleans up the partial directory if a write fails mid-import", async () => {
        const { dir, service } = await makeService();
        await expect(
            service.importStack("web", { "compose.yaml": "services: {}\n", "a.txt": "x", "a.txt/nested.yaml": "y" }, { userId: 1 }),
        ).rejects.toBeTruthy();
        expect(await fsAsync.stat(path.join(dir, "web")).catch(() => null)).toBeNull();
    });

    it("removes a stack directory without Docker", async () => {
        const { dir, service } = await makeService();
        await service.importStack("web", { "compose.yaml": "services: {}\n", "sub/file.txt": "x" }, { userId: 1 });
        await service.removeStackDir("web");
        expect(await fsAsync.stat(path.join(dir, "web")).catch(() => null)).toBeNull();
    });
});
