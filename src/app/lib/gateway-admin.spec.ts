import { describe, expect, it } from "vitest";
import {
    buildGatewayEndpointRouteInput,
    buildGatewayJoinRouteInput,
    buildGatewayPeerNameMap,
    buildGatewaySettingsPatch,
    defaultGatewayEndpointRouteFormState,
    defaultGatewayJoinRouteFormState,
    defaultGatewaySettingsFormState,
    formatGatewayDnsServersForEdit,
    formatGatewayTrustedProxiesForEdit,
    formatGatewayUpstreamsForEdit,
    formatGatewayCertificateDate,
    gatewayCertificateExpiryTone,
    gatewayCertificateHolderName,
    gatewayCertificateSourceKey,
    gatewayEndpointRouteFormStateFromRoute,
    gatewaySharedRouteBlockedReason,
    gatewaySharedRouteReasonKey,
    gatewayWarningTitleKey,
    gatewayWarningsForRoute,
    isGatewayDataPlaneUnavailable,
    isGatewayDnsServer,
    isGatewayTrustedProxy,
    isValidGatewayAcmeDirectoryUrl,
    isValidGatewayImage,
    mapGatewayDataPlaneStatus,
    mapGatewayCertificates,
    mapGatewayWarnings,
    parseGatewayDnsServersInput,
    parseGatewayTrustedProxiesInput,
    parseGatewayUpstreamInput,
    summarizeGatewayRouteParticipants,
    validateGatewayJoinRouteFormState,
} from "./gateway-admin";
import { GATEWAY_DEFAULT_IMAGE, type GatewayRemoteRoute, type GatewayRouteParticipant, type GatewayWarning } from "../../../common/gateway";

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
            tlsMode: "acme",
            certificatePem: "",
            privateKeyPem: "",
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
            tlsMode: "static",
            certificatePem: "",
            privateKeyPem: "",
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
                certificatePem: "",
                privateKeyPem: "",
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
            certificatePem: "",
            privateKeyPem: "",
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
            certificatePem: "",
            privateKeyPem: "",
        });
        expect(input.listenPort).toBeNull();
    });

    it("includes staticCertificate for a hostname static endpoint route", () => {
        const input = buildGatewayEndpointRouteInput({
            name: "dsh",
            enabled: true,
            ingressMode: "hostname",
            hostnamesInput: "dsh.home",
            listenPort: "",
            upstreamsInput: "10.0.0.5:8080",
            healthChecks: true,
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "static",
            certificatePem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
            privateKeyPem: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
        });
        expect(input.staticCertificate).toEqual({
            certificatePem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
            privateKeyPem: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
        });
    });

    it("omits staticCertificate for an existing static route edit with empty PEM fields", () => {
        const input = buildGatewayEndpointRouteInput({
            name: "dsh",
            enabled: true,
            ingressMode: "hostname",
            hostnamesInput: "dsh.home",
            listenPort: "",
            upstreamsInput: "10.0.0.5:8080",
            healthChecks: true,
            healthPath: "/",
            healthIntervalSeconds: "5",
            healthTimeoutSeconds: "2",
            algorithm: "least_conn",
            tlsMode: "static",
            certificatePem: "",
            privateKeyPem: "",
        });
        expect(input).not.toHaveProperty("staticCertificate");
        expect(input.tlsMode).toBe("static");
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

    it("parses trusted proxy IPs and CIDRs, dedupes and reports invalid entries", () => {
        expect(parseGatewayTrustedProxiesInput("10.0.0.0/8, 192.168.1.10\n10.0.0.0/8\nFD00::/64\nproxy.home\n10.0.0.0/33")).toEqual({
            proxies: ["10.0.0.0/8", "192.168.1.10", "fd00::/64"],
            invalid: ["proxy.home", "10.0.0.0/33"],
        });
        expect(isGatewayTrustedProxy("10.0.0.0/8")).toBe(true);
        expect(isGatewayTrustedProxy("::1")).toBe(true);
        expect(isGatewayTrustedProxy("proxy.home")).toBe(false);
        expect(formatGatewayTrustedProxiesForEdit(["10.0.0.0/8", " 192.168.1.10 ", ""])).toBe("10.0.0.0/8\n192.168.1.10");
        expect(formatGatewayTrustedProxiesForEdit(null)).toBe("");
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
            image: GATEWAY_DEFAULT_IMAGE,
            acmeDirectory: "",
            acmeTrustedRootPem: "",
            acmeDisableTlsAlpn: false,
            hstsEnabled: true,
            dnsServersInput: "",
            trustedProxiesInput: "",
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
                hstsEnabled: false,
                trustedProxies: ["10.0.0.0/8", "192.168.1.10"],
                dataUdpPort: null,
                dataWsPort: null,
            }),
        ).toEqual({
            enabled: false,
            image: "caddy:2.12",
            acmeDirectory: "https://ca.home/acme",
            acmeTrustedRootPem: "-----BEGIN CERTIFICATE-----\nabc",
            acmeDisableTlsAlpn: true,
            hstsEnabled: false,
            dnsServersInput: "1.1.1.1\n9.9.9.9",
            trustedProxiesInput: "10.0.0.0/8\n192.168.1.10",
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
                hstsEnabled: false,
                dnsServersInput: "1.1.1.1, 2606:4700:4700::1111\nbad",
                trustedProxiesInput: "10.0.0.0/8, 10.0.0.0/8\n192.168.1.10\nbad",
            }),
        ).toEqual({
            enabled: false,
            image: "caddy:2.12",
            acmeDirectory: "https://ca.home/acme",
            acmeTrustedRootPem: "-----BEGIN CERTIFICATE-----\nabc",
            acmeDisableTlsAlpn: true,
            hstsEnabled: false,
            dnsServers: ["1.1.1.1", "2606:4700:4700::1111"],
            trustedProxies: ["10.0.0.0/8", "192.168.1.10"],
        });
        expect(
            buildGatewaySettingsPatch({
                enabled: true,
                image: "caddy:2.11.9-alpine",
                acmeDirectory: "   ",
                acmeTrustedRootPem: "  ",
                acmeDisableTlsAlpn: false,
                hstsEnabled: true,
                dnsServersInput: "",
                trustedProxiesInput: "",
            }),
        ).toEqual({
            enabled: true,
            image: "caddy:2.11.9-alpine",
            acmeDirectory: null,
            acmeTrustedRootPem: null,
            acmeDisableTlsAlpn: false,
            hstsEnabled: true,
            dnsServers: [],
            trustedProxies: [],
        });
    });
});

