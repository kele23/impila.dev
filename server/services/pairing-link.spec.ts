import { describe, expect, it } from "vitest";
import { parsePairingLink, pairingLinkFingerprint } from "./pairing-link";

describe("parsePairingLink", () => {
    it("parses /pair secret links and preserves a reverse-proxy prefix", () => {
        expect(parsePairingLink("https://node.example/app/pair#abc_DEF-123")).toEqual({
            url: "https://node.example/app",
            kind: "secret",
            credential: "abc_DEF-123",
        });
    });

    it("parses query pair and code links", () => {
        expect(parsePairingLink("http://node:5001/?pair=secret-value")).toEqual({
            url: "http://node:5001",
            kind: "secret",
            credential: "secret-value",
        });
        expect(parsePairingLink("http://node:5001?code=ABCD-EFGH-IJKL-MNOP")).toEqual({
            url: "http://node:5001",
            kind: "code",
            credential: "ABCD-EFGH-IJKL-MNOP",
        });
    });

    it("rejects non-http links, credentials and links without a credential", () => {
        expect(parsePairingLink("ftp://node/pair#secret")).toBeNull();
        expect(parsePairingLink("https://user:pass@node/pair#secret")).toBeNull();
        expect(parsePairingLink("https://node/pair")).toBeNull();
        expect(parsePairingLink("https://node?code=")).toBeNull();
        expect(parsePairingLink("")).toBeNull();
        expect(parsePairingLink("x".repeat(3000))).toBeNull();
    });

    it("hashes the canonical credential so equivalent codes share a fingerprint", () => {
        const spaced = parsePairingLink("http://node?code=abcd-efgh-ijkl-mnop");
        const compact = parsePairingLink("http://node?code=ABCDEFGHIJKLMNOP");
        expect(spaced && compact).toBeTruthy();
        expect(pairingLinkFingerprint(spaced!)).toBe(pairingLinkFingerprint(compact!));
        const other = parsePairingLink("http://node/pair#different");
        expect(pairingLinkFingerprint(other!)).not.toBe(pairingLinkFingerprint(spaced!));
    });
});
