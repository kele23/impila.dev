import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "../../common/log-rotation";
import { FileService } from "./files";
import type { StackService } from "./stacks";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeFiles() {
    const stacksDir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-files-log-rotation-"));
    tempDirs.push(stacksDir);
    const stackDir = path.join(stacksDir, "demo");
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, "compose.yaml"), "services:\n  web:\n    image: nginx\n");
    fs.writeFileSync(path.join(stackDir, "notes.txt"), "hello");
    fs.writeFileSync(path.join(stackDir, LOG_ROTATION_OVERRIDE_FILENAME), "services: {}\n");
    fs.writeFileSync(path.join(stackDir, LOG_ROTATION_TEMP_PREFIX + "123-1"), "partial\n");
    return { files: new FileService(stacksDir, {} as StackService), stackDir };
}

async function expectReserved(promise: Promise<unknown>): Promise<void> {
    await expect(promise).rejects.toMatchObject({ code: "reservedName" });
}

describe("generated log rotation override visibility", () => {
    it("hides the generated override from file and data listings", async () => {
        const { files } = makeFiles();
        const listed = await files.listDir("demo", "");
        expect(listed.entries.map((entry) => entry.name)).toEqual(["compose.yaml", "notes.txt"]);
        const data = await files.listStackDataDir("demo", "");
        expect(data.entries.map((entry) => entry.name)).toEqual(["compose.yaml", "notes.txt"]);
    });

    it("refuses to read, write, create, rename or delete the generated override", async () => {
        const { files } = makeFiles();
        await expectReserved(files.read("demo", LOG_ROTATION_OVERRIDE_FILENAME));
        await expectReserved(files.write("demo", LOG_ROTATION_OVERRIDE_FILENAME, "x", undefined, { userId: 1 }));
        await expectReserved(files.create("demo", LOG_ROTATION_OVERRIDE_FILENAME, { userId: 1 }));
        await expectReserved(files.rename("demo", "notes.txt", LOG_ROTATION_OVERRIDE_FILENAME, { userId: 1 }));
        await expectReserved(files.rename("demo", LOG_ROTATION_OVERRIDE_FILENAME, "other.txt", { userId: 1 }));
        await expectReserved(files.delete("demo", LOG_ROTATION_OVERRIDE_FILENAME, { userId: 1 }));
        await expectReserved(files.readStackDataChunk("demo", LOG_ROTATION_OVERRIDE_FILENAME, 0, 10));
        await expectReserved(files.writeStackDataChunk("demo", LOG_ROTATION_OVERRIDE_FILENAME, 0, new Uint8Array([1])));
    });

    it("normalizes ./, backslashes, parent segments and case before checking reserved names", async () => {
        const { files } = makeFiles();
        const variants = [
            "./" + LOG_ROTATION_OVERRIDE_FILENAME,
            "sub/../" + LOG_ROTATION_OVERRIDE_FILENAME,
            ".\\" + LOG_ROTATION_OVERRIDE_FILENAME,
            LOG_ROTATION_OVERRIDE_FILENAME.toUpperCase(),
            "./" + LOG_ROTATION_TEMP_PREFIX + "123-1",
        ];
        for (const rel of variants) {
            await expectReserved(files.read("demo", rel));
            await expectReserved(files.write("demo", rel, "x", undefined, { userId: 1 }));
            await expectReserved(files.create("demo", rel, { userId: 1 }));
            await expectReserved(files.delete("demo", rel, { userId: 1 }));
            await expectReserved(files.rename("demo", "notes.txt", rel, { userId: 1 }));
        }
    });
});