describe("gateway join route form helpers", () => {
    it("defaults the join form from an announcement and local context", () => {
        const remote = { stack: "web", service: "app", targetPort: 8080 };
        expect(defaultGatewayJoinRouteFormState(remote)).toEqual({
            stack: "web",
            service: "app",
            targetPort: "8080",
            enabled: true,
        });
        expect(defaultGatewayJoinRouteFormState(remote, { stack: " local-web ", service: "api" })).toEqual({
            stack: "local-web",
            service: "api",
            targetPort: "8080",
            enabled: true,
        });
        expect(defaultGatewayJoinRouteFormState(null)).toEqual({
            stack: "",
            service: "",
            targetPort: "",
            enabled: true,
        });
        expect(defaultGatewayJoinRouteFormState({ stack: "web", service: "app", targetPort: Number.NaN })).toEqual({
            stack: "web",
            service: "app",
            targetPort: "",
            enabled: true,
        });
    });

    it("validates local join fields and reports translation keys", () => {
        expect(validateGatewayJoinRouteFormState({ stack: "web", service: "app", targetPort: "8080", enabled: true })).toEqual({});
        expect(validateGatewayJoinRouteFormState({ stack: "  ", service: " ", targetPort: "abc", enabled: true })).toEqual({
            stack: "gateway.join.errors.stackRequired",
            service: "gateway.join.errors.serviceRequired",
            targetPort: "gateway.join.errors.targetPort",
        });
        expect(
            validateGatewayJoinRouteFormState({
                stack: "impila-gateway",
                service: "x".repeat(129),
                targetPort: "70000",
                enabled: false,
            }),
        ).toEqual({
            stack: "gateway.join.errors.stackReserved",
            service: "gateway.join.errors.serviceTooLong",
            targetPort: "gateway.join.errors.targetPort",
        });
        for (const targetPort of ["0", "1.5", "-1", "65536", ""]) {
            expect(validateGatewayJoinRouteFormState({ stack: "web", service: "app", targetPort, enabled: true })).toEqual({
                targetPort: "gateway.join.errors.targetPort",
            });
        }
        expect(validateGatewayJoinRouteFormState({ stack: "web", service: "app", targetPort: "65535", enabled: true })).toEqual({});
    });

    it("builds a join input with only local fields and the announcement id", () => {
        expect(
            buildGatewayJoinRouteInput({ stack: " local-web ", service: " api ", targetPort: " 8080 ", enabled: false }, { id: "route-1" }),
        ).toEqual({
            joinRouteId: "route-1",
            stack: "local-web",
            service: "api",
            targetPort: 8080,
            enabled: false,
        });
        expect(
            Object.keys(buildGatewayJoinRouteInput({ stack: "s", service: "v", targetPort: "1", enabled: true }, { id: "r" })).sort(),
        ).toEqual(["enabled", "joinRouteId", "service", "stack", "targetPort"]);
    });
});

