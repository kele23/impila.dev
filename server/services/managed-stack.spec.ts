import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATEWAY_STACK_NAME } from "../../common/gateway";
import type { SettingsService } from "./settings";
import { StackService, Stack } from "./stacks";
import type { TerminalService, TerminalSink } from "./terminals";
import { FileService } from "./files";
import { ManagedStackError, readManagedStackMarker, writeManagedStackMarker } from "./managed-stack";
import { runStackExec } from "../mcp/operations";

const tempDirs: string[] = [];
const sink = { endpoint: "" } as TerminalSink;

function makeStacksDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-managed-stack-"));
    tempDirs.push(dir);
    return dir;
}

function makeService(dir: string): StackService {
    return new StackService(dir, { getTerminal: () => undefined } as unknown as TerminalService, {} as SettingsService);
}

function addManagedGateway(dir: string): Stack {
    const stackDir = path.join(dir, GATEWAY_STACK_NAME);
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, "compose.yaml"), "services: {}\n");
    writeManagedStackMarker(stackDir, {
        managed: true,
        kind: "gateway",
        version: "1.0.0",
        createdAt: "2026-01-01T00:00:00.000Z",
    });
    const service = makeService(dir);
    return new Stack(service, GATEWAY_STACK_NAME);
}

afterEach(() => {
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

describe("managed stacks", () => {
    it("reads the marker and exposes managedKind in stack DTOs", () => {
        const dir = makeStacksDir();
        const stack = addManagedGateway(dir);
        expect(readManagedStackMarker(stack.path)).toMatchObject({ managed: true, kind: "gateway", version: "1.0.0" });
        expect(stack.toSimpleJSON("")).toMatchObject({ name: GATEWAY_STACK_NAME, managedKind: "gateway" });
        fs.writeFileSync(path.join(stack.path, ".impila-managed.json"), "{broken", "utf8");
        expect(readManagedStackMarker(stack.path)).toBeNull();
        expect(stack.toSimpleJSON("")).toMatchObject({ managedKind: null });
    });

    it("rejects every lifecycle mutation of the managed stack", async () => {
        const dir = makeStacksDir();
        const stack = addManagedGateway(dir);
        const attempts: Array<() => Promise<unknown>> = [
            () => stack.save(false),
            () => stack.deploy(sink),
            () => stack.delete(sink),
            () => stack.start(sink),
            () => stack.stop(sink),
            () => stack.restart(sink),
            () => stack.down(sink),
            () => stack.update(sink),
            () => stack.startService(sink, "gateway"),
            () => stack.stopService(sink, "gateway"),
            () => stack.restartService(sink, "gateway"),
            () => stack.joinContainerTerminal(sink, "gateway", "sh"),
        ];
        for (const attempt of attempts) {
            await expect(attempt()).rejects.toThrow(ManagedStackError);
        }
        await expect(runStackExec(stack, { service: "gateway", command: "true" })).rejects.toThrow(/managed by Impila/);
        expect(fs.existsSync(path.join(stack.path, "compose.yaml"))).toBe(true);
    });

    it("keeps normal stacks mutable and accepts the marker format", async () => {
        const dir = makeStacksDir();
        fs.mkdirSync(path.join(dir, "app"));
        fs.writeFileSync(path.join(dir, "app", "compose.yaml"), "services: {}\n");
        const service = makeService(dir);
        const stack = new Stack(service, "app");
        await stack.save(false);
        expect(stack.toSimpleJSON("")).toMatchObject({ managedKind: null });
    });

    it("rejects creating or importing a stack with the reserved gateway name", async () => {
        const dir = makeStacksDir();
        const service = makeService(dir);
        const stack = new Stack(service, GATEWAY_STACK_NAME, "services: {}\n", "");
        await expect(stack.save(true)).rejects.toThrow(/reserved for the Impila managed gateway/);
        expect(fs.existsSync(path.join(dir, GATEWAY_STACK_NAME))).toBe(false);

        const files = new FileService(dir, service);
        await expect(files.importStack(GATEWAY_STACK_NAME, { "compose.yaml": "services: {}\n" }, { userId: 1 })).rejects.toThrow(
            /reserved for the Impila managed gateway/,
        );
    });

    it("rejects file and data mutations inside the managed stack", async () => {
        const dir = makeStacksDir();
        const stack = addManagedGateway(dir);
        const service = makeService(dir);
        const files = new FileService(dir, service);
        const actor = { userId: 1 };
        await expect(files.write(stack.name, "compose.yaml", "services: {}\n", undefined, actor)).rejects.toThrow(ManagedStackError);
        await expect(files.create(stack.name, "new.txt", actor)).rejects.toThrow(ManagedStackError);
        await expect(files.delete(stack.name, "compose.yaml", actor)).rejects.toThrow(ManagedStackError);
        await expect(files.removeStackDir(stack.name)).rejects.toThrow(ManagedStackError);
        await expect(files.ensureStackDataDir(stack.name, "data")).rejects.toThrow(ManagedStackError);
        expect(fs.existsSync(path.join(stack.path, "compose.yaml"))).toBe(true);
    });
});
