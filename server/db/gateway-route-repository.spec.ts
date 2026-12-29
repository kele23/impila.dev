import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "./database";
import { GatewayRouteRepository } from "./repositories";

const tempDirs: string[] = [];
const databases: Database[] = [];

function openDb(): Database {
    const dir = mkdtempSync(path.join(tmpdir(), "impila-gateway-route-"));
    tempDirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    return db;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function insertRow(repo: GatewayRouteRepository, id: string, service: string) {
    return repo.insert({
        id,
        enabled: true,
        kind: "stack",
        stack: "app",
        service,
        targetPort: 3000,
        upstreams: "[]",
        healthChecks: true,
        ingressMode: "hostname",
        hostnames: JSON.stringify([`${service}.example.com`]),
        listenPort: null,
        healthPath: "/",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        algorithm: "least_conn",
        tlsMode: "none",
        tlsCertRef: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    });
}

describe("GatewayRouteRepository", () => {
    it("inserts, reads and lists routes", () => {
        const db = openDb();
        const repo = new GatewayRouteRepository(db);
        insertRow(repo, "route-a", "web");
        insertRow(repo, "route-b", "api");

        expect(repo.list().map((row) => row.id)).toEqual(["route-a", "route-b"]);
        expect(repo.listByStack("app").map((row) => row.id)).toEqual(["route-a", "route-b"]);
        expect(repo.listByStack("other")).toEqual([]);
        const row = repo.findById("route-a");
        expect(row).toMatchObject({ id: "route-a", enabled: 1, stack: "app", service: "web", target_port: 3000 });
        expect(repo.findByStackService("app", "api")?.id).toBe("route-b");
        expect(repo.findByStackService("app", "missing")).toBeUndefined();
    });

    it("updates fields including nullable listen_port", () => {
        const db = openDb();
        const repo = new GatewayRouteRepository(db);
        insertRow(repo, "route-a", "web");

        const updated = repo.update("route-a", {
            enabled: false,
            ingressMode: "port",
            hostnames: "[]",
            listenPort: 8081,
            targetPort: 8080,
            healthPath: "/health",
            healthIntervalMs: 3000,
            healthTimeoutMs: 1000,
            algorithm: "round_robin",
            tlsMode: "external",
            updatedAt: "2026-01-02T00:00:00.000Z",
        });
        expect(updated).toMatchObject({
            enabled: 0,
            ingress_mode: "port",
            listen_port: 8081,
            target_port: 8080,
            health_path: "/health",
            algorithm: "round_robin",
            tls_mode: "external",
            updated_at: "2026-01-02T00:00:00.000Z",
        });
        const cleared = repo.update("route-a", { listenPort: null, updatedAt: "2026-01-03T00:00:00.000Z" });
        expect(cleared?.listen_port).toBeNull();
        expect(repo.update("missing", { enabled: true, updatedAt: "2026-01-03T00:00:00.000Z" })).toBeUndefined();
    });

    it("enforces one route per stack service and deletes rows", () => {
        const db = openDb();
        const repo = new GatewayRouteRepository(db);
        insertRow(repo, "route-a", "web");

        expect(() => insertRow(repo, "route-b", "web")).toThrow();
        expect(repo.deleteByStackService("app", "missing")).toBe(false);
        expect(repo.deleteByStackService("app", "web")).toBe(true);
        expect(repo.findById("route-a")).toBeUndefined();
        insertRow(repo, "route-c", "web");
        expect(repo.deleteByStack("app")).toBe(1);
        expect(repo.list()).toEqual([]);
        expect(repo.delete("missing")).toBe(false);
    });
});