function participant(overrides: Partial<GatewayRouteParticipant> = {}): GatewayRouteParticipant {
    return {
        nodeId: "node-a",
        name: "Alpha",
        isLocal: false,
        role: null,
        online: true,
        capability: true,
        healthyTargets: 2,
        weight: 2,
        hasLocalRow: true,
        ...overrides,
    };
}

function remoteRoute(overrides: Partial<GatewayRemoteRoute> = {}): GatewayRemoteRoute {
    return {
        id: "route-1",
        kind: "stack",
        role: "local",
        stack: "web",
        service: "app",
        targetPort: 8080,
        ingressMode: "hostname",
        hostnames: ["app.example.com"],
        listenPort: null,
        tlsMode: "acme",
        tlsCertRef: null,
        algorithm: "least_conn",
        healthChecks: true,
        healthPath: "/health",
        healthIntervalMs: 5000,
        healthTimeoutMs: 2000,
        enabled: true,
        healthyTargets: 3,
        peerNodeId: "peer-1",
        peerName: "Peer One",
        peerOnline: true,
        eligible: true,
        conflict: false,
        conflictReason: null,
        hasLocalRow: false,
        joinable: true,
        ...overrides,
    };
}

describe("gateway participant summaries", () => {
    it("sorts local participants first and prepares weight and warning labels", () => {
        const summaries = summarizeGatewayRouteParticipants([
            participant({ nodeId: "peer-b", name: "Zulu", weight: 3, healthyTargets: 5 }),
            participant({ nodeId: "peer-a", name: "Alpha", weight: 0, capability: false, online: false }),
            participant({ nodeId: "local", name: "Node One", isLocal: true, weight: 4, healthyTargets: 4 }),
        ]);
        expect(summaries.map((item) => item.nodeId)).toEqual(["local", "peer-a", "peer-b"]);
        expect(summaries[0]).toMatchObject({
            name: "Node One",
            isLocal: true,
            online: true,
            capability: true,
            participating: true,
            presenceKey: "gateway.participants.online",
            weightLabelKey: "gateway.participants.weightValue",
            weightLabelParams: { weight: 4 },
            warningKey: null,
        });
        expect(summaries[1]).toMatchObject({
            name: "Alpha",
            online: false,
            capability: false,
            healthyTargets: 2,
            participating: false,
            presenceKey: "gateway.participants.offline",
            weightLabelKey: "gateway.participants.weightNone",
            weightLabelParams: { weight: 0 },
            warningKey: "gateway.participants.capabilityWarning",
            warningParams: { name: "Alpha" },
        });
        expect(summaries[2]).toMatchObject({
            name: "Zulu",
            weight: 3,
            healthyTargets: 5,
            weightLabelKey: "gateway.participants.weightValue",
        });
    });

    it("normalizes negative or non-finite weights and missing names", () => {
        const [summary] = summarizeGatewayRouteParticipants([
            participant({ name: "", nodeId: "node-x", weight: -2, healthyTargets: Number.NaN, capability: false }),
        ]);
        expect(summary).toMatchObject({
            name: "node-x",
            weight: 0,
            healthyTargets: 0,
            participating: false,
            warningParams: { name: "node-x" },
        });
        expect(summarizeGatewayRouteParticipants(null)).toEqual([]);
    });
});

