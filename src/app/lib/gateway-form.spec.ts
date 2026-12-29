import { describe, expect, it } from "vitest";
import {
    availableGatewayPortOptions,
    buildGatewayStaticCertificateInput,
    buildGatewayRouteInput,
    defaultGatewayRouteTlsMode,
    defaultGatewayRouteFormState,
    formatGatewayHostnamesForEdit,
    isStaticCertificateUploadRequired,
    isValidGatewayCertificatePem,
    isValidGatewayPrivateKeyPem,
    msToSeconds,
    nextGatewayTlsModeAfterIngressChange,
    parseGatewayHostnameInput,
    secondsToMs,
    validateGatewayStaticCertificateInput,
} from "./gateway-form";

const VALID_CERTIFICATE_PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const VALID_PRIVATE_KEY_PEM = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n";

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
            tlsMode: "acme",
            certificatePem: "",
            privateKeyPem: "",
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
                certificatePem: "",
                privateKeyPem: "",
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
                certificatePem: "",
                privateKeyPem: "",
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
                certificatePem: "",
                privateKeyPem: "",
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
                certificatePem: "",
                privateKeyPem: "",
                enabled: true,
            },
            { stack: "demo", service: "web", id: "route-1" },
        );
        expect(input.id).toBe("route-1");
        expect(input.hostnames).toEqual(["app.example.com"]);
    });

    it("includes staticCertificate when a static TLS route provides both PEM values", () => {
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
                tlsMode: "static",
                certificatePem: "  " + VALID_CERTIFICATE_PEM + "  ",
                privateKeyPem: "  " + VALID_PRIVATE_KEY_PEM + "  ",
                enabled: true,
            },
            { stack: "demo", service: "web" },
        );
        expect(input.tlsCertRef).toBeNull();
        expect(input.staticCertificate).toEqual({
            certificatePem: VALID_CERTIFICATE_PEM.trim(),
            privateKeyPem: VALID_PRIVATE_KEY_PEM.trim(),
        });
    });

    it("omits staticCertificate when either PEM field is empty or the TLS mode is not static", () => {
        const base = {
            ingressMode: "hostname" as const,
            hostnamesInput: "app.example.com",
            listenPort: "",
            targetPort: "8080",
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn" as const,
            enabled: true,
        };
        expect(
            buildGatewayRouteInput(
                { ...base, tlsMode: "static", certificatePem: VALID_CERTIFICATE_PEM, privateKeyPem: "" },
                { stack: "demo", service: "web" },
            ),
        ).not.toHaveProperty("staticCertificate");
        expect(
            buildGatewayRouteInput(
                { ...base, tlsMode: "acme", certificatePem: VALID_CERTIFICATE_PEM, privateKeyPem: VALID_PRIVATE_KEY_PEM },
                { stack: "demo", service: "web" },
            ),
        ).not.toHaveProperty("staticCertificate");
    });
});

describe("gateway TLS mode defaults", () => {
    it("defaults new hostname routes to ACME and port routes to none", () => {
        expect(defaultGatewayRouteFormState().tlsMode).toBe("acme");
        expect(defaultGatewayRouteTlsMode("hostname")).toBe("acme");
        expect(defaultGatewayRouteTlsMode("port")).toBe("none");
    });

    it("follows the per-ingress default only while the current mode is still the previous default", () => {
        expect(nextGatewayTlsModeAfterIngressChange("acme", "hostname", "port")).toBe("none");
        expect(nextGatewayTlsModeAfterIngressChange("none", "port", "hostname")).toBe("acme");
        expect(nextGatewayTlsModeAfterIngressChange("external", "port", "hostname")).toBe("external");
        expect(nextGatewayTlsModeAfterIngressChange("none", "hostname", "port")).toBe("none");
    });

    it("falls back to none when a hostname route with static or ACME TLS switches to a dedicated port", () => {
        expect(nextGatewayTlsModeAfterIngressChange("static", "hostname", "port")).toBe("none");
        expect(nextGatewayTlsModeAfterIngressChange("acme", "hostname", "port")).toBe("none");
    });
});

describe("gateway static certificate helpers", () => {
    it("validates basic PEM shapes", () => {
        expect(isValidGatewayCertificatePem(VALID_CERTIFICATE_PEM)).toBe(true);
        expect(isValidGatewayCertificatePem("not a certificate")).toBe(false);
        expect(isValidGatewayCertificatePem("-----BEGIN CERTIFICATE-----\nMIIB")).toBe(false);
        expect(isValidGatewayPrivateKeyPem(VALID_PRIVATE_KEY_PEM)).toBe(true);
        expect(isValidGatewayPrivateKeyPem("-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----")).toBe(true);
        expect(isValidGatewayPrivateKeyPem("not a key")).toBe(false);
    });

    it("requires both values for new or switched static routes and allows keeping an existing one", () => {
        expect(isStaticCertificateUploadRequired("static", null)).toBe(true);
        expect(isStaticCertificateUploadRequired("static", "acme")).toBe(true);
        expect(isStaticCertificateUploadRequired("static", "static")).toBe(false);
        expect(isStaticCertificateUploadRequired("acme", null)).toBe(false);
        expect(validateGatewayStaticCertificateInput({ certificatePem: "", privateKeyPem: "" }, { required: true })).toEqual({
            certificatePem: "gateway.tls.errors.certificateRequired",
            privateKeyPem: "gateway.tls.errors.privateKeyRequired",
        });
        expect(validateGatewayStaticCertificateInput({ certificatePem: "", privateKeyPem: "" }, { required: false })).toEqual({});
        expect(
            validateGatewayStaticCertificateInput({ certificatePem: VALID_CERTIFICATE_PEM, privateKeyPem: "" }, { required: false }),
        ).toEqual({ privateKeyPem: "gateway.tls.errors.privateKeyRequired" });
        expect(validateGatewayStaticCertificateInput({ certificatePem: "bad", privateKeyPem: "bad" }, { required: true })).toEqual({
            certificatePem: "gateway.tls.errors.certificateInvalid",
            privateKeyPem: "gateway.tls.errors.privateKeyInvalid",
        });
        expect(
            validateGatewayStaticCertificateInput(
                { certificatePem: VALID_CERTIFICATE_PEM, privateKeyPem: VALID_PRIVATE_KEY_PEM },
                { required: true },
            ),
        ).toEqual({});
    });

    it("builds a static upload only when both values are provided", () => {
        expect(
            buildGatewayStaticCertificateInput({
                certificatePem: " " + VALID_CERTIFICATE_PEM + " ",
                privateKeyPem: VALID_PRIVATE_KEY_PEM,
            }),
        ).toEqual({ certificatePem: VALID_CERTIFICATE_PEM.trim(), privateKeyPem: VALID_PRIVATE_KEY_PEM.trim() });
        expect(buildGatewayStaticCertificateInput({ certificatePem: VALID_CERTIFICATE_PEM, privateKeyPem: "" })).toBeUndefined();
    });
});
