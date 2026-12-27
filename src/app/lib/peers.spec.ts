import { describe, expect, it } from "vitest";
import { credentialKind, formatCountdown, isPairingDeepLink, normalizeNodeUrl, parsePairingLink, validatePeerName } from "./peers";

describe("peer input helpers", () => {
    it("normalizes http/https node URLs and keeps reverse-proxy path prefixes", () => {
        expect(normalizeNodeUrl("https://node.example:5001/")).toBe("https://node.example:5001");
        expect(normalizeNodeUrl(" http://192.168.1.5:5000 ")).toBe("http://192.168.1.5:5000");
        expect(normalizeNodeUrl("https://node.example/impila/")).toBe("https://node.example/impila");
        expect(normalizeNodeUrl("https://node.example/impila?x=1")).toBeNull();
        expect(normalizeNodeUrl("https://user:pass@node.example")).toBeNull();
        expect(normalizeNodeUrl("ftp://node.example")).toBeNull();
        expect(normalizeNodeUrl("not a url")).toBeNull();
    });

    it("parses pairing links from the fragment or query string", () => {
        expect(parsePairingLink("http://node.local:5001/pair#secret-123")).toEqual({
            url: "http://node.local:5001",
            kind: "secret",
            credential: "secret-123",
        });
        expect(parsePairingLink("https://proxy.example/impila/pair#secret-789")).toEqual({
            url: "https://proxy.example/impila",
            kind: "secret",
            credential: "secret-789",
        });
        expect(parsePairingLink("https://proxy.example/impila/?code=ABCD-EFGH-IJKL-MNOP")).toEqual({
            url: "https://proxy.example/impila",
            kind: "code",
            credential: "ABCD-EFGH-IJKL-MNOP",
        });
        expect(parsePairingLink("http://node.local:5001/?pair=secret-456")).toEqual({
            url: "http://node.local:5001",
            kind: "secret",
            credential: "secret-456",
        });
        expect(parsePairingLink("http://node.local:5001/?code=ABCD-EFGH-IJKL-MNOP")).toEqual({
            url: "http://node.local:5001",
            kind: "code",
            credential: "ABCD-EFGH-IJKL-MNOP",
        });
        expect(parsePairingLink("http://node.local:5001/pair")).toBeNull();
        expect(parsePairingLink("nope")).toBeNull();
    });

    it("distinguishes pairing codes from raw secrets", () => {
        expect(credentialKind("ABCD-EFGH-IJKL-MNOP")).toBe("code");
        expect(credentialKind("ABCDEFGHIJKLMNOP")).toBe("code");
        expect(credentialKind("a".repeat(43))).toBe("secret");
    });

    it("recognizes pairing deep links without treating unrelated URLs as pairing links", () => {
        expect(isPairingDeepLink("http://node.local:5001/pair#secret-123")).toBe(true);
        expect(isPairingDeepLink("https://proxy.example/impila/pair")).toBe(true);
        expect(isPairingDeepLink("https://proxy.example/impila/?code=ABCD-EFGH-IJKL-MNOP")).toBe(true);
        expect(isPairingDeepLink("http://node.local:5001/?pair=secret-456")).toBe(true);
        expect(isPairingDeepLink("http://node.local:5001/nodes#section")).toBe(false);
        expect(isPairingDeepLink("http://node.local:5001/nodes")).toBe(false);
        expect(isPairingDeepLink("nope")).toBe(false);
    });

    it("validates node names against the 1..64 character contract", () => {
        expect(validatePeerName("   ")).toBe("required");
        expect(validatePeerName("x".repeat(65))).toBe("tooLong");
        expect(validatePeerName("  home-node  ")).toBeNull();
    });

    it("formats invite countdowns as m:ss", () => {
        expect(formatCountdown(0)).toBe("0:00");
        expect(formatCountdown(-10)).toBe("0:00");
        expect(formatCountdown(500)).toBe("0:01");
        expect(formatCountdown(61_000)).toBe("1:01");
        expect(formatCountdown(600_000)).toBe("10:00");
    });
});