describe("gateway warning mapping", () => {
    it("maps warning codes to translation keys with a generic fallback", () => {
        expect(gatewayWarningTitleKey("peer-missing-capability")).toBe("gateway.warnings.codes.peerMissingCapability");
        expect(gatewayWarningTitleKey("peer-missing-descriptor")).toBe("gateway.warnings.codes.peerMissingDescriptor");
        expect(gatewayWarningTitleKey("peer-invalid-descriptor")).toBe("gateway.warnings.codes.peerInvalidDescriptor");
        expect(gatewayWarningTitleKey("route-id-conflict")).toBe("gateway.warnings.codes.routeIdConflict");
        expect(gatewayWarningTitleKey("route-ingress-conflict")).toBe("gateway.warnings.codes.routeIngressConflict");
        expect(gatewayWarningTitleKey("peer-missing-certstore-capability")).toBe("gateway.warnings.codes.peerMissingCertstoreCapability");
        expect(gatewayWarningTitleKey("certificate-expiring")).toBe("gateway.warnings.codes.certificateExpiring");
        expect(gatewayWarningTitleKey("certificate-expired")).toBe("gateway.warnings.codes.certificateExpired");
        expect(gatewayWarningTitleKey("something-new")).toBe("gateway.warnings.codes.generic");
        expect(
            mapGatewayWarnings([
                { code: "route-id-conflict", message: "  conflict detail  ", peerNodeId: "p1", routeId: "r1" },
                { code: "route-ingress-conflict", message: "" },
            ]),
        ).toEqual([
            {
                code: "route-id-conflict",
                titleKey: "gateway.warnings.codes.routeIdConflict",
                message: "conflict detail",
                peerNodeId: "p1",
                routeId: "r1",
            },
            {
                code: "route-ingress-conflict",
                titleKey: "gateway.warnings.codes.routeIngressConflict",
                message: "",
                peerNodeId: null,
                routeId: null,
            },
        ]);
        expect(mapGatewayWarnings(null)).toEqual([]);
    });

    it("selects warnings relevant to a route and its participant peers", () => {
        const warnings: GatewayWarning[] = [
            { code: "peer-missing-descriptor", message: "no descriptor", peerNodeId: "p1" },
            { code: "peer-invalid-descriptor", message: "bad descriptor", peerNodeId: "p2" },
            { code: "route-id-conflict", message: "route conflict", peerNodeId: "p1", routeId: "r1" },
            { code: "route-ingress-conflict", message: "other conflict", peerNodeId: "p1", routeId: "r2" },
        ];
        const route = {
            id: "r1",
            participants: [participant({ nodeId: "local", isLocal: true }), participant({ nodeId: "p1" })],
        };
        expect(gatewayWarningsForRoute(warnings, route).map((warning) => warning.message)).toEqual(["no descriptor", "route conflict"]);
    });
});

describe("gateway shared route helpers", () => {
    it("explains why an announced route cannot be joined", () => {
        expect(gatewaySharedRouteBlockedReason(remoteRoute())).toBeNull();
        expect(
            gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, conflict: true, conflictReason: "Ingress overlap" })),
        ).toEqual({
            code: "conflict",
            key: "gateway.shared.reasons.conflict",
            detail: "Ingress overlap",
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, hasLocalRow: true }))).toEqual({
            code: "local-row",
            key: "gateway.shared.reasons.localRow",
            detail: null,
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, ingressMode: "port" }))).toMatchObject({
            code: "port-ingress",
            key: "gateway.shared.reasons.portIngress",
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, enabled: false }))).toMatchObject({
            code: "disabled",
            key: "gateway.shared.reasons.disabled",
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, peerOnline: false }))).toMatchObject({
            code: "peer-offline",
            key: "gateway.shared.reasons.peerOffline",
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false, eligible: false }))).toMatchObject({
            code: "not-eligible",
            key: "gateway.shared.reasons.notEligible",
        });
        expect(gatewaySharedRouteBlockedReason(remoteRoute({ joinable: false }))).toEqual({
            code: "not-joinable",
            key: "gateway.shared.reasons.notJoinable",
            detail: null,
        });
        expect(gatewaySharedRouteReasonKey("not-joinable")).toBe("gateway.shared.reasons.notJoinable");
    });
});

