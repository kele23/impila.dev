import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult } from "./commands";
import { runCommand } from "./commands";
import type { SettingsService } from "./settings";
import { StackService } from "./stacks";
import type { TerminalService } from "./terminals";

vi.mock("./commands", () => ({ runCommand: vi.fn() }));

const tempDirs: string[] = [];

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        ...overrides,
    };
}

function makeStackDir(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-stacks-self-filter-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, "compose.yaml"), "services: {}\n");
    return dir;
}

const mockedRunCommand = vi.mocked(runCommand);

beforeEach(() => {
    mockedRunCommand.mockReset();
    mockedRunCommand.mockImplementation(async (_file, args) => {
        if (args[0] === "inspect") {
            return result({ stdout: "impila\n" });
        }
        if (args[0] === "compose" && args[1] === "ls") {
            return result({
                stdout: JSON.stringify([
                    { Name: "impila", Status: "running(1)" },
                    { Name: "external", Status: "running(1)" },
                ]),
            });
        }
        return result({ code: 1 });
    });
});

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

describe("StackService.getStackList", () => {
    it("hides the Compose project that runs Impila itself", async () => {
        const dir = makeStackDir("managed");
        fs.mkdirSync(path.join(dir, "impila"));
        fs.writeFileSync(path.join(dir, "impila", "compose.yaml"), "services: {}\n");
        const service = new StackService(dir, {} as TerminalService, {} as SettingsService);

        const stacks = await service.getStackList();

        expect(Array.from(stacks.keys()).sort()).toEqual(["external", "managed"]);
    });
});
