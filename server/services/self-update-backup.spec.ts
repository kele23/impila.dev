import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Runtime } from "../runtime";
import {
    PRE_UPDATE_SNAPSHOT_KEEP,
    SELF_UPDATE_PRE_BACKUP_FILE,
    SELF_UPDATE_SNAPSHOTS_FILE,
    persistPreUpdateBackup,
    readPreUpdateBackup,
    runPreUpdateSnapshots,
} from "./self-update-backup";
import { createStackSnapshot, deleteStackSnapshot, listStackSnapshots } from "./snapshots";
import type { SnapshotSummary } from "./snapshot-types";

vi.mock("./snapshots", () => ({
    createStackSnapshot: vi.fn(),
    deleteStackSnapshot: vi.fn(),
    listStackSnapshots: vi.fn(),
}));

const createSnapshotMock = vi.mocked(createStackSnapshot);
const deleteSnapshotMock = vi.mocked(deleteStackSnapshot);
const listSnapshotsMock = vi.mocked(listStackSnapshots);

const tempDirs: string[] = [];
const NOW = new Date("2026-01-01T00:00:00.000Z");

afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

beforeEach(() => {
    vi.clearAllMocks();
    deleteSnapshotMock.mockResolvedValue(undefined);
    listSnapshotsMock.mockResolvedValue([]);
});

async function makeDataDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "impila-self-update-backup-"));
    tempDirs.push(dir);
    return dir;
}

function makeSummary(stackName: string, snapshotId: string, sizeBytes = 1024): SnapshotSummary {
    return {
        snapshotId,
        stackName,
        createdAt: NOW.toISOString(),
        sizeBytes,
        nodeId: "node-a",
        impilaVersion: "1.5.0",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };
}

function fakeStacks(entries: Array<[string, string, boolean?]>): Map<string, { path: string; isManagedByDockge: boolean }> {
    return new Map(entries.map(([name, stackPath, managed]) => [name, { path: stackPath, isManagedByDockge: managed ?? true }]));
}

function makeRuntime(
    dataDir: string,
    stacks: Map<string, { path: string; isManagedByDockge: boolean }>,
    backupDir: string = path.join(dataDir, "backups"),
): Runtime {
    return {
        config: { dataDir, backupDir, stacksDir: path.join(dataDir, "stacks") },
        stackService: {
            getStackList: vi.fn(async () => stacks),
        },
    } as unknown as Runtime;
}