describe("gateway data plane helpers", () => {
    it("maps data plane status with resolved peer names and state tones", () => {
        const view = mapGatewayDataPlaneStatus(
            {
                nodeId: "local-node",
                version: "0.1.0",
                ready: true,
                activeStreams: 7,
                routes: [{ id: "r1", activeStreams: 4 }],
                peers: [
                    { nodeId: "p1", mode: "quic", state: "connected", activeStreams: 2, lastError: null },
                    { nodeId: "p2", mode: null, state: "error", activeStreams: Number.NaN, lastError: "handshake failed" },
                    { nodeId: "p3", mode: "ws", state: "custom-state", activeStreams: 1, lastError: null },
                ],
            },
            { p1: "Peer One" },
        );
        expect(view).toMatchObject({
            nodeId: "local-node",
            version: "0.1.0",
            ready: true,
            readyKey: "gateway.dataPlane.ready",
            activeStreams: 7,
            routes: [{ id: "r1", activeStreams: 4 }],
        });
        expect(view?.peers[0]).toEqual({
            nodeId: "p1",
            name: "Peer One",
            mode: "quic",
            modeKey: "gateway.dataPlane.modes.quic",
            state: "connected",
            stateKey: "gateway.dataPlane.states.connected",
            stateTone: "ok",
            activeStreams: 2,
            lastError: null,
        });
        expect(view?.peers[1]).toEqual({
            nodeId: "p2",
            name: "p2",
            mode: "none",
            modeKey: "gateway.dataPlane.modes.none",
            state: "error",
            stateKey: "gateway.dataPlane.states.error",
            stateTone: "err",
            activeStreams: 0,
            lastError: "handshake failed",
        });
        expect(view?.peers[2]).toMatchObject({
            mode: "ws",
            modeKey: "gateway.dataPlane.modes.ws",
            state: "custom-state",
            stateKey: "",
            stateTone: "neutral",
        });
        const notReady = mapGatewayDataPlaneStatus({ nodeId: "n", version: "1", ready: false, activeStreams: 0, peers: [], routes: [] });
        expect(notReady?.readyKey).toBe("gateway.dataPlane.notReady");
        expect(mapGatewayDataPlaneStatus(null)).toBeNull();
        expect(mapGatewayDataPlaneStatus(undefined)).toBeNull();
    });

    it("detects unavailable data plane status only for the custom gateway image", () => {
        expect(isGatewayDataPlaneUnavailable(null, "ghcr.io/kele23/impila-gateway:latest")).toBe(true);
        expect(isGatewayDataPlaneUnavailable(undefined, "ghcr.io/kele23/impila-gateway:v1")).toBe(true);
        expect(isGatewayDataPlaneUnavailable(null, "caddy:2.11.9-alpine")).toBe(false);
        expect(
            isGatewayDataPlaneUnavailable(
                { nodeId: "n", version: "1", ready: true, activeStreams: 0, peers: [], routes: [] },
                "ghcr.io/kele23/impila-gateway:latest",
            ),
        ).toBe(false);
    });

    it("builds a peer name lookup from participants and remote announcements", () => {
        const names = buildGatewayPeerNameMap({
            routes: [
                {
                    id: "r1",
                    participants: [
                        participant({ nodeId: "local", name: "Local Node", isLocal: true }),
                        participant({ nodeId: "p1", name: "Peer One" }),
                    ],
                },
            ],
            remoteRoutes: [remoteRoute({ peerNodeId: "p2", peerName: "Peer Two" }), remoteRoute({ peerNodeId: "p1", peerName: "Ignored" })],
        });
        expect(names).toEqual({ local: "Local Node", p1: "Peer One", p2: "Peer Two" });
        expect(buildGatewayPeerNameMap(null)).toEqual({});
    });
});

