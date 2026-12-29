import { describe, expect, it } from "vitest";
import { defaultGatewaySettings } from "../../common/gateway";
import { normalizeGatewaySettings } from "./gateway-settings";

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
            httpPort: 8080,
            httpsPort: 8443,
            portPool: [9000, 9001],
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
});
