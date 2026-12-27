import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUNNING } from "../../common/util-common";
import type { Runtime } from "../runtime";
import { getLocalOpsInventory, getOpsInventory } from "./ops-inventory";

const tempDirs: string[] = [];

afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-ops-inventory-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    const stacksDir = path.join(root, "stacks");
    const backupDir = path.join(root, "backups");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(stacksDir);
    fs.mkdirSync(backupDir);
    return { root, dataDir, stacksDir, backupDir };
}

function makeRuntime(overrides: Record<string, unknown> = {}) {
    const dirs = makeDirs();
    const getStackList = vi.fn(async () => new Map<string, unknown>());
    const peersList = vi.fn((): Array<Record<string, unknown>> => []);
    const getStatus = vi.fn((_nodeId: string): string => "offline");
    const call = vi.fn();
    const getLocalInfo = vi.fn(() => ({ nodeId: "local-node", name: "Local Node" }));
    const runtime = {
        config: { dataDir: dirs.dataDir, stacksDir: dirs.stacksDir, backupDir: dirs.backupDir },
        stackService: { getStackList },
        nodeIdentity: { getLocalInfo },
        packageVersion: "1.5.0",
        peers: { list: peersList },
        peerManager: { getStatus, call },
        ...overrides,
    } as unknown as Runtime;
    return { runtime, dirs, getStackList, peersList, getStatus, call, getLocalInfo };
}

function peerRow(overrides: Record<string, unknown>) {
    return {
        node_id: "peer-a",
        name: "Peer A",
        remote_name: null,
        remote_version: "1.4.0",
        ...overrides,
    };
}

