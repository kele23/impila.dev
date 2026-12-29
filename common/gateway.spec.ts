import { describe, expect, it } from "vitest";
import {
    formatGatewayUpstreamAddress,
    gatewayUpstreamKey,
    isGatewayAlgorithm,
    isGatewayPort,
    isGatewayTlsMode,
    normalizeGatewayHealthPath,
    normalizeGatewayHostname,
    normalizeGatewayHostnames,
    normalizeGatewayUpstreams,
    parseGatewayUpstream,
} from "./gateway";

describe("gateway shared helpers", () => {
    it("normalizes and validates hostnames", () => {
        expect(normalizeGatewayHostname(" App.Example.COM. ")).toBe("app.example.com");
        expect(normalizeGatewayHostname("localhost")).toBe("localhost");
        expect(normalizeGatewayHostname("127.0.0.1")).toBeNull();
        expect(normalizeGatewayHostname("https://app.example.com")).toBeNull();
        expect(normalizeGatewayHostname("app.example.com:8080")).toBeNull();
        expect(normalizeGatewayHostname("*.example.com")).toBeNull();
        expect(normalizeGatewayHostname("app_example.com")).toBeNull();
        expect(normalizeGatewayHostname("")).toBeNull();
        expect(normalizeGatewayHostname(123)).toBeNull();
        expect(normalizeGatewayHostnames(["A.example.com", "a.example.com", "bad host", 42])).toEqual({
            hostnames: ["a.example.com"],
            invalid: ["bad host", "42"],
        });
        expect(normalizeGatewayHostnames("nope")).toEqual({ hostnames: [], invalid: [] });
    });

    it("normalizes health paths", () => {
        expect(normalizeGatewayHealthPath(undefined)).toBe("/");
        expect(normalizeGatewayHealthPath("  ")).toBe("/");
        expect(normalizeGatewayHealthPath(" /healthz ")).toBe("/healthz");
        expect(normalizeGatewayHealthPath("healthz")).toBeNull();
        expect(normalizeGatewayHealthPath("/a b")).toBeNull();
        expect(normalizeGatewayHealthPath("/" + "a".repeat(600))).toBeNull();
    });

    it("checks ports, algorithms, tls modes and upstream formatting", () => {
        expect(isGatewayPort(80)).toBe(true);
        expect(isGatewayPort(65535)).toBe(true);
        expect(isGatewayPort(0)).toBe(false);
        expect(isGatewayPort(70000)).toBe(false);
        expect(isGatewayPort(80.5)).toBe(false);
        expect(isGatewayPort("80")).toBe(false);
        expect(isGatewayAlgorithm("least_conn")).toBe(true);
        expect(isGatewayAlgorithm("round_robin")).toBe(true);
        expect(isGatewayAlgorithm("ip_hash")).toBe(false);
        expect(isGatewayTlsMode("acme")).toBe(true);
        expect(isGatewayTlsMode("static")).toBe(true);
        expect(isGatewayTlsMode("invalid")).toBe(false);
        expect(formatGatewayUpstreamAddress("10.0.0.5", 3000)).toBe("10.0.0.5:3000");
        expect(formatGatewayUpstreamAddress("fd00::5", 3000)).toBe("[fd00::5]:3000");
        expect(formatGatewayUpstreamAddress("[fd00::5]", 3000)).toBe("[fd00::5]:3000");
        expect(gatewayUpstreamKey("http://10.0.0.5:3000/")).toBe("10.0.0.5:3000");
        expect(gatewayUpstreamKey("https://[fd00::5]:3000")).toBe("[fd00::5]:3000");
    });

    it("parses and normalizes explicit endpoint upstreams", () => {
        expect(parseGatewayUpstream("192.168.68.121:6324")).toEqual({
            host: "192.168.68.121",
            port: 6324,
            address: "192.168.68.121:6324",
        });
        expect(parseGatewayUpstream(" App.Home.:8080 ")).toEqual({ host: "app.home", port: 8080, address: "app.home:8080" });
        expect(parseGatewayUpstream("[fd00::5]:3000")).toEqual({ host: "fd00::5", port: 3000, address: "[fd00::5]:3000" });
        for (const invalid of [
            "http://10.0.0.5:3000",
            "10.0.0.5",
            "10.0.0.5:0",
            "10.0.0.5:65536",
            "256.1.1.1:80",
            "fd00::5:3000",
            "bad host:80",
            "user@host:80",
            "host:80/path",
            42,
        ]) {
            expect(parseGatewayUpstream(invalid)).toBeNull();
        }
        expect(normalizeGatewayUpstreams(["10.0.0.5:3000", "10.0.0.5:3000", "bad", "[fd00::5]:443", "APP.home:8080"])).toEqual({
            upstreams: ["10.0.0.5:3000", "[fd00::5]:443", "app.home:8080"],
            invalid: ["bad"],
        });
        expect(normalizeGatewayUpstreams("nope")).toEqual({ upstreams: [], invalid: [] });
    });
});
