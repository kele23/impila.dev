import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import { OpsRunRepository } from "../db/repositories";
import type { Runtime } from "../runtime";
import { listOpsRuns, recordOpsRun, updateOpsRun } from "./ops-runs";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
    for (const db of openDbs.splice(0)) {
        try {
            db.close();
        } catch {
            // ignore
        }
    }
    while (tempDirs.length) {
        fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

function makeRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockge-ops-runs-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    openDbs.push(db);
    const opsRuns = new OpsRunRepository(db);
    const runtime = { opsRuns } as unknown as Runtime;
    return { runtime, opsRuns, db };
}

describe("ops runs", () => {
    it("records runs synchronously with computed durations and optional fields", () => {
        const { runtime } = makeRuntime();
        const finished = recordOpsRun(runtime, {
            kind: "update",
            stackName: "demo",
            status: "success",
            detail: "pulled 2 images",
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:03.500Z",
        });
        expect(finished).toEqual({
            id: finished.id,
            kind: "update",
            stackName: "demo",
            status: "success",
            detail: "pulled 2 images",
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:03.500Z",
            durationMs: 3500,
        });
        expect(finished.id).toBeGreaterThan(0);

        const running = recordOpsRun(runtime, { kind: "prune", status: "running" });
        expect(running.stackName).toBeNull();
        expect(running.detail).toBeNull();
        expect(running.finishedAt).toBeNull();
        expect(running.durationMs).toBeNull();
        expect(Number.isFinite(Date.parse(running.startedAt))).toBe(true);
    });

    it("lists runs newest first with default and maximum limits and kind filtering", () => {
        const { runtime } = makeRuntime();
        const base = Date.parse("2026-01-01T00:00:00.000Z");
        for (let i = 0; i < 205; i++) {
            recordOpsRun(runtime, {
                kind: i % 2 === 0 ? "prune" : "update",
                stackName: i % 2 === 0 ? null : "stack-" + i,
                status: "success",
                startedAt: new Date(base + i * 1000).toISOString(),
            });
        }
        const defaultList = listOpsRuns(runtime);
        expect(defaultList).toHaveLength(50);
        expect(defaultList[0].startedAt).toBe(new Date(base + 204 * 1000).toISOString());
        expect(defaultList[0].kind).toBe("prune");

        expect(listOpsRuns(runtime, { limit: 200 })).toHaveLength(200);
        expect(listOpsRuns(runtime, { limit: 10_000 })).toHaveLength(200);
        expect(listOpsRuns(runtime, { limit: 5 })).toHaveLength(5);

        const updates = listOpsRuns(runtime, { kind: " update ", limit: 3 });
        expect(updates).toHaveLength(3);
        expect(updates.every((run) => run.kind === "update")).toBe(true);
        expect(updates[0].stackName).toBe("stack-203");
        expect(listOpsRuns(runtime, { kind: "heal" })).toEqual([]);
    });

    it("validates list options", () => {
        const { runtime } = makeRuntime();
        expect(() => listOpsRuns(runtime, { limit: "10" })).toThrow(/limit must be a number/);
        expect(() => listOpsRuns(runtime, { limit: 0 })).toThrow(/positive integer/);
        expect(() => listOpsRuns(runtime, { limit: 1.5 })).toThrow(/positive integer/);
        expect(() => listOpsRuns(runtime, { kind: 42 })).toThrow(/kind must be a string/);
        expect(() => listOpsRuns(runtime, { kind: "  " })).toThrow(/non-empty/);
    });

    it("updates a started run with its final status, detail and computed duration", () => {
        const { runtime } = makeRuntime();
        const started = recordOpsRun(runtime, {
            kind: "self-update",
            status: "started",
            detail: '{"stage":"helper-launched"}',
            startedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(started.finishedAt).toBeNull();
        expect(started.durationMs).toBeNull();

        const updated = updateOpsRun(runtime, started.id, {
            status: "success",
            detail: '{"stage":"helper-result"}',
            finishedAt: "2026-01-01T00:00:54.000Z",
        });
        expect(updated).toEqual({
            id: started.id,
            kind: "self-update",
            stackName: null,
            status: "success",
            detail: '{"stage":"helper-result"}',
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:54.000Z",
            durationMs: 54_000,
        });
        expect(updateOpsRun(runtime, 9_999_999, { status: "failed" })).toBeNull();
    });
});
