import { promises as fsAsync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RUNNING } from "../../common/util-common";
import type { PeerRow } from "../db/repositories";
import { log } from "../log";
import type { Runtime } from "../runtime";
import type { OpsInventoryDisk, OpsInventoryNode } from "./ops-types";

const PEER_INVENTORY_TIMEOUT_MS = 15_000;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOr(value: unknown, fallback: string): string {
    return typeof value === "string" ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

async function readDisk(pathValue: string): Promise<OpsInventoryDisk | null> {
    try {
        const stats = await fsAsync.statfs(pathValue);
        const bsize = Number(stats.bsize);
        const totalBytes = Number(stats.blocks) * bsize;
        const rawFree = (stats as unknown as { bavail?: number | bigint; bfree?: number | bigint }).bavail;
        const freeBlocks = rawFree !== undefined ? Number(rawFree) : Number(stats.bfree);
        const freeBytes = freeBlocks * bsize;
        if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) {
            return null;
        }
        const usedPercent = Math.max(0, Math.min(100, ((totalBytes - freeBytes) / totalBytes) * 100));
        return { path: pathValue, totalBytes, freeBytes, usedPercent };
    } catch (error) {
        log.debug("ops", "Failed to inspect disk " + pathValue + ": " + messageOf(error));
        return null;
    }
}

async function collectDisks(paths: string[]): Promise<OpsInventoryDisk[]> {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const entry of paths) {
        if (typeof entry !== "string" || entry.length === 0) {
            continue;
        }
        const resolved = path.resolve(entry);
        if (seen.has(resolved)) {
            continue;
        }
        seen.add(resolved);
        unique.push(entry);
    }
    const disks = await Promise.all(unique.map((entry) => readDisk(entry)));
    return disks.filter((disk): disk is OpsInventoryDisk => disk !== null);
}

async function countLocalStacks(runtime: Runtime): Promise<{ stacks: number; running: number }> {
    try {
        const stackList = await runtime.stackService.getStackList();
        let running = 0;
        for (const stack of stackList.values()) {
            const candidate = stack as unknown as { status?: number; _status?: number };
            const status = typeof candidate.status === "number" ? candidate.status : candidate._status;
            if (status === RUNNING) {
                running += 1;
            }
        }
        return { stacks: stackList.size, running };
    } catch (error) {
        log.warn("ops", "Failed to count stacks for inventory: " + messageOf(error));
        return { stacks: 0, running: 0 };
    }
}

function localIdentity(runtime: Runtime): { nodeId: string; name: string } {
    try {
        const info = runtime.nodeIdentity.getLocalInfo();
        return { nodeId: info.nodeId, name: info.name };
    } catch {
        return { nodeId: "local", name: os.hostname() || "Local" };
    }
}

export async function getLocalOpsInventory(runtime: Runtime): Promise<OpsInventoryNode> {
    const identity = localIdentity(runtime);
    const cpus = os.cpus();
    const counts = await countLocalStacks(runtime);
    const disks = await collectDisks([runtime.config.dataDir, runtime.config.stacksDir, runtime.config.backupDir]);
    const load = os.loadavg();
    return {
        nodeId: identity.nodeId,
        name: identity.name,
        status: "local",
        hostname: os.hostname(),
        platform: os.platform(),
        cpus: cpus.length,
        cpuModel: cpus[0]?.model ?? "",
        load1: typeof load[0] === "number" && Number.isFinite(load[0]) ? load[0] : 0,
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem(),
        uptimeSeconds: os.uptime(),
        disk: disks,
        stacks: counts.stacks,
        runningStacks: counts.running,
        version: typeof runtime.packageVersion === "string" && runtime.packageVersion ? runtime.packageVersion : null,
    };
}

function peerDisplayName(peer: PeerRow): string {
    if (typeof peer.name === "string" && peer.name.length > 0) {
        return peer.name;
    }
    if (typeof peer.remote_name === "string" && peer.remote_name.length > 0) {
        return peer.remote_name;
    }
    return peer.node_id;
}

