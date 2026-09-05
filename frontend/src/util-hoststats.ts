/**
 * Host resource stats derived from `docker stats --format json --no-stream`
 * (the payload behind the `dockerStats` agent event). Pure parsing helpers
 * so the Home dashboard stays thin; spec beside this file.
 */

export interface DockerStatsEntry {
    CPUPerc?: string;
    MemUsage?: string;
}

export interface HostStats {
    /** Summed CPU percent across containers (can exceed 100 on multi-core). */
    cpuPercent: number;
    memUsedBytes: number;
    /** Host allocatable memory, taken from the containers' common limit. */
    memLimitBytes: number;
    containerCount: number;
}

const UNITS: Record<string, number> = {
    "B": 1,
    "KiB": 1024,
    "MiB": 1024 ** 2,
    "GiB": 1024 ** 3,
    "TiB": 1024 ** 4,
    "KB": 1000,
    "MB": 1000 ** 2,
    "GB": 1000 ** 3,
    "TB": 1000 ** 4,
};

/** "96.79MiB" -> bytes. Returns null for anything docker emits as "--". */
export function parseMemAmount(text: string): number | null {
    const m = /^\s*([\d.]+)\s*([KMGT]?i?B)\s*$/.exec(text);
    if (!m) {
        return null;
    }
    const value = Number.parseFloat(m[1]);
    const unit = UNITS[m[2]];
    if (!Number.isFinite(value) || unit === undefined) {
        return null;
    }
    return value * unit;
}

/** "used / limit" split, both sides parsed. */
export function parseMemUsage(text: string | undefined): { used: number; limit: number } | null {
    if (!text) {
        return null;
    }
    const parts = text.split("/");
    if (parts.length !== 2) {
        return null;
    }
    const used = parseMemAmount(parts[0]);
    const limit = parseMemAmount(parts[1]);
    if (used === null || limit === null) {
        return null;
    }
    return { used,
        limit };
}

/** "0.30%" -> 0.3. */
export function parseCpuPercent(text: string | undefined): number | null {
    if (!text) {
        return null;
    }
    const m = /^\s*([\d.]+)\s*%\s*$/.exec(text);
    if (!m) {
        return null;
    }
    const value = Number.parseFloat(m[1]);
    return Number.isFinite(value) ? value : null;
}

export function aggregateDockerStats(stats: Record<string, DockerStatsEntry> | null | undefined): HostStats {
    const out: HostStats = { cpuPercent: 0,
        memUsedBytes: 0,
        memLimitBytes: 0,
        containerCount: 0 };
    if (!stats) {
        return out;
    }
    for (const entry of Object.values(stats)) {
        out.containerCount += 1;
        out.cpuPercent += parseCpuPercent(entry.CPUPerc) ?? 0;
        const mem = parseMemUsage(entry.MemUsage);
        if (mem) {
            out.memUsedBytes += mem.used;
            // Every container reports the host's allocatable memory as the
            // same denominator; assigning (not summing) keeps it correct.
            out.memLimitBytes = mem.limit;
        }
    }
    return out;
}

const FORMAT_UNITS = [ "B", "KiB", "MiB", "GiB", "TiB" ];

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 B";
    }
    let value = bytes;
    let i = 0;
    while (value >= 1024 && i < FORMAT_UNITS.length - 1) {
        value /= 1024;
        i += 1;
    }
    return `${value.toFixed(value >= 100 ? 0 : 1)} ${FORMAT_UNITS[i]}`;
}