describe("self-update pre-update snapshots", () => {
    it("snapshots every local managed stack into the local store and returns skipped when there are none", async () => {
        const dataDir = await makeDataDir();
        const stacksDir = path.join(dataDir, "stacks");
        const alphaDir = path.join(stacksDir, "alpha");
        const betaDir = path.join(stacksDir, "beta");
        await mkdir(alphaDir, { recursive: true });
        await mkdir(betaDir, { recursive: true });
        createSnapshotMock
            .mockResolvedValueOnce(makeSummary("alpha", "20260101-000000-aaaa", 100))
            .mockResolvedValueOnce(makeSummary("beta", "20260101-000000-bbbb", 200));

        const runtime = makeRuntime(
            dataDir,
            fakeStacks([
                ["beta", betaDir],
                ["alpha", alphaDir],
            ]),
        );
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });

        expect(result).toEqual({
            status: "success",
            at: NOW.toISOString(),
            snapshots: [
                { stackName: "alpha", snapshotId: "20260101-000000-aaaa", sizeBytes: 100 },
                { stackName: "beta", snapshotId: "20260101-000000-bbbb", sizeBytes: 200 },
            ],
            skippedReason: null,
            error: null,
            retentionDeleted: 0,
            retentionError: null,
        });
        expect(createSnapshotMock).toHaveBeenCalledTimes(2);
        expect(createSnapshotMock.mock.calls.map((call) => call[3].stackName)).toEqual(["alpha", "beta"]);
        expect(createSnapshotMock.mock.calls.every((call) => call[3].target === "local")).toBe(true);

        const emptyRuntime = makeRuntime(dataDir, new Map());
        const skipped = await runPreUpdateSnapshots(emptyRuntime, { now: () => NOW });
        expect(skipped.status).toBe("skipped");
        expect(skipped.skippedReason).toBe("No local stacks to snapshot");
        expect(createSnapshotMock).toHaveBeenCalledTimes(2);
    });

    it("skips when the local backup store is not configured", async () => {
        const dataDir = await makeDataDir();
        const runtime = makeRuntime(dataDir, fakeStacks([["alpha", path.join(dataDir, "stacks", "alpha")]]), "");
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });
        expect(result.status).toBe("skipped");
        expect(result.skippedReason).toContain("backup store is not configured");
        expect(createSnapshotMock).not.toHaveBeenCalled();
    });

    it("skips reserved gateway stacks and stacks carrying the managed marker", async () => {
        const dataDir = await makeDataDir();
        const stacksDir = path.join(dataDir, "stacks");
        const gatewayDir = path.join(stacksDir, "impila-gateway");
        const managedDir = path.join(stacksDir, "managed");
        const appDir = path.join(stacksDir, "app");
        await mkdir(gatewayDir, { recursive: true });
        await mkdir(managedDir, { recursive: true });
        await mkdir(appDir, { recursive: true });
        await writeFile(path.join(managedDir, ".impila-managed.json"), JSON.stringify({ managed: true, kind: "gateway" }));
        createSnapshotMock.mockResolvedValueOnce(makeSummary("app", "20260101-000000-aaaa"));

        const runtime = makeRuntime(
            dataDir,
            fakeStacks([
                ["impila-gateway", gatewayDir],
                ["managed", managedDir],
                ["app", appDir],
            ]),
        );
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });
        expect(result.status).toBe("success");
        expect(result.snapshots.map((snapshot) => snapshot.stackName)).toEqual(["app"]);
        expect(createSnapshotMock).toHaveBeenCalledTimes(1);
    });

    it("skips unmanaged compose projects that the snapshot pipeline would reject", async () => {
        const dataDir = await makeDataDir();
        const stacksDir = path.join(dataDir, "stacks");
        const externalDir = path.join(stacksDir, "external");
        const appDir = path.join(stacksDir, "app");
        await mkdir(externalDir, { recursive: true });
        await mkdir(appDir, { recursive: true });
        createSnapshotMock.mockResolvedValueOnce(makeSummary("app", "20260101-000000-aaaa"));

        const runtime = makeRuntime(
            dataDir,
            fakeStacks([
                ["external", externalDir, false],
                ["app", appDir],
            ]),
        );
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });
        expect(result.status).toBe("success");
        expect(result.snapshots.map((snapshot) => snapshot.stackName)).toEqual(["app"]);
        expect(createSnapshotMock).toHaveBeenCalledTimes(1);
        expect(createSnapshotMock.mock.calls[0][3].stackName).toBe("app");
    });

    it("aborts and cleans up snapshots created in the same attempt when any required stack fails", async () => {
        const dataDir = await makeDataDir();
        const stacksDir = path.join(dataDir, "stacks");
        for (const name of ["alpha", "beta"]) {
            await mkdir(path.join(stacksDir, name), { recursive: true });
        }
        await writeFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), JSON.stringify({ stacks: { alpha: ["20251201-000000-aaaa"] } }));
        createSnapshotMock
            .mockResolvedValueOnce(makeSummary("alpha", "20260101-000000-bbbb"))
            .mockRejectedValueOnce(new Error("stack contains a symbolic link"));

        const runtime = makeRuntime(
            dataDir,
            fakeStacks([
                ["alpha", path.join(stacksDir, "alpha")],
                ["beta", path.join(stacksDir, "beta")],
            ]),
        );
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });

        expect(result.status).toBe("failed");
        expect(result.snapshots).toEqual([]);
        expect(result.error).toContain("Pre-update snapshot of stack beta failed");
        expect(result.error).toContain("symbolic link");
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).toHaveBeenCalledWith(runtime, {
            stackName: "alpha",
            snapshotId: "20260101-000000-bbbb",
            target: "local",
            lock: false,
        });
        // Older pre-update snapshots are untouched when the attempt aborts.
        expect(deleteSnapshotMock).not.toHaveBeenCalledWith(runtime, expect.objectContaining({ snapshotId: "20251201-000000-aaaa" }));
        const registry = JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), "utf8"));
        expect(registry.stacks.alpha).toEqual(["20251201-000000-aaaa"]);
    });

    it("fails when the local stack list cannot be read", async () => {
        const dataDir = await makeDataDir();
        const runtime = {
            config: { dataDir, backupDir: path.join(dataDir, "backups"), stacksDir: dataDir },
            stackService: { getStackList: vi.fn(async () => Promise.reject(new Error("docker unavailable"))) },
        } as unknown as Runtime;
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });
        expect(result.status).toBe("failed");
        expect(result.error).toContain("Unable to list local stacks");
        expect(result.error).toContain("docker unavailable");
    });

    it("cleans up a snapshot that was finalized before restarting the stopped stack failed", async () => {
        const dataDir = await makeDataDir();
        const stackDir = path.join(dataDir, "stacks", "alpha");
        await mkdir(stackDir, { recursive: true });
        createSnapshotMock.mockImplementationOnce(async (_runtime, _sink, _actor, input) => {
            const summary = makeSummary("alpha", "20260101-000000-aaaa");
            input.onFinalized?.(summary);
            throw new Error("Snapshot 20260101-000000-aaaa was created, but restarting the stack failed: boom");
        });

        const runtime = makeRuntime(dataDir, fakeStacks([["alpha", stackDir]]));
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });

        expect(result.status).toBe("failed");
        expect(result.snapshots).toEqual([]);
        expect(result.error).toContain("Pre-update snapshot of stack alpha failed");
        expect(result.error).toContain("restarting the stack failed");
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).toHaveBeenCalledWith(runtime, {
            stackName: "alpha",
            snapshotId: "20260101-000000-aaaa",
            target: "local",
            lock: false,
        });
    });

    it("prunes older pre-update snapshot generations per stack and keeps the registry bounded", async () => {
        const dataDir = await makeDataDir();
        const stackDir = path.join(dataDir, "stacks", "alpha");
        await mkdir(stackDir, { recursive: true });
        const oldIds = ["20250103-000000-cccc", "20250102-000000-bbbb", "20250101-000000-aaaa"];
        await writeFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), JSON.stringify({ stacks: { alpha: oldIds } }));
        createSnapshotMock.mockResolvedValueOnce(makeSummary("alpha", "20260101-000000-dddd"));
        listSnapshotsMock.mockResolvedValue([...oldIds, "20260101-000000-dddd"].map((snapshotId) => makeSummary("alpha", snapshotId)));

        const runtime = makeRuntime(dataDir, fakeStacks([["alpha", stackDir]]));
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW });

        expect(PRE_UPDATE_SNAPSHOT_KEEP).toBe(3);
        expect(result.status).toBe("success");
        expect(result.retentionDeleted).toBe(1);
        expect(result.retentionError).toBeNull();
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).toHaveBeenCalledWith(runtime, {
            stackName: "alpha",
            snapshotId: "20250101-000000-aaaa",
            target: "local",
            lock: false,
        });
        const registry = JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), "utf8"));
        expect(registry.stacks.alpha).toEqual(["20260101-000000-dddd", "20250103-000000-cccc", "20250102-000000-bbbb"]);
    });

    it("drops registry entries already removed by another retention pass and reports prune failures", async () => {
        const dataDir = await makeDataDir();
        const stackDir = path.join(dataDir, "stacks", "alpha");
        await mkdir(stackDir, { recursive: true });
        await writeFile(
            path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE),
            JSON.stringify({ stacks: { alpha: ["20250101-000000-aaaa", "20250102-000000-bbbb"] } }),
        );
        createSnapshotMock.mockResolvedValueOnce(makeSummary("alpha", "20260101-000000-cccc"));
        // The older id is already gone; the newer old id still exists but deletion fails.
        listSnapshotsMock.mockResolvedValue([makeSummary("alpha", "20260101-000000-cccc"), makeSummary("alpha", "20250102-000000-bbbb")]);
        deleteSnapshotMock.mockRejectedValueOnce(new Error("permission denied"));

        const runtime = makeRuntime(dataDir, fakeStacks([["alpha", stackDir]]));
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW, keep: 2 });

        expect(result.status).toBe("success");
        expect(result.retentionDeleted).toBe(0);
        expect(result.retentionError).toContain("permission denied");
        expect(deleteSnapshotMock).toHaveBeenCalledTimes(1);
        expect(deleteSnapshotMock).toHaveBeenCalledWith(runtime, {
            stackName: "alpha",
            snapshotId: "20250102-000000-bbbb",
            target: "local",
            lock: false,
        });
        const registry = JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), "utf8"));
        expect(registry.stacks.alpha).toEqual(["20260101-000000-cccc", "20250101-000000-aaaa", "20250102-000000-bbbb"]);
    });

    it("preserves prune candidates when the store listing fails", async () => {
        const dataDir = await makeDataDir();
        const stackDir = path.join(dataDir, "stacks", "alpha");
        await mkdir(stackDir, { recursive: true });
        await writeFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), JSON.stringify({ stacks: { alpha: ["20250101-000000-aaaa"] } }));
        createSnapshotMock.mockResolvedValueOnce(makeSummary("alpha", "20260101-000000-bbbb"));
        listSnapshotsMock.mockRejectedValueOnce(new Error("store unreadable"));

        const runtime = makeRuntime(dataDir, fakeStacks([["alpha", stackDir]]));
        const result = await runPreUpdateSnapshots(runtime, { now: () => NOW, keep: 1 });

        expect(result.status).toBe("success");
        expect(result.retentionError).toContain("store unreadable");
        expect(deleteSnapshotMock).not.toHaveBeenCalled();
        const registry = JSON.parse(await readFile(path.join(dataDir, SELF_UPDATE_SNAPSHOTS_FILE), "utf8"));
        expect(registry.stacks.alpha).toEqual(["20260101-000000-bbbb", "20250101-000000-aaaa"]);
    });
});