function reducedPeerInventory(peer: PeerRow, status: "online" | "offline" | "unreachable", name?: string): OpsInventoryNode {
    return {
        nodeId: peer.node_id,
        name: name && name.length > 0 ? name : peerDisplayName(peer),
        status,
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
        version: peer.remote_version ?? null,
    };
}

function mapPeerInventory(peer: PeerRow, raw: Record<string, unknown>): OpsInventoryNode {
    const rawDisk = Array.isArray(raw.disk) ? raw.disk : [];
    const disk: OpsInventoryDisk[] = [];
    for (const entry of rawDisk) {
        if (!isPlainObject(entry) || typeof entry.path !== "string") {
            continue;
        }
        disk.push({
            path: entry.path,
            totalBytes: numberOr(entry.totalBytes, 0),
            freeBytes: numberOr(entry.freeBytes, 0),
            usedPercent: numberOr(entry.usedPercent, 0),
        });
    }
    return {
        nodeId: peer.node_id,
        name: stringOr(raw.name, peerDisplayName(peer)),
        status: "online",
        hostname: stringOr(raw.hostname, ""),
        platform: stringOr(raw.platform, ""),
        cpus: numberOr(raw.cpus, 0),
        cpuModel: stringOr(raw.cpuModel, ""),
        load1: numberOr(raw.load1, 0),
        totalMemBytes: numberOr(raw.totalMemBytes, 0),
        freeMemBytes: numberOr(raw.freeMemBytes, 0),
        uptimeSeconds: numberOr(raw.uptimeSeconds, 0),
        disk,
        stacks: numberOr(raw.stacks, 0),
        runningStacks: numberOr(raw.runningStacks, 0),
        version: typeof raw.version === "string" ? raw.version : (peer.remote_version ?? null),
    };
}

function isUnsupportedEventReply(result: unknown): boolean {
    if (!isPlainObject(result)) {
        return false;
    }
    const msg = typeof result.msg === "string" ? result.msg : typeof result.message === "string" ? result.message : "";
    return /not allowed|unknown event|not supported|unrecognized/i.test(msg);
}

async function peerInventory(runtime: Runtime, peer: PeerRow): Promise<OpsInventoryNode> {
    let peerStatus: string;
    try {
        peerStatus = runtime.peerManager.getStatus(peer.node_id);
    } catch {
        peerStatus = "offline";
    }
    if (peerStatus !== "online") {
        return reducedPeerInventory(peer, "offline");
    }
    const reply = await new Promise<unknown[]>((resolve) => {
        let settled = false;
        const finish = (args: unknown[]) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(Array.isArray(args) ? args : [args]);
        };
        const timer = setTimeout(() => {
            finish([{ ok: false, msg: "Node inventory timed out" }]);
        }, PEER_INVENTORY_TIMEOUT_MS);
        timer.unref?.();
        try {
            const call = runtime.peerManager.call as unknown as (
                peerNodeId: string,
                event: string,
                args: unknown[],
                onReply: (replyArgs: unknown[]) => void,
                timeoutMs?: number,
            ) => void;
            call.call(runtime.peerManager, peer.node_id, "nodeInventory", [], finish, PEER_INVENTORY_TIMEOUT_MS);
        } catch {
            finish([{ ok: false, msg: "Node inventory call failed" }]);
        }
    });
    const result = reply[0];
    if (!isPlainObject(result) || result.ok !== true || !isPlainObject(result.inventory)) {
        if (isUnsupportedEventReply(result)) {
            return reducedPeerInventory(peer, "online");
        }
        return reducedPeerInventory(peer, "unreachable");
    }
    return mapPeerInventory(peer, result.inventory);
}

export async function getOpsInventory(runtime: Runtime): Promise<OpsInventoryNode[]> {
    const local = await getLocalOpsInventory(runtime);
    let peers: PeerRow[] = [];
    try {
        peers = runtime.peers.list();
    } catch (error) {
        log.warn("ops", "Failed to list peers for inventory: " + messageOf(error));
    }
    const remote = await Promise.all(peers.map((peer) => peerInventory(runtime, peer)));
    return [local, ...remote];
}
