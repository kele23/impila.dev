import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as path from "node:path";
import { loadConfig } from "./config";

const ENV_KEYS = [
    "IMPILA_PORT",
    "IMPILA_HOSTNAME",
    "IMPILA_DATA_DIR",
    "IMPILA_STACKS_DIR",
    "IMPILA_BACKUP_DIR",
    "IMPILA_SNAPSHOT_HELPER_IMAGE",
    "IMPILA_ENABLE_CONSOLE",
    "IMPILA_PUBLIC_URL",
    "IMPILA_SESSION_TTL_HOURS",
    "IMPILA_SSL_KEY",
    "IMPILA_SSL_CERT",
    "IMPILA_SSL_KEY_PASSPHRASE",
    "IMPILA_PEER_DISCOVERY",
    "IMPILA_PEER_DISCOVERY_PORT",
    "IMPILA_PEER_INVITE",
    "IMPILA_PEER_URL",
    "DOCKGE_PORT",
    "DOCKGE_HOSTNAME",
    "DOCKGE_DATA_DIR",
    "DOCKGE_STACKS_DIR",
    "DOCKGE_ENABLE_CONSOLE",
    "DOCKGE_SSL_KEY",
    "DOCKGE_SSL_CERT",
    "DOCKGE_SSL_KEY_PASSPHRASE",
    "PORT",
    "HOST",
    "NITRO_PORT",
    "NITRO_HOST",
] as const;

const defaultStacksDir = process.platform === "win32" ? "./stacks" : "/opt/stacks";

let snapshot: Record<string, string | undefined>;

beforeEach(() => {
    snapshot = {};
    for (const key of ENV_KEYS) {
        snapshot[key] = process.env[key];
        delete process.env[key];
    }
});

afterEach(() => {
    for (const key of ENV_KEYS) {
        if (snapshot[key] === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = snapshot[key];
        }
    }
});

