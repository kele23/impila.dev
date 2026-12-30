import { describe, expect, it } from "vitest";
import { defaultGatewaySettings, GATEWAY_DEFAULT_IMAGE, GATEWAY_LEGACY_DEFAULT_IMAGE } from "../../common/gateway";
import { normalizeGatewaySettings, parseGatewaySettingsPatch } from "./gateway-settings";

describe("normalizeGatewaySettings", () => {
    it("returns defaults for missing or corrupt values", () => {
        expect(normalizeGatewaySettings(undefined)).toEqual(defaultGatewaySettings());
        expect(normalizeGatewaySettings("nope")).toEqual(defaultGatewaySettings());
        expect(normalizeGatewaySettings({ enabled: "yes", image: "bad image", httpPort: "80", httpsPort: -1, portPool: "x" })).toEqual(
            defaultGatewaySettings(),
        );
    });

    it("keeps valid values and sanitizes pools", () => {
        const normalized = normalizeGatewaySettings({
            enabled: false,
            image: " ghcr.io/kele23/impila-gateway:1.2.3 ",
            httpPort: 8080,
            httpsPort: 8443,
            portPool: [9000, 9000, 0, "x", 8080, 9001, 8443],
        });
        expect(normalized).toEqual({
            enabled: false,
            image: "ghcr.io/kele23/impila-gateway:1.2.3",
            imageMode: "custom",
            httpPort: 8080,
            httpsPort: 8443,
            portPool: [9000, 9001],
            acmeDirectory: null,
            acmeTrustedRootPem: null,
            acmeDisableTlsAlpn: false,
            dnsServers: [],
            hstsEnabled: true,
            trustedProxies: [],
            dataUdpPort: null,
            dataWsPort: null,
        });
    });

    it("normalizes data plane ports and drops collisions with reserved ports", () => {
        const normalized = normalizeGatewaySettings({
            httpPort: 8080,
            httpsPort: 8443,
            portPool: [9000],
            dataUdpPort: 9000,
            dataWsPort: 9001,
        });
        expect(normalized.dataUdpPort).toBeNull();
        expect(normalized.dataWsPort).toBe(9001);
        expect(normalizeGatewaySettings({ dataUdpPort: 70000, dataWsPort: "nope" })).toMatchObject({ dataUdpPort: null, dataWsPort: null });
        expect(normalizeGatewaySettings({ dataUdpPort: 9001, dataWsPort: 9001 })).toMatchObject({
            dataUdpPort: null,
            dataWsPort: null,
        });
    });

    it("pins the default image and migrates the legacy floating default", () => {
        expect(normalizeGatewaySettings(undefined).image).toBe(GATEWAY_DEFAULT_IMAGE);
        expect(normalizeGatewaySettings({ image: GATEWAY_LEGACY_DEFAULT_IMAGE })).toMatchObject({
            image: GATEWAY_DEFAULT_IMAGE,
            imageMode: "default",
        });
        expect(normalizeGatewaySettings({ image: GATEWAY_LEGACY_DEFAULT_IMAGE, imageMode: "custom" })).toMatchObject({
            image: GATEWAY_LEGACY_DEFAULT_IMAGE,
            imageMode: "custom",
        });
        expect(normalizeGatewaySettings({ image: "ghcr.io/kele23/impila-gateway:1.4.2" })).toMatchObject({
            image: "ghcr.io/kele23/impila-gateway:1.4.2",
            imageMode: "custom",
        });
        expect(normalizeGatewaySettings({ image: "caddy:2.11.9-alpine" })).toMatchObject({
            image: "caddy:2.11.9-alpine",
            imageMode: "custom",
        });
    });

    it("rejects equal shared ports and drops them from the pool", () => {
        const normalized = normalizeGatewaySettings({
            image: "caddy:2.11.9-alpine",
            httpPort: 80,
            httpsPort: 80,
            portPool: [80, 8080],
        });
        expect(normalized.httpPort).toBeNull();
        expect(normalized.httpsPort).toBeNull();
        expect(normalized.portPool).toEqual([80, 8080]);
    });

    it("normalizes custom ACME and DNS settings", () => {
        const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
        const normalized = normalizeGatewaySettings({
            acmeDirectory: " https://ca.home:9000/acme/acme/directory ",
            acmeTrustedRootPem: pem,
            acmeDisableTlsAlpn: true,
            dnsServers: ["192.168.68.127", "bad", "192.168.68.127", "fd00::53"],
        });
        expect(normalized.acmeDirectory).toBe("https://ca.home:9000/acme/acme/directory");
        expect(normalized.acmeTrustedRootPem).toBe(pem + "\n");
        expect(normalized.acmeDisableTlsAlpn).toBe(true);
        expect(normalized.dnsServers).toEqual(["192.168.68.127", "fd00::53"]);
        expect(normalizeGatewaySettings({ acmeDirectory: "http://insecure", acmeTrustedRootPem: "nope", dnsServers: "x" })).toEqual(
            defaultGatewaySettings(),
        );
    });

    it("normalizes HSTS and trusted proxy settings", () => {
        const normalized = normalizeGatewaySettings({
            hstsEnabled: false,
            trustedProxies: ["10.0.0.0/8", "bad", "10.0.0.0/8", "192.168.68.10", "fd00::1/64", 42],
        });
        expect(normalized.hstsEnabled).toBe(false);
        expect(normalized.trustedProxies).toEqual(["10.0.0.0/8", "192.168.68.10", "fd00::1/64"]);
        expect(normalizeGatewaySettings({ hstsEnabled: "no", trustedProxies: "x" })).toEqual(defaultGatewaySettings());
        expect(
            normalizeGatewaySettings({
                trustedProxies: Array.from({ length: 40 }, (_v, i) => "10.0.0." + (i + 1)),
            }).trustedProxies,
        ).toHaveLength(32);
    });
});

