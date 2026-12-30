import fs from "node:fs";
import os from "node:os";
import { normalizeHostIp, type PortProtocol } from "../../common/ports";
import { runCommand } from "./commands";

/** Synthetic stack/service names used for host listeners that no managed stack owns. */
export const HOST_LISTENER_STACK_NAME = "host";
export const HOST_LISTENER_SERVICE = "listener";

/** Timeout for the bounded host listener discovery commands. */
export const HOST_LISTENERS_TIMEOUT_MS = 5_000;
/** Output cap for the `/proc/net` dump (four tables, comfortably above a busy host). */
export const HOST_LISTENERS_MAX_BUFFER = 4 * 1024 * 1024;

/** One host listening socket observed outside the managed-stack inventory. */
export interface HostListener {
    protocol: PortProtocol;
    /** Bind IP, or null for a wildcard bind. */
    hostIp: string | null;
    port: number;
}

/** Result of one host listener discovery pass. */
export interface HostListenerCollectionResult {
    listeners: HostListener[];
    /** True when no host namespace scan was possible and host listeners may be missing. */
    failed: boolean;
}

/** Result shape needed from the command runner; compatible with runCommand. */
export interface HostListenersCommandResult {
    stdout: string;
    stderr?: string;
    code: number | null;
    signal?: string | null;
    error?: Error;
    timedOut?: boolean;
}

/** Injectable runner used by the host listener collector (defaults to runCommand). */
export type HostListenersRunner = (
    file: string,
    args: string[],
    options: { timeoutMs?: number; maxBuffer?: number },
) => Promise<HostListenersCommandResult>;

export interface HostListenerCollectorOptions {
    /** Runner override for tests. */
    runner?: HostListenersRunner;
    /** Override for the container hostname used to look up the running image. */
    hostname?: string;
    /** Image used for the host-namespace `/proc/net` dump; resolved from the running container when omitted. */
    image?: string;
    /** Read `/proc/net` from this root instead of the local machine (tests). */
    procRoot?: string;
    /** Skip the Docker host-namespace scan (tests); uses procRoot only. */
    localOnly?: boolean;
    /** Force the in-container flag (tests). */
    containerized?: boolean;
}

const defaultRunner: HostListenersRunner = (file, args, options) => runCommand(file, args, options);

const SOCKET_TABLES: ReadonlyArray<{ name: "tcp" | "tcp6" | "udp" | "udp6"; protocol: PortProtocol; ipv6: boolean }> = [
    { name: "tcp", protocol: "tcp", ipv6: false },
    { name: "tcp6", protocol: "tcp", ipv6: true },
    { name: "udp", protocol: "udp", ipv6: false },
    { name: "udp6", protocol: "udp", ipv6: true },
];

function formatIpv4(hex: string): string {
    const value = Number.parseInt(hex, 16);
    return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff].join(".");
}

function formatIpv6(hex: string): string {
    const bytes: number[] = [];
    for (let word = 0; word < 4; word++) {
        const value = Number.parseInt(hex.slice(word * 8, word * 8 + 8), 16);
        bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
    }
    const groups: string[] = [];
    for (let index = 0; index < 16; index += 2) {
        groups.push(((bytes[index] << 8) | bytes[index + 1]).toString(16));
    }
    // Compress the longest run of zero groups using the canonical "::" notation.
    let bestStart = -1;
    let bestLength = 0;
    for (let index = 0; index < groups.length;) {
        if (groups[index] !== "0") {
            index++;
            continue;
        }
        let end = index;
        while (end < groups.length && groups[end] === "0") {
            end++;
        }
        if (end - index > bestLength) {
            bestStart = index;
            bestLength = end - index;
        }
        index = end;
    }
    if (bestLength < 2) {
        return groups.join(":");
    }
    const before = groups.slice(0, bestStart).join(":");
    const after = groups.slice(bestStart + bestLength).join(":");
    return before + "::" + after;
}

function parseAddress(hex: string, ipv6: boolean): string | null {
    if (!/^[0-9A-Fa-f]+$/.test(hex)) {
        return null;
    }
    if (ipv6) {
        if (hex.length !== 32) {
            return null;
        }
        return normalizeHostIp(formatIpv6(hex));
    }
    if (hex.length !== 8) {
        return null;
    }
    return normalizeHostIp(formatIpv4(hex));
}

