import { describe, expect, it } from "vitest";
import {
    buildGatewayEndpointRouteInput,
    buildGatewaySettingsPatch,
    defaultGatewayEndpointRouteFormState,
    defaultGatewaySettingsFormState,
    formatGatewayDnsServersForEdit,
    formatGatewayUpstreamsForEdit,
    gatewayEndpointRouteFormStateFromRoute,
    isGatewayDnsServer,
    isValidGatewayAcmeDirectoryUrl,
    isValidGatewayImage,
    parseGatewayDnsServersInput,
    parseGatewayUpstreamInput,
} from "./gateway-admin";

describe("gateway upstream input helpers", () => {
    it("parses newline and comma separated upstreams, canonicalizes and dedupes them", () => {
        expect(parseGatewayUpstreamInput("192.168.68.121:6324\nDSH.Home:6324, 192.168.68.121:6324\n\nhttp://bad:80\n[::1]:8080")).toEqual({
            upstreams: ["192.168.68.121:6324", "dsh.home:6324", "[::1]:8080"],
            invalid: ["http://bad:80"],
        });
    });

    it("returns empty lists for blank input", () => {
        expect(parseGatewayUpstreamInput("  \n , ")).toEqual({ upstreams: [], invalid: [] });
    });

    it("formats stored upstreams for editing one per line", () => {
        expect(formatGatewayUpstreamsForEdit(["192.168.68.121:6324", " [::1]:8080 ", ""])).toBe("192.168.68.121:6324\n[::1]:8080");
        expect(formatGatewayUpstreamsForEdit(null)).toBe("");
        expect(formatGatewayUpstreamsForEdit(undefined)).toBe("");
    });
});

describe("gateway endpoint route form helpers", () => {
    it("builds default endpoint form state", () => {
        expect(defaultGatewayEndpointRouteFormState()).toEqual({
            name: "",
            enabled: true,
            ingressMode: "hostname",
            hostnamesInput: "",
            listenPort: "",
            upstreamsInput: "",
            healthChecks: true,
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "none",
        });
    });

    it("maps a stored hostname route into the form state", () => {
        const state = gatewayEndpointRouteFormStateFromRoute({
            service: "dsh",
            enabled: false,
            ingressMode: "hostname",
            hostnames: ["dsh.home", "api.home"],
            listenPort: 8000,
            upstreams: ["192.168.68.121:6324", "[::1]:8080"],
            healthChecks: false,
            healthPath: "/health",
            healthIntervalMs: 10000,
            healthTimeoutMs: 2500,
            algorithm: "round_robin",
            tlsMode: "static",
        });
        expect(state).toEqual({
            name: "dsh",
            enabled: false,
            ingressMode: "hostname",
            hostnamesInput: "dsh.home, api.home",
            listenPort: "",
            upstreamsInput: "192.168.68.121:6324\n[::1]:8080",
            healthChecks: false,
            healthPath: "/health",
            healthIntervalSeconds: "10",
            healthTimeoutSeconds: "2.5",
            algorithm: "round_robin",
            tlsMode: "none",
        });
    });

    it("maps a stored dedicated-port route without ACME TLS", () => {
        const state = gatewayEndpointRouteFormStateFromRoute({
            service: "dsh",
            enabled: true,
            ingressMode: "port",
            hostnames: [],
            listenPort: 8005,
            upstreams: ["10.0.0.5:8080"],
            healthChecks: true,
            healthPath: "/",
            healthIntervalMs: 5000,
            healthTimeoutMs: 2000,
            algorithm: "least_conn",
            tlsMode: "acme",
        });
        expect(state.listenPort).toBe("8005");
        expect(state.tlsMode).toBe("none");
        expect(state.hostnamesInput).toBe("");
    });

    it("builds a full hostname create payload", () => {
        const input = buildGatewayEndpointRouteInput(
            {
                name: " DSH ",
                enabled: true,
                ingressMode: "hostname",
                hostnamesInput: "DSH.Home, dsh.home, api.home",
                listenPort: "8000",
                upstreamsInput: "192.168.68.121:6324\nbad",
                healthChecks: true,
                healthPath: "/health",
                healthIntervalSeconds: "10",
                healthTimeoutSeconds: "2.5",
                algorithm: "round_robin",
                tlsMode: "acme",
            },
            { id: "route-1" },
        );
        expect(input).toEqual({
            id: "route-1",
            name: "DSH",
            enabled: true,
            upstreams: ["192.168.68.121:6324"],
            healthChecks: true,
            ingressMode: "hostname",
            hostnames: ["dsh.home", "api.home"],
            healthPath: "/health",
            healthIntervalMs: 10000,
            healthTimeoutMs: 2500,
            algorithm: "round_robin",
            tlsMode: "acme",
            listenPort: null,
        });
    });

    it("builds a dedicated-port payload with listenPort", () => {
        const input = buildGatewayEndpointRouteInput({
            name: "dsh",
            enabled: false,
            ingressMode: "port",
            hostnamesInput: "ignored.home",
            listenPort: "8005",
            upstreamsInput: "10.0.0.5:8080",
            healthChecks: false,
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "external",
        });
        expect(input.hostnames).toEqual([]);
        expect(input.listenPort).toBe(8005);
        expect(input.enabled).toBe(false);
        expect("id" in input).toBe(false);
    });

    it("sends a null listenPort when the dedicated port is left automatic", () => {
        const input = buildGatewayEndpointRouteInput({
            name: "dsh",
            enabled: true,
            ingressMode: "port",
            hostnamesInput: "",
            listenPort: "",
            upstreamsInput: "10.0.0.5:8080",
            healthChecks: true,
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "none",
        });
        expect(input.listenPort).toBeNull();
    });
});

