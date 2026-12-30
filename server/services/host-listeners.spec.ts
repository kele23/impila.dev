import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectHostListeners, parseProcNetDump, parseProcNetTable, type HostListenersCommandResult } from "./host-listeners";

const ok = (stdout: string): HostListenersCommandResult => ({ stdout, stderr: "", code: 0, signal: null });

const DUMP = [
    "##tcp",
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0000000000000000 100 0 0 10 0",
    "   1: 0100007F:235A 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0000000000000000 100 0 0 10 0",
    "   2: 00000000:1F90 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 3 1 0000000000000000 100 0 0 10 0",
    "##tcp6",
    "   0: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4 1 0000000000000000 100 0 0 10 0",
    "   1: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5 1 0000000000000000 100 0 0 10 0",
    "   2: 00000000000000000000000000000000:1F41 00000000000000000000000000000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 6 1 0000000000000000 100 0 0 10 0",
    "##udp",
    "   0: 00000000:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 7 1 0000000000000000 100 0 0 10 0",
    "   1: 00000000:0036 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 8 1 0000000000000000 100 0 0 10 0",
    "##udp6",
    "   0: 00000000000000000000000000000000:0037 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 9 1 0000000000000000 100 0 0 10 0",
].join("\n");

describe("host listener parsing", () => {
    it("parses listening TCP and unconnected UDP sockets from /proc/net dumps", () => {
        expect(parseProcNetDump(DUMP)).toEqual([
            { protocol: "tcp", hostIp: null, port: 80 },
            { protocol: "tcp", hostIp: "127.0.0.1", port: 9050 },
            { protocol: "tcp", hostIp: null, port: 443 },
            { protocol: "tcp", hostIp: "::1", port: 8000 },
            { protocol: "udp", hostIp: null, port: 53 },
            { protocol: "udp", hostIp: null, port: 55 },
        ]);
    });

    it("ignores malformed lines and non-listening states", () => {
        const table = [
            "  sl  local_address rem_address   st",
            "   0: 00000000:0050 00000000:0000 01",
            "   1: not-an-address 00000000:0000 0A",
            "   2: 00000000:0000 00000000:0000 0A",
            "   3: 00000000:1F90 00000000:0000 0A",
            "   4: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A",
        ].join("\n");
        expect(parseProcNetTable(table, "tcp", false)).toEqual([{ protocol: "tcp", hostIp: null, port: 8080 }]);
        expect(parseProcNetTable(table, "tcp", true)).toEqual([{ protocol: "tcp", hostIp: null, port: 80 }]);
    });
});

describe("collectHostListeners", () => {
    it("scans the host network namespace through the running Impila image", async () => {
        const calls: string[][] = [];
        const result = await collectHostListeners({
            hostname: "container-id",
            containerized: true,
            runner: async (_file, args) => {
                calls.push(args);
                if (args[0] === "inspect") {
                    return ok("ghcr.io/kele23/impila.dev:latest\n");
                }
                return ok(DUMP);
            },
        });
        expect(result.failed).toBe(false);
        expect(result.listeners).toHaveLength(6);
        expect(calls).toHaveLength(2);
        expect(calls[0]).toEqual(["inspect", "--format", "{{.Config.Image}}", "container-id"]);
        expect(calls[1]).toEqual(expect.arrayContaining(["run", "--network", "host", "--entrypoint", "/bin/sh"]));
        expect(calls[1]).toContain("ghcr.io/kele23/impila.dev:latest");
    });

    it("deduplicates listeners that appear on both IPv4 and IPv6 tables", async () => {
        const result = await collectHostListeners({
            image: "impila:test",
            containerized: true,
            runner: async (_file, args) => {
                if (args[0] === "inspect") {
                    return ok("impila:test\n");
                }
                return ok(
                    [
                        "##tcp",
                        "   0: 00000000:0050 00000000:0000 0A",
                        "##tcp6",
                        "   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A",
                    ].join("\n"),
                );
            },
        });
        expect(result.listeners).toEqual([{ protocol: "tcp", hostIp: null, port: 80 }]);
    });

    it("falls back to local /proc/net and reports failure when running in a container", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "impila-host-listeners-"));
        try {
            fs.mkdirSync(path.join(root, "net"), { recursive: true });
            fs.writeFileSync(path.join(root, "net", "tcp"), "  sl  local_address\n   0: 0100007F:0016 00000000:0000 0A\n");
            const outside = await collectHostListeners({ localOnly: true, procRoot: root, containerized: false });
            expect(outside).toEqual({ listeners: [{ protocol: "tcp", hostIp: "127.0.0.1", port: 22 }], failed: false });
            const inside = await collectHostListeners({ localOnly: true, procRoot: root, containerized: true });
            expect(inside.listeners).toEqual([{ protocol: "tcp", hostIp: "127.0.0.1", port: 22 }]);
            expect(inside.failed).toBe(true);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it("falls back to local /proc/net when the Docker scan fails", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "impila-host-listeners-"));
        try {
            fs.mkdirSync(path.join(root, "net"), { recursive: true });
            fs.writeFileSync(path.join(root, "net", "tcp"), "  sl  local_address\n   0: 00000000:0050 00000000:0000 0A\n");
            const result = await collectHostListeners({
                procRoot: root,
                containerized: false,
                runner: async (_file, args) => {
                    if (args[0] === "inspect") {
                        return ok("impila:test\n");
                    }
                    return { stdout: "", stderr: "denied", code: 1, signal: null };
                },
            });
            expect(result).toEqual({ listeners: [{ protocol: "tcp", hostIp: null, port: 80 }], failed: false });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