describe("loadConfig", () => {
    it("uses defaults with an empty environment", () => {
        const config = loadConfig([]);
        expect(config).toEqual({
            sslKey: undefined,
            sslCert: undefined,
            sslKeyPassphrase: undefined,
            port: 5001,
            hostname: undefined,
            dataDir: "./data/",
            stacksDir: defaultStacksDir,
            backupDir: path.join("./data/", "backups"),
            snapshotHelperImage: undefined,
            enableConsole: false,
            peerDiscovery: true,
            peerDiscoveryPort: 5355,
            peerInvite: undefined,
            peerUrl: undefined,
            publicUrl: undefined,
            sessionTtlHours: 168,
        });
    });

    it("reads the IMPILA_* variables", () => {
        process.env.IMPILA_PORT = "6001";
        process.env.IMPILA_HOSTNAME = "127.0.0.2";
        process.env.IMPILA_DATA_DIR = "/data";
        process.env.IMPILA_STACKS_DIR = "/stacks";
        process.env.IMPILA_BACKUP_DIR = "/backups";
        process.env.IMPILA_SNAPSHOT_HELPER_IMAGE = "impila/snapshot-helper:1";
        process.env.IMPILA_ENABLE_CONSOLE = "true";
        process.env.IMPILA_SESSION_TTL_HOURS = "24";
        process.env.IMPILA_SSL_KEY = "key.pem";
        process.env.IMPILA_SSL_CERT = "cert.pem";
        process.env.IMPILA_SSL_KEY_PASSPHRASE = "secret";
        process.env.IMPILA_PEER_DISCOVERY = "false";
        process.env.IMPILA_PEER_DISCOVERY_PORT = "15355";
        process.env.IMPILA_PEER_INVITE = "http://node-a:5001/pair#secret";
        process.env.IMPILA_PEER_URL = "https://node-b.example";
        process.env.IMPILA_PUBLIC_URL = "https://impila.example.com";

        expect(loadConfig([])).toEqual({
            sslKey: "key.pem",
            sslCert: "cert.pem",
            sslKeyPassphrase: "secret",
            port: 6001,
            hostname: "127.0.0.2",
            dataDir: "/data",
            stacksDir: "/stacks",
            backupDir: "/backups",
            snapshotHelperImage: "impila/snapshot-helper:1",
            enableConsole: true,
            peerDiscovery: false,
            peerDiscoveryPort: 15355,
            peerInvite: "http://node-a:5001/pair#secret",
            peerUrl: "https://node-b.example",
            publicUrl: "https://impila.example.com",
            sessionTtlHours: 24,
        });
    });

    it("ignores the old DOCKGE_* names", () => {
        process.env.DOCKGE_PORT = "7001";
        process.env.DOCKGE_HOSTNAME = "127.0.0.3";
        process.env.DOCKGE_DATA_DIR = "/old-data";
        process.env.DOCKGE_STACKS_DIR = "/old-stacks";
        process.env.DOCKGE_ENABLE_CONSOLE = "true";
        process.env.DOCKGE_SSL_KEY = "old-key.pem";

        const config = loadConfig([]);
        expect(config.port).toBe(5001);
        expect(config.hostname).toBeUndefined();
        expect(config.dataDir).toBe("./data/");
        expect(config.stacksDir).toBe(defaultStacksDir);
        expect(config.backupDir).toBe(path.join("./data/", "backups"));
        expect(config.snapshotHelperImage).toBeUndefined();
        expect(config.enableConsole).toBe(false);
        expect(config.sslKey).toBeUndefined();
    });

    it("prefers CLI flags and IMPILA_* over Nitro/PORT fallbacks", () => {
        process.env.IMPILA_PORT = "6001";
        process.env.IMPILA_HOSTNAME = "127.0.0.2";
        process.env.PORT = "8001";
        process.env.HOST = "0.0.0.0";

        expect(loadConfig(["--port", "9001", "--hostname", "127.0.0.4"])).toMatchObject({
            port: 9001,
            hostname: "127.0.0.4",
        });
        expect(loadConfig([])).toMatchObject({ port: 6001, hostname: "127.0.0.2" });
    });

    it("falls back to Nitro/PORT variables when IMPILA_* are absent", () => {
        process.env.NITRO_PORT = "8101";
        process.env.NITRO_HOST = "127.0.0.5";

        expect(loadConfig([])).toMatchObject({ port: 8101, hostname: "127.0.0.5" });
    });

    it("reads peer discovery and auto-pair CLI flags", () => {
        const config = loadConfig([
            "--peerDiscovery",
            "false",
            "--peerDiscoveryPort",
            "15355",
            "--peerInvite",
            "http://node-a:5001/pair#secret",
            "--peerUrl",
            "https://node-b.example",
        ]);
        expect(config).toMatchObject({
            peerDiscovery: false,
            peerDiscoveryPort: 15355,
            peerInvite: "http://node-a:5001/pair#secret",
            peerUrl: "https://node-b.example",
        });
    });

    it("falls back to the default discovery port on invalid values", () => {
        process.env.IMPILA_PEER_DISCOVERY_PORT = "not-a-port";
        expect(loadConfig([]).peerDiscoveryPort).toBe(5355);
        process.env.IMPILA_PEER_DISCOVERY_PORT = "70000";
        expect(loadConfig([]).peerDiscoveryPort).toBe(5355);
    });

    it("reads the public URL from env or CLI", () => {
        process.env.IMPILA_PUBLIC_URL = "https://env.example.com";
        expect(loadConfig([]).publicUrl).toBe("https://env.example.com");
        expect(loadConfig(["--publicUrl", "https://cli.example.com/"]).publicUrl).toBe("https://cli.example.com/");
    });

    it("reads and validates the session TTL from env or CLI", () => {
        expect(loadConfig([]).sessionTtlHours).toBe(168);
        expect(loadConfig(["--sessionTtlHours", "12"]).sessionTtlHours).toBe(12);
        process.env.IMPILA_SESSION_TTL_HOURS = "0";
        expect(loadConfig([]).sessionTtlHours).toBe(168);
        process.env.IMPILA_SESSION_TTL_HOURS = "99999";
        expect(loadConfig([]).sessionTtlHours).toBe(168);
        process.env.IMPILA_SESSION_TTL_HOURS = "48";
        expect(loadConfig([]).sessionTtlHours).toBe(48);
    });

    it("derives the backup dir from dataDir and ignores blank backup env values", () => {
        process.env.IMPILA_DATA_DIR = "/srv/impila";
        expect(loadConfig([]).backupDir).toBe(path.join("/srv/impila", "backups"));
        process.env.IMPILA_BACKUP_DIR = "   ";
        process.env.IMPILA_SNAPSHOT_HELPER_IMAGE = "   ";
        expect(loadConfig([]).backupDir).toBe(path.join("/srv/impila", "backups"));
        expect(loadConfig([]).snapshotHelperImage).toBeUndefined();
        process.env.IMPILA_BACKUP_DIR = "  /var/backups/impila ";
        process.env.IMPILA_SNAPSHOT_HELPER_IMAGE = "  impila/helper:2 ";
        expect(loadConfig([]).backupDir).toBe("/var/backups/impila");
        expect(loadConfig([]).snapshotHelperImage).toBe("impila/helper:2");
    });
});
