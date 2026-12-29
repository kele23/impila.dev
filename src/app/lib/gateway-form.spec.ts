import { describe, expect, it } from "vitest";
import {
    availableGatewayPortOptions,
    buildGatewayRouteInput,
    defaultGatewayRouteFormState,
    formatGatewayHostnamesForEdit,
    msToSeconds,
    parseGatewayHostnameInput,
    secondsToMs,
} from "./gateway-form";

describe("gateway hostname helpers", () => {
    it("parses comma and newline separated hostnames, lower-cases and dedupes them", () => {
        expect(parseGatewayHostnameInput("App.Example.com, api.example.com\napp.example.com\n\n  API.Example.com  ")).toEqual([
            "app.example.com",
            "api.example.com",
        ]);
    });

    it("strips a trailing dot and ignores empty entries", () => {
        expect(parseGatewayHostnameInput("example.com., ,")).toEqual(["example.com"]);
        expect(parseGatewayHostnameInput("")).toEqual([]);
    });

    it("formats hostnames for editing as a comma-separated string", () => {
        expect(formatGatewayHostnamesForEdit(["app.example.com", "api.example.com"])).toBe("app.example.com, api.example.com");
        expect(formatGatewayHostnamesForEdit(null)).toBe("");
        expect(formatGatewayHostnamesForEdit(undefined)).toBe("");
    });
});

describe("gateway time helpers", () => {
    it("converts seconds to milliseconds and back", () => {
        expect(secondsToMs(5)).toBe(5000);
        expect(secondsToMs(0.5)).toBe(500);
        expect(secondsToMs(1.2345)).toBe(1235);
        expect(msToSeconds(2000)).toBe(2);
        expect(msToSeconds(500)).toBe(0.5);
        expect(msToSeconds(secondsToMs(12.5))).toBe(12.5);
    });
});

describe("gateway port pool options", () => {
    const pool = [8002, 8000, 8001, 8000];
    const routes = [
        { id: "a", listenPort: 8000 },
        { id: "b", listenPort: 8001 },
        { id: "c", listenPort: null },
    ];

    it("excludes ports used by other routes and sorts the result", () => {
        expect(availableGatewayPortOptions(pool, routes, "a")).toEqual([8002]);
        expect(availableGatewayPortOptions(pool, routes, null)).toEqual([8002]);
    });

    it("excludes the editing route own current port by default", () => {
        expect(availableGatewayPortOptions(pool, [{ id: "a", listenPort: 8000 }], "a")).toEqual([8001, 8002]);
    });

    it("can keep the editing route current port selectable", () => {
        expect(availableGatewayPortOptions(pool, routes, "a", { includeEditingCurrentPort: true })).toEqual([8000, 8002]);
    });

    it("ignores null listen ports and non-integer pool entries", () => {
        expect(availableGatewayPortOptions([8000, Number.NaN, 8001], [{ id: "a", listenPort: null }], "a")).toEqual([8000, 8001]);
    });
});

describe("gateway route payload builder", () => {
    it("prefills a new route form with API defaults and the first service port", () => {
        expect(defaultGatewayRouteFormState([8080, 9090])).toEqual({
            ingressMode: "hostname",
            hostnamesInput: "",
            listenPort: "",
            targetPort: "8080",
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "none",
            enabled: true,
        });
        expect(defaultGatewayRouteFormState().targetPort).toBe("");
    });

    it("builds a full hostname create payload without listenPort or id", () => {
        const input = buildGatewayRouteInput(
            {
                ingressMode: "hostname",
                hostnamesInput: "App.Example.com, api.example.com",
                listenPort: "8000",
                targetPort: "8080",
                healthPath: "/health",
                healthIntervalSeconds: "10",
                healthTimeoutSeconds: "2.5",
                algorithm: "round_robin",
                tlsMode: "acme",
                enabled: false,
            },
            { stack: "demo", service: "web" },
        );
        expect(input).toEqual({
            stack: "demo",
            service: "web",
            enabled: false,
            targetPort: 8080,
            ingressMode: "hostname",
            hostnames: ["app.example.com", "api.example.com"],
            healthPath: "/health",
            healthIntervalMs: 10000,
            healthTimeoutMs: 2500,
            algorithm: "round_robin",
            tlsMode: "acme",
            tlsCertRef: null,
        });
        expect(input).not.toHaveProperty("listenPort");
        expect(input).not.toHaveProperty("id");
    });

    it("omits listenPort in port mode when automatic allocation is selected", () => {
        const input = buildGatewayRouteInput(
            {
                ingressMode: "port",
                hostnamesInput: "ignored.example.com",
                listenPort: "",
                targetPort: "3000",
                healthPath: "",
                healthIntervalSeconds: "5",
                healthTimeoutSeconds: "2",
                algorithm: "least_conn",
                tlsMode: "none",
                enabled: true,
            },
            { stack: "demo", service: "api" },
        );
        expect(input.ingressMode).toBe("port");
        expect(input.hostnames).toEqual([]);
        expect(input.healthPath).toBe("/");
        expect(input).not.toHaveProperty("listenPort");
    });

    it("includes listenPort in port mode when a specific port is chosen", () => {
        const input = buildGatewayRouteInput(
            {
                ingressMode: "port",
                hostnamesInput: "",
                listenPort: "8001",
                targetPort: "3000",
                healthPath: "/",
                healthIntervalSeconds: "5",
                healthTimeoutSeconds: "2",
                algorithm: "least_conn",
                tlsMode: "external",
                enabled: true,
            },
            { stack: "demo", service: "api" },
        );
        expect(input.listenPort).toBe(8001);
        expect(input.hostnames).toEqual([]);
    });

    it("includes the id when editing an existing route", () => {
        const input = buildGatewayRouteInput(
            {
                ingressMode: "hostname",
                hostnamesInput: "app.example.com",
                listenPort: "",
                targetPort: "8080",
                healthPath: "/",
                healthIntervalSeconds: "5",
                healthTimeoutSeconds: "2",
                algorithm: "least_conn",
                tlsMode: "none",
                enabled: true,
            },
            { stack: "demo", service: "web", id: "route-1" },
        );
        expect(input.id).toBe("route-1");
        expect(input.hostnames).toEqual(["app.example.com"]);
    });
});