describe("self-update pre-update backup persistence", () => {
    it("round-trips the pre-update backup outcome and rejects corrupt records", async () => {
        const dataDir = await makeDataDir();
        const runtime = makeRuntime(dataDir, new Map());
        const record = {
            status: "success" as const,
            at: NOW.toISOString(),
            snapshots: [{ stackName: "alpha", snapshotId: "20260101-000000-aaaa", sizeBytes: 42 }],
            skippedReason: null,
            error: null,
            retentionDeleted: 2,
            retentionError: null,
        };
        await persistPreUpdateBackup(runtime, record);
        expect(await readPreUpdateBackup(runtime)).toEqual(record);
        const raw = await readFile(path.join(dataDir, SELF_UPDATE_PRE_BACKUP_FILE), "utf8");
        expect(JSON.parse(raw)).toEqual(record);

        await writeFile(path.join(dataDir, SELF_UPDATE_PRE_BACKUP_FILE), "{not json");
        expect(await readPreUpdateBackup(runtime)).toBeNull();
        await writeFile(
            path.join(dataDir, SELF_UPDATE_PRE_BACKUP_FILE),
            JSON.stringify({ status: "bogus", at: NOW.toISOString(), snapshots: [] }),
        );
        expect(await readPreUpdateBackup(runtime)).toBeNull();
    });
});
