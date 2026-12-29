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
});