describe("parseGatewaySettingsPatch", () => {
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

    it("accepts supported fields and normalizes values", () => {
        expect(
            parseGatewaySettingsPatch({
                enabled: false,
                image: " caddy:2.11.9-alpine ",
                acmeDirectory: "https://ca.home:9000/acme/acme/directory",
                acmeTrustedRootPem: pem,
                acmeDisableTlsAlpn: true,
                dnsServers: ["192.168.68.127", "192.168.68.127"],
                hstsEnabled: false,
                trustedProxies: ["10.0.0.0/8", "10.0.0.0/8", "192.168.68.10"],
            }),
        ).toEqual({
            enabled: false,
            image: "caddy:2.11.9-alpine",
            imageMode: "custom",
            acmeDirectory: "https://ca.home:9000/acme/acme/directory",
            acmeTrustedRootPem: pem,
            acmeDisableTlsAlpn: true,
            dnsServers: ["192.168.68.127"],
            hstsEnabled: false,
            trustedProxies: ["10.0.0.0/8", "192.168.68.10"],
        });
        expect(parseGatewaySettingsPatch({ acmeDirectory: null, acmeTrustedRootPem: "" })).toEqual({
            acmeDirectory: null,
            acmeTrustedRootPem: null,
        });
        expect(parseGatewaySettingsPatch({ image: GATEWAY_DEFAULT_IMAGE })).toEqual({
            image: GATEWAY_DEFAULT_IMAGE,
            imageMode: "default",
        });
        expect(parseGatewaySettingsPatch({ image: GATEWAY_LEGACY_DEFAULT_IMAGE })).toEqual({
            image: GATEWAY_LEGACY_DEFAULT_IMAGE,
            imageMode: GATEWAY_LEGACY_DEFAULT_IMAGE === GATEWAY_DEFAULT_IMAGE ? "default" : "custom",
        });
    });

    it("rejects unknown fields, automatic ports and invalid values", () => {
        expect(() => parseGatewaySettingsPatch("nope")).toThrow(/must be an object/);
        expect(() => parseGatewaySettingsPatch({ httpPort: 80 })).toThrow(/allocated automatically/);
        expect(() => parseGatewaySettingsPatch({ dataUdpPort: 8443 })).toThrow(/allocated automatically/);
        expect(() => parseGatewaySettingsPatch({ dataWsPort: 8444 })).toThrow(/allocated automatically/);
        expect(() => parseGatewaySettingsPatch({ other: true })).toThrow(/Unknown gateway setting/);
        expect(() => parseGatewaySettingsPatch({ enabled: "yes" })).toThrow(/enabled must be a boolean/);
        expect(() => parseGatewaySettingsPatch({ image: "bad image" })).toThrow(/valid container image/);
        expect(() => parseGatewaySettingsPatch({ acmeDirectory: "http://ca.home/dir" })).toThrow(/must be an https URL/);
        expect(() => parseGatewaySettingsPatch({ acmeDirectory: 42 })).toThrow(/must be an https URL/);
        expect(() => parseGatewaySettingsPatch({ acmeTrustedRootPem: "not a cert" })).toThrow(/PEM certificate/);
        expect(() => parseGatewaySettingsPatch({ acmeDisableTlsAlpn: 1 })).toThrow(/must be a boolean/);
        expect(() => parseGatewaySettingsPatch({ dnsServers: ["not-an-ip"] })).toThrow(/valid IP addresses/);
        expect(() => parseGatewaySettingsPatch({ dnsServers: Array.from({ length: 9 }, (_v, i) => "10.0.0." + (i + 1)) })).toThrow(
            /at most 8 valid IP addresses/,
        );
        expect(() => parseGatewaySettingsPatch({ hstsEnabled: "yes" })).toThrow(/hstsEnabled must be a boolean/);
        expect(() => parseGatewaySettingsPatch({ trustedProxies: "10.0.0.0/8" })).toThrow(
            /trustedProxies must be an array of IP addresses or CIDRs/,
        );
        expect(() => parseGatewaySettingsPatch({ trustedProxies: ["proxy.home"] })).toThrow(/valid IP addresses or CIDRs/);
        expect(() => parseGatewaySettingsPatch({ trustedProxies: ["10.0.0.0/33"] })).toThrow(/valid IP addresses or CIDRs/);
        expect(() => parseGatewaySettingsPatch({ trustedProxies: [42] })).toThrow(/must be an array/);
        expect(() => parseGatewaySettingsPatch({ trustedProxies: Array.from({ length: 33 }, (_v, i) => "10.0.0." + (i + 1)) })).toThrow(
            /at most 32/,
        );
    });
});
