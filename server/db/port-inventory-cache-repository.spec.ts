import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "./database";
import { PortInventoryCacheRepository } from "./repositories";

const tempDirs: string[] = [];
const databases: Database[] = [];

function openDb(): { dir: string; db: Database } {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-port-cache-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    return { dir, db };
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function row(nodeId: string, capturedAt: string) {
    return {
        nodeId,
        name: "Node " + nodeId,
        capturedAt,
        entries: JSON.stringify([{ stackName: "web", service: "app", hostPort: "8080" }]),
        warnings: "[]",
        ingress: "[]",
    };
}

describe("PortInventoryCacheRepository", () => {
    it("upserts, reads, lists and deletes last-known node snapshots", () => {
        const { db } = openDb();
        const repo = new PortInventoryCacheRepository(db);
        repo.upsert(row("node-a", "2026-01-01T00:00:00.000Z"));
        repo.upsert(row("node-b", "2026-01-02T00:00:00.000Z"));
        repo.upsert(row("node-c", "2026-01-03T00:00:00.000Z"));
        expect(repo.count()).toBe(3);
        expect(repo.list().map((item) => item.node_id)).toEqual(["node-c", "node-b", "node-a"]);
        expect(repo.get("node-a")?.name).toBe("Node node-a");

        const updated = { ...row("node-a", "2026-01-04T00:00:00.000Z"), entries: "[]" };
        repo.upsert(updated);
        expect(repo.count()).toBe(3);
        expect(repo.get("node-a")?.captured_at).toBe("2026-01-04T00:00:00.000Z");
        expect(repo.get("node-a")?.entries).toBe("[]");

        expect(repo.delete("node-b")).toBe(true);
        expect(repo.delete("node-b")).toBe(false);
        expect(repo.get("node-b")).toBeUndefined();
    });

    it("prunes snapshots past the cutoff and caps the number of nodes", () => {
        const { db } = openDb();
        const repo = new PortInventoryCacheRepository(db);
        repo.upsert(row("old", "2026-01-01T00:00:00.000Z"));
        repo.upsert(row("a", "2026-01-02T00:00:00.000Z"));
        repo.upsert(row("b", "2026-01-03T00:00:00.000Z"));
        repo.upsert(row("c", "2026-01-04T00:00:00.000Z"));

        expect(repo.prune("2026-01-02T00:00:00.000Z", 2)).toBe(2);
        expect(repo.list().map((item) => item.node_id)).toEqual(["c", "b"]);

        // A non-positive cap still applies the cutoff but keeps every remaining row.
        repo.upsert(row("d", "2026-01-05T00:00:00.000Z"));
        expect(repo.prune("2026-01-01T00:00:00.000Z", 0)).toBe(0);
        expect(repo.count()).toBe(3);
    });

    it("keeps the cache table and rows across a database restart", () => {
        const { dir, db } = openDb();
        const repo = new PortInventoryCacheRepository(db);
        repo.upsert(row("node-a", "2026-01-01T00:00:00.000Z"));
        db.close();

        const reopened = new Database(dir);
        reopened.open();
        databases.push(reopened);
        const again = new PortInventoryCacheRepository(reopened);
        expect(reopened.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(17);
        expect(again.get("node-a")?.name).toBe("Node node-a");
        expect(again.prune("2027-01-01T00:00:00.000Z", 256)).toBe(1);
        expect(again.count()).toBe(0);
    });
});