describe("gateway certificate display helpers", () => {
    const now = Date.parse("2026-06-01T00:00:00.000Z");

    it("maps expiry timestamps to tones and translation keys", () => {
        expect(gatewayCertificateExpiryTone("2026-05-31T23:59:59.000Z", now)).toBe("err");
        expect(gatewayCertificateExpiryTone("2026-06-01T00:00:00.000Z", now)).toBe("err");
        expect(gatewayCertificateExpiryTone("2026-06-07T00:00:00.000Z", now)).toBe("warn");
        expect(gatewayCertificateExpiryTone("2026-06-09T00:00:00.000Z", now)).toBe("ok");
        expect(gatewayCertificateExpiryTone("not-a-date", now)).toBe("neutral");
    });

    it("formats certificate dates and falls back to an empty string for invalid values", () => {
        expect(formatGatewayCertificateDate("2027-01-15T12:00:00.000Z", "en-US")).toContain("2027");
        expect(formatGatewayCertificateDate("not-a-date", "en-US")).toBe("");
        expect(gatewayCertificateSourceKey("acme")).toBe("gateway.certificates.sources.acme");
        expect(gatewayCertificateSourceKey("static")).toBe("gateway.certificates.sources.static");
    });

    it("maps holder node ids to participant names with a short-id fallback", () => {
        expect(gatewayCertificateHolderName("node-1", { "node-1": "Peer One" })).toBe("Peer One");
        expect(gatewayCertificateHolderName("abcdefghijklmnop", {})).toBe("abcdefghijkl");
        expect(gatewayCertificateHolderName("", {})).toBe("—");
    });

    it("maps overview certificates with hostnames, source, expiry and holders", () => {
        const views = mapGatewayCertificates(
            [
                {
                    hostnames: ["app.example.com", "api.example.com"],
                    issuer: "Internal CA",
                    notBefore: "2026-01-01T00:00:00.000Z",
                    notAfter: "2026-06-05T00:00:00.000Z",
                    source: "acme",
                    holders: ["local-node", "peer-1", "peer-1"],
                    shared: true,
                },
                {
                    hostnames: ["static.example.com"],
                    issuer: "",
                    notBefore: "2026-01-01T00:00:00.000Z",
                    notAfter: "2026-01-02T00:00:00.000Z",
                    source: "static",
                    holders: ["peer-2"],
                    shared: false,
                },
            ],
            { "peer-1": "Peer One", "peer-2": "Peer Two" },
            { locale: "en-US", now },
        );
        expect(views).toHaveLength(2);
        expect(views[0]).toMatchObject({
            hostnames: ["app.example.com", "api.example.com"],
            hostnamesLabel: "app.example.com, api.example.com",
            issuer: "Internal CA",
            source: "acme",
            sourceLabelKey: "gateway.certificates.sources.acme",
            expiryTone: "warn",
            expiryStatusKey: "gateway.certificates.status.expiring",
            holderCount: 2,
            holderNamesLabel: "local-node, Peer One",
            shared: true,
        });
        expect(views[0].holders).toEqual([
            { nodeId: "local-node", name: "local-node" },
            { nodeId: "peer-1", name: "Peer One" },
        ]);
        expect(views[1]).toMatchObject({
            hostnamesLabel: "static.example.com",
            issuer: "—",
            source: "static",
            sourceLabelKey: "gateway.certificates.sources.static",
            expiryTone: "err",
            expiryStatusKey: "gateway.certificates.status.expired",
            holderCount: 1,
            holderNamesLabel: "Peer Two",
            shared: false,
        });
        expect(views[0].expiryLabel).not.toBe("");
        expect(mapGatewayCertificates(null)).toEqual([]);
        expect(mapGatewayCertificates(undefined)).toEqual([]);
    });

    it("resolves data plane peer names when provided", () => {
        const names = buildGatewayPeerNameMap({
            dataPlane: { peers: [{ nodeId: "p3", name: "Peer Three" }, { nodeId: "p4" }] },
        });
        expect(names).toEqual({ p3: "Peer Three" });
    });
});