describe("ops inventory", () => {
    it("builds local capacity inventory from os, disk and stack counts", async () => {
        const ctx = makeRuntime();
        ctx.getStackList.mockResolvedValue(
            new Map<string, unknown>([
                ["running-a", { status: RUNNING }],
                ["running-b", { _status: RUNNING }],
                ["stopped", { status: 4 }],
            ]),
        );
        const inventory = await getLocalOpsInventory(ctx.runtime);
        expect(inventory.nodeId).toBe("local-node");
        expect(inventory.name).toBe("Local Node");
        expect(inventory.status).toBe("local");
        expect(inventory.hostname).toBe(os.hostname());
        expect(inventory.platform).toBe(os.platform());
        expect(inventory.cpus).toBe(os.cpus().length);
        expect(inventory.cpuModel).toBe(os.cpus()[0]?.model ?? "");
        expect(typeof inventory.load1).toBe("number");
        expect(inventory.totalMemBytes).toBeGreaterThan(0);
        expect(inventory.freeMemBytes).toBeGreaterThan(0);
        expect(inventory.uptimeSeconds).toBeGreaterThanOrEqual(0);
        expect(inventory.stacks).toBe(3);
        expect(inventory.runningStacks).toBe(2);
        expect(inventory.version).toBe("1.5.0");
        expect(inventory.disk.map((disk) => disk.path)).toEqual([ctx.dirs.dataDir, ctx.dirs.stacksDir, ctx.dirs.backupDir]);
        for (const disk of inventory.disk) {
            expect(disk.totalBytes).toBeGreaterThan(0);
            expect(disk.freeBytes).toBeGreaterThanOrEqual(0);
            expect(disk.usedPercent).toBeGreaterThanOrEqual(0);
            expect(disk.usedPercent).toBeLessThanOrEqual(100);
        }

        // Duplicate paths are reported once.
        const same = makeRuntime();
        const dirs = same.dirs;
        const duplicateRuntime = {
            ...same.runtime,
            config: { dataDir: dirs.dataDir, stacksDir: dirs.dataDir, backupDir: dirs.dataDir },
        } as unknown as Runtime;
        const deduped = await getLocalOpsInventory(duplicateRuntime);
        expect(deduped.disk.map((disk) => disk.path)).toEqual([dirs.dataDir]);
    });

    it("degrades local counts and identity when services fail", async () => {
        const ctx = makeRuntime({
            stackService: {
                getStackList: vi.fn(async () => {
                    throw new Error("docker unavailable");
                }),
            },
            nodeIdentity: {
                getLocalInfo: vi.fn(() => {
                    throw new Error("identity unavailable");
                }),
            },
            packageVersion: undefined,
        });
        const inventory = await getLocalOpsInventory(ctx.runtime);
        expect(inventory.nodeId).toBe("local");
        expect(inventory.stacks).toBe(0);
        expect(inventory.runningStacks).toBe(0);
        expect(inventory.version).toBeNull();
    });

    it("maps online peers, keeps offline peers reduced and marks unreachable/older peers", async () => {
        const ctx = makeRuntime();
        ctx.getStackList.mockResolvedValue(new Map([["demo", { status: RUNNING }]]));
        ctx.peersList.mockReturnValue([
            peerRow({ node_id: "peer-a", name: "Peer A" }),
            peerRow({ node_id: "peer-b", name: "Peer B", remote_version: "1.2.0" }),
            peerRow({ node_id: "peer-c", name: "Peer C", remote_version: "1.3.0" }),
            peerRow({ node_id: "peer-d", name: "Peer D", remote_version: "1.1.0" }),
        ]);
        ctx.getStatus.mockImplementation((nodeId: string) => {
            if (nodeId === "peer-a" || nodeId === "peer-c" || nodeId === "peer-d") {
                return "online";
            }
            return "offline";
        });
        ctx.call.mockImplementation(
            (peerNodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void, timeoutMs?: number) => {
                expect(event).toBe("nodeInventory");
                expect(args).toEqual([]);
                expect(timeoutMs).toBe(15000);
                if (peerNodeId === "peer-a") {
                    onReply([
                        {
                            ok: true,
                            inventory: {
                                nodeId: "peer-a",
                                name: "Peer A Remote",
                                status: "local",
                                hostname: "host-a",
                                platform: "linux",
                                cpus: 8,
                                cpuModel: "Ryzen",
                                load1: 1.5,
                                totalMemBytes: 1000,
                                freeMemBytes: 500,
                                uptimeSeconds: 42,
                                disk: [{ path: "/x", totalBytes: 100, freeBytes: 40, usedPercent: 60 }],
                                stacks: 4,
                                runningStacks: 2,
                                version: "1.4.0",
                            },
                        },
                    ]);
                    return;
                }
                if (peerNodeId === "peer-c") {
                    onReply([{ ok: false, msg: "Node call timed out" }]);
                    return;
                }
                onReply([{ ok: false, msg: "Event not allowed over peer tunnel: nodeInventory" }]);
            },
        );

        const inventory = await getOpsInventory(ctx.runtime);
        expect(inventory.map((node) => node.nodeId)).toEqual(["local-node", "peer-a", "peer-b", "peer-c", "peer-d"]);
        const [local, online, offline, unreachable, older] = inventory;
        expect(local.status).toBe("local");
        expect(local.stacks).toBe(1);
        expect(local.runningStacks).toBe(1);

        expect(online).toEqual({
            nodeId: "peer-a",
            name: "Peer A Remote",
            status: "online",
            hostname: "host-a",
            platform: "linux",
            cpus: 8,
            cpuModel: "Ryzen",
            load1: 1.5,
            totalMemBytes: 1000,
            freeMemBytes: 500,
            uptimeSeconds: 42,
            disk: [{ path: "/x", totalBytes: 100, freeBytes: 40, usedPercent: 60 }],
            stacks: 4,
            runningStacks: 2,
            version: "1.4.0",
        });
        expect(offline).toMatchObject({
            nodeId: "peer-b",
            name: "Peer B",
            status: "offline",
            hostname: "",
            platform: "",
            cpus: 0,
            cpuModel: "",
            load1: 0,
            totalMemBytes: 0,
            freeMemBytes: 0,
            uptimeSeconds: 0,
            disk: [],
            stacks: 0,
            runningStacks: 0,
            version: "1.2.0",
        });
        expect(unreachable).toMatchObject({ nodeId: "peer-c", status: "unreachable", cpus: 0, stacks: 0, version: "1.3.0" });
        expect(older).toMatchObject({ nodeId: "peer-d", status: "online", cpus: 0, stacks: 0, version: "1.1.0" });
        expect(ctx.call).toHaveBeenCalledTimes(3);
        expect(ctx.call.mock.calls.map((call) => call[0])).toEqual(["peer-a", "peer-c", "peer-d"]);
    });

    it("reports malformed peer replies as unreachable and tolerates peer service errors", async () => {
        const ctx = makeRuntime();
        ctx.peersList.mockReturnValue([peerRow({ node_id: "peer-a", name: "Peer A" })]);
        ctx.getStatus.mockReturnValue("online");
        ctx.call.mockImplementation((_peer: string, _event: string, _args: unknown[], onReply: (args: unknown[]) => void) => {
            onReply([{ ok: true }]);
        });
        let inventory = await getOpsInventory(ctx.runtime);
        expect(inventory[1]).toMatchObject({ nodeId: "peer-a", status: "unreachable", stacks: 0 });

        ctx.peersList.mockReturnValue([peerRow({ node_id: "peer-b", name: "Peer B" })]);
        ctx.getStatus.mockImplementation(() => {
            throw new Error("status failed");
        });
        inventory = await getOpsInventory(ctx.runtime);
        expect(inventory[1]).toMatchObject({ nodeId: "peer-b", status: "offline", stacks: 0 });

        ctx.peersList.mockImplementation(() => {
            throw new Error("peers unavailable");
        });
        inventory = await getOpsInventory(ctx.runtime);
        expect(inventory).toHaveLength(1);
        expect(inventory[0].status).toBe("local");
    });
});
