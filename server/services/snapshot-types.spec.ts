import { describe, expect, it } from "vitest";
import {
    normalizeSnapshotTarget,
    summarizeSnapshotManifest,
    validateRestoreStackName,
    validateSnapshotId,
    validateSnapshotManifest,
    validateSnapshotPartRelPath,
    validateSnapshotStackName,
} from "./snapshot-types";

function manifest(overrides: Record<string, unknown> = {}) {
    return {
        format: 1,
        snapshotId: "20261227-153012-k3m7",
        stackName: "my-stack",
        createdAt: "2026-12-27T15:30:12.000Z",
        nodeId: "node-1",
        impilaVersion: "1.5.0",
        consistency: "stopped",
        compose: {
            projectName: "my-stack",
            volumes: [
                { key: "data", name: "my-stack_data", external: false },
                { key: "shared", name: "shared", external: true },
            ],
        },
        parts: [
            { path: "stack/compose.yaml", kind: "stack-file", size: 10, sha256: "a".repeat(64) },
            { path: "volumes/data.tar.gz", kind: "volume", volumeKey: "data", size: 20, sha256: "b".repeat(64) },
        ],
        warnings: ["External volume shared is not included"],
        ...overrides,
    };
}

describe("snapshot contract validation", () => {
    it("validates ids, stack names and target names", () => {
        expect(validateSnapshotId("20261227-153012-k3m7")).toBe("20261227-153012-k3m7");
        expect(() => validateSnapshotId("../escape")).toThrow("Invalid snapshot id");
        expect(() => validateSnapshotId("20261227-153012-K3M7")).toThrow("Invalid snapshot id");
        expect(validateSnapshotStackName("My_Stack-1.0")).toBe("My_Stack-1.0");
        expect(() => validateSnapshotStackName("../x")).toThrow("Invalid stack name");
        expect(validateRestoreStackName("restored-stack_2")).toBe("restored-stack_2");
        expect(() => validateRestoreStackName("Bad.Name")).toThrow("Invalid target stack name");
    });

    it("accepts safe part paths and rejects traversal or unexpected paths", () => {
        expect(validateSnapshotPartRelPath("stack/a/b.txt")).toBe("stack/a/b.txt");
        expect(validateSnapshotPartRelPath("volumes/data.tar.gz")).toBe("volumes/data.tar.gz");
        for (const bad of [
            "stack/../x",
            "stack//x",
            "/stack/x",
            "stack/x\\y",
            "volumes/data",
            "volumes/a/b.tar.gz",
            "volumes/bad key.tar.gz",
            "manifest.json",
            "other/x",
            "",
        ]) {
            expect(() => validateSnapshotPartRelPath(bad), bad).toThrow("Invalid snapshot path");
        }
    });

    it("normalizes a manifest and summarizes it", () => {
        const parsed = validateSnapshotManifest(manifest());
        expect(parsed.parts).toHaveLength(2);
        const summary = summarizeSnapshotManifest(parsed);
        expect(summary.sizeBytes).toBe(30);
        expect(summary.volumes).toEqual(["data"]);
        expect(summary.warnings).toHaveLength(1);
    });

    it("rejects malformed manifests", () => {
        expect(() => validateSnapshotManifest(null)).toThrow("Invalid snapshot manifest");
        expect(() => validateSnapshotManifest(manifest({ format: 2 }))).toThrow("Unsupported snapshot format");
        expect(() => validateSnapshotManifest(manifest({ consistency: "live" }))).toThrow("Unsupported snapshot consistency");
        expect(() => validateSnapshotManifest(manifest({ createdAt: "not-a-date" }))).toThrow("createdAt");
        expect(() => validateSnapshotManifest(manifest({ createdAt: "2026-12-27T15:30:12Z" + " ".repeat(100) }))).toThrow("createdAt");
        expect(() => validateSnapshotManifest(manifest({ createdAt: "12/27/2026" }))).toThrow("createdAt");
        const traversal = manifest({
            parts: [{ path: "stack/../evil", kind: "stack-file", size: 1, sha256: "a".repeat(64) }],
        });
        expect(() => validateSnapshotManifest(traversal)).toThrow("Invalid snapshot path");
        const badHash = manifest({
            parts: [{ path: "stack/compose.yaml", kind: "stack-file", size: 1, sha256: "xyz" }],
        });
        expect(() => validateSnapshotManifest(badHash)).toThrow("checksum");
        const duplicate = manifest({
            parts: [
                { path: "stack/compose.yaml", kind: "stack-file", size: 1, sha256: "a".repeat(64) },
                { path: "stack/compose.yaml", kind: "stack-file", size: 1, sha256: "a".repeat(64) },
            ],
        });
        expect(() => validateSnapshotManifest(duplicate)).toThrow("duplicate part path");
        const unknownVolume = manifest({
            parts: [{ path: "volumes/other.tar.gz", kind: "volume", volumeKey: "other", size: 1, sha256: "a".repeat(64) }],
        });
        expect(() => validateSnapshotManifest(unknownVolume)).toThrow("unknown or duplicate volume part");
        const mismatchedPath = manifest({
            parts: [{ path: "volumes/other.tar.gz", kind: "volume", volumeKey: "data", size: 1, sha256: "a".repeat(64) }],
        });
        expect(() => validateSnapshotManifest(mismatchedPath)).toThrow("volume part path");
        const negativeSize = manifest({
            parts: [{ path: "stack/compose.yaml", kind: "stack-file", size: -1, sha256: "a".repeat(64) }],
        });
        expect(() => validateSnapshotManifest(negativeSize)).toThrow("part size");
    });

    it("parses snapshot targets", () => {
        expect(normalizeSnapshotTarget(undefined)).toEqual({ kind: "local" });
        expect(normalizeSnapshotTarget("local")).toEqual({ kind: "local" });
        expect(normalizeSnapshotTarget("node-1")).toEqual({ kind: "peer", nodeId: "node-1" });
        expect(normalizeSnapshotTarget({ kind: "peer", nodeId: "node-1" })).toEqual({ kind: "peer", nodeId: "node-1" });
        expect(normalizeSnapshotTarget({ kind: "local" })).toEqual({ kind: "local" });
        expect(() => normalizeSnapshotTarget(42)).toThrow("Invalid snapshot target");
        expect(() => normalizeSnapshotTarget({ kind: "peer", nodeId: "" })).toThrow("Invalid snapshot target");
        expect(() => normalizeSnapshotTarget({ kind: "other" })).toThrow("Invalid snapshot target");
    });
});