describe("gateway settings helpers", () => {
    it("parses DNS servers, dedupes and reports invalid entries", () => {
        expect(parseGatewayDnsServersInput("1.1.1.1, 9.9.9.9\n1.1.1.1\n2606:4700:4700::1111\nnot-an-ip\n999.1.1.1")).toEqual({
            servers: ["1.1.1.1", "9.9.9.9", "2606:4700:4700::1111"],
            invalid: ["not-an-ip", "999.1.1.1"],
        });
        expect(isGatewayDnsServer("192.168.1.53")).toBe(true);
        expect(isGatewayDnsServer("::1")).toBe(true);
        expect(isGatewayDnsServer("dns.home")).toBe(false);
        expect(isGatewayDnsServer("192.168.1.999")).toBe(false);
    });

    it("formats stored DNS servers for editing one per line", () => {
        expect(formatGatewayDnsServersForEdit(["1.1.1.1", " 9.9.9.9 ", ""])).toBe("1.1.1.1\n9.9.9.9");
        expect(formatGatewayDnsServersForEdit(null)).toBe("");
    });

    it("validates ACME directory URLs and gateway images", () => {
        expect(isValidGatewayAcmeDirectoryUrl("")).toBe(true);
        expect(isValidGatewayAcmeDirectoryUrl("  ")).toBe(true);
        expect(isValidGatewayAcmeDirectoryUrl("https://step-ca.home/acme/acme/directory")).toBe(true);
        expect(isValidGatewayAcmeDirectoryUrl("http://step-ca.home/acme/acme/directory")).toBe(false);
        expect(isValidGatewayAcmeDirectoryUrl("https://step-ca.home/acme dir")).toBe(false);
        expect(isValidGatewayAcmeDirectoryUrl("not-a-url")).toBe(false);
        expect(isValidGatewayAcmeDirectoryUrl("https://")).toBe(false);
        expect(isValidGatewayImage(" caddy:2.11.9-alpine ")).toBe(true);
        expect(isValidGatewayImage("   ")).toBe(false);
    });

    it("builds settings form state from overview settings or defaults", () => {
        expect(defaultGatewaySettingsFormState(null)).toEqual({
            enabled: true,
            image: "ghcr.io/kele23/impila-gateway:latest",
            acmeDirectory: "",
            acmeTrustedRootPem: "",
            acmeDisableTlsAlpn: false,
            dnsServersInput: "",
        });
        expect(
            defaultGatewaySettingsFormState({
                enabled: false,
                image: "caddy:2.12",
                httpPort: 80,
                httpsPort: 443,
                portPool: [8000],
                acmeDirectory: "https://ca.home/acme",
                acmeTrustedRootPem: "-----BEGIN CERTIFICATE-----\nabc",
                acmeDisableTlsAlpn: true,
                dnsServers: ["1.1.1.1", "9.9.9.9"],
                dataUdpPort: null,
                dataWsPort: null,
            }),
        ).toEqual({
            enabled: false,
            image: "caddy:2.12",
            acmeDirectory: "https://ca.home/acme",
            acmeTrustedRootPem: "-----BEGIN CERTIFICATE-----\nabc",
            acmeDisableTlsAlpn: true,
            dnsServersInput: "1.1.1.1\n9.9.9.9",
        });
    });

    it("builds the settings patch and clears empty optional fields", () => {
        expect(
            buildGatewaySettingsPatch({
                enabled: false,
                image: " caddy:2.12 ",
                acmeDirectory: " https://ca.home/acme ",
                acmeTrustedRootPem: " -----BEGIN CERTIFICATE-----\nabc \n",
                acmeDisableTlsAlpn: true,
                dnsServersInput: "1.1.1.1, 2606:4700:4700::1111\nbad",
            }),
        ).toEqual({
            enabled: false,
            image: "caddy:2.12",
            acmeDirectory: "https://ca.home/acme",
            acmeTrustedRootPem: "-----BEGIN CERTIFICATE-----\nabc",
            acmeDisableTlsAlpn: true,
            dnsServers: ["1.1.1.1", "2606:4700:4700::1111"],
        });
        expect(
            buildGatewaySettingsPatch({
                enabled: true,
                image: "caddy:2.11.9-alpine",
                acmeDirectory: "   ",
                acmeTrustedRootPem: "  ",
                acmeDisableTlsAlpn: false,
                dnsServersInput: "",
            }),
        ).toEqual({
            enabled: true,
            image: "caddy:2.11.9-alpine",
            acmeDirectory: null,
            acmeTrustedRootPem: null,
            acmeDisableTlsAlpn: false,
            dnsServers: [],
        });
    });
});
