import { describe, expect, test } from "vitest";
import {
    aggregateDockerStats,
    formatBytes,
    parseCpuPercent,
    parseMemAmount,
    parseMemUsage,
} from "./util-hoststats";

describe("parseMemAmount", () => {
    test("binary units", () => {
        expect(parseMemAmount("1.5GiB")).toBe(1.5 * 1024 ** 3);
        expect(parseMemAmount("96.79MiB")).toBeCloseTo(96.79 * 1024 ** 2, 5);
        expect(parseMemAmount("512 B")).toBe(512);
    });

    test("decimal units", () => {
        expect(parseMemAmount("2GB")).toBe(2 * 1000 ** 3);
    });

    test("rejects docker placeholders and garbage", () => {
        expect(parseMemAmount("")).toBeNull();
        expect(parseMemAmount("--")).toBeNull();
        expect(parseMemAmount("10 XB")).toBeNull();
    });
});

describe("parseMemUsage", () => {
    test("splits used and limit", () => {
        const r = parseMemUsage("96.79MiB / 30.68GiB");
        expect(r).not.toBeNull();
        expect(r?.used).toBeCloseTo(96.79 * 1024 ** 2, 5);
        expect(r?.limit).toBeCloseTo(30.68 * 1024 ** 3, 5);
    });

    test("rejects malformed", () => {
        expect(parseMemUsage(undefined)).toBeNull();
        expect(parseMemUsage("only-one")).toBeNull();
        expect(parseMemUsage("-- / --")).toBeNull();
    });
});

describe("parseCpuPercent", () => {
    test("parses the docker format", () => {
        expect(parseCpuPercent("0.30%")).toBeCloseTo(0.3);
        expect(parseCpuPercent(" 12.5 % ")).toBeCloseTo(12.5);
    });

    test("rejects placeholders", () => {
        expect(parseCpuPercent("--")).toBeNull();
        expect(parseCpuPercent(undefined)).toBeNull();
    });
});

describe("aggregateDockerStats", () => {
    test("empty and missing inputs", () => {
        expect(aggregateDockerStats(null)).toEqual({ cpuPercent: 0,
            memUsedBytes: 0,
            memLimitBytes: 0,
            containerCount: 0 });
        expect(aggregateDockerStats({}).containerCount).toBe(0);
    });

    test("sums cpu and memory across containers", () => {
        const r = aggregateDockerStats({
            a: { CPUPerc: "10.00%",
                MemUsage: "1GiB / 32GiB" },
            b: { CPUPerc: "2.50%",
                MemUsage: "512MiB / 32GiB" },
        });
        expect(r.containerCount).toBe(2);
        expect(r.cpuPercent).toBeCloseTo(12.5);
        expect(r.memUsedBytes).toBeCloseTo(1.5 * 1024 ** 3, 5);
        expect(r.memLimitBytes).toBe(32 * 1024 ** 3);
    });

    test("counts rows it cannot parse without polluting totals", () => {
        const r = aggregateDockerStats({ x: { CPUPerc: "--",
            MemUsage: "--" } });
        expect(r.containerCount).toBe(1);
        expect(r.cpuPercent).toBe(0);
        expect(r.memUsedBytes).toBe(0);
        expect(r.memLimitBytes).toBe(0);
    });
});

describe("formatBytes", () => {
    test("humanizes with one decimal below 100", () => {
        expect(formatBytes(0)).toBe("0 B");
        expect(formatBytes(-5)).toBe("0 B");
        expect(formatBytes(1024)).toBe("1.0 KiB");
        expect(formatBytes(30.68 * 1024 ** 3)).toBe("30.7 GiB");
        expect(formatBytes(123 * 1024 ** 2)).toBe("123 MiB");
    });
});