/** Parse one `/proc/net/tcp[6]` or `/proc/net/udp[6]` table into listening sockets. */
export function parseProcNetTable(text: string, protocol: PortProtocol, ipv6: boolean): HostListener[] {
    const listeners: HostListener[] = [];
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("sl")) {
            continue;
        }
        const parts = trimmed.split(/\s+/);
        if (parts.length < 4 || !/^\d+:$/.test(parts[0])) {
            continue;
        }
        const local = parts[1].split(":");
        if (local.length !== 2) {
            continue;
        }
        const state = parts[3].toUpperCase();
        // TCP listeners are LISTEN (0A); unconnected UDP sockets are CLOSE (07).
        if (protocol === "tcp" && state !== "0A") {
            continue;
        }
        if (protocol === "udp" && state !== "07") {
            continue;
        }
        if (!/^[0-9A-Fa-f]{1,4}$/.test(local[1])) {
            continue;
        }
        const port = Number.parseInt(local[1], 16);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            continue;
        }
        if (local[0].length !== (ipv6 ? 32 : 8)) {
            continue;
        }
        const hostIp = parseAddress(local[0], ipv6);
        listeners.push({ protocol, hostIp, port });
    }
    return listeners;
}

/** Parse a dump that separates tables with "##tcp", "##tcp6", "##udp" and "##udp6" markers. */
export function parseProcNetDump(text: string): HostListener[] {
    const listeners: HostListener[] = [];
    let current: (typeof SOCKET_TABLES)[number] | undefined;
    let buffer: string[] = [];
    const flush = () => {
        if (current) {
            listeners.push(...parseProcNetTable(buffer.join("\n"), current.protocol, current.ipv6));
        }
        buffer = [];
    };
    for (const line of text.split(/\r?\n/)) {
        const marker = /^##(tcp6?|udp6?)\s*$/.exec(line.trim());
        if (marker) {
            flush();
            current = SOCKET_TABLES.find((table) => table.name === marker[1]);
            continue;
        }
        if (current) {
            buffer.push(line);
        }
    }
    flush();
    return listeners;
}

function dedupeListeners(listeners: readonly HostListener[]): HostListener[] {
    const seen = new Set<string>();
    const unique: HostListener[] = [];
    for (const listener of listeners) {
        const key = listener.protocol + "\u0000" + (listener.hostIp ?? "*") + "\u0000" + listener.port;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        unique.push(listener);
    }
    return unique;
}

function readLocalProcNet(procRoot: string): string | null {
    const sections: string[] = [];
    for (const table of SOCKET_TABLES) {
        try {
            const text = fs.readFileSync(procRoot + "/net/" + table.name, "utf8");
            sections.push("##" + table.name + "\n" + text);
        } catch {
            // Some kernels omit IPv6 or UDP tables; keep the tables that exist.
        }
    }
    return sections.length > 0 ? sections.join("\n") : null;
}

function isContainerized(): boolean {
    try {
        return fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
    } catch {
        return false;
    }
}

function commandFailed(result: HostListenersCommandResult | undefined): boolean {
    return !result || result.code !== 0 || result.timedOut === true || result.error !== undefined;
}

async function resolveSelfImage(runner: HostListenersRunner, hostname: string): Promise<string | null> {
    const override = process.env.IMPILA_IMAGE;
    if (typeof override === "string" && override.trim().length > 0) {
        return override.trim();
    }
    const result = await runner("docker", ["inspect", "--format", "{{.Config.Image}}", hostname], {
        timeoutMs: HOST_LISTENERS_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
    });
    if (commandFailed(result)) {
        return null;
    }
    const image = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    return image.length > 0 ? image : null;
}

async function scanHostNamespace(runner: HostListenersRunner, image: string): Promise<string | null> {
    const script = 'for f in tcp tcp6 udp udp6; do echo "##$f"; cat /proc/net/$f; done';
    const result = await runner(
        "docker",
        [
            "run",
            "--rm",
            "--network",
            "host",
            "--pull",
            "never",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--entrypoint",
            "/bin/sh",
            image,
            "-c",
            script,
        ],
        { timeoutMs: HOST_LISTENERS_TIMEOUT_MS, maxBuffer: HOST_LISTENERS_MAX_BUFFER },
    );
    if (commandFailed(result) || result.stdout.length === 0) {
        return null;
    }
    return result.stdout;
}

/**
 * Discover host listening sockets. The Impila container scans the host network
 * namespace through a short-lived, read-only container using its own image so
 * host services (not just Docker-published ports) appear in the inventory. When
 * no Docker socket is available the local `/proc/net` tables are used instead.
 */
export async function collectHostListeners(options: HostListenerCollectorOptions = {}): Promise<HostListenerCollectionResult> {
    const runner = options.runner ?? defaultRunner;
    const containerized = options.containerized ?? isContainerized();
    if (!options.localOnly) {
        const image = options.image ?? (await resolveSelfImage(runner, options.hostname ?? os.hostname()));
        if (image) {
            const dump = await scanHostNamespace(runner, image);
            if (dump) {
                return { listeners: dedupeListeners(parseProcNetDump(dump)), failed: false };
            }
        }
    }
    const local = readLocalProcNet(options.procRoot ?? "/proc");
    if (local) {
        return { listeners: dedupeListeners(parseProcNetDump(local)), failed: containerized };
    }
    return { listeners: [], failed: containerized };
}
