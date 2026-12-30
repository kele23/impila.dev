import { describe, expect, it } from "vitest";
import { isSensitiveKey, redactSecrets } from "./redaction";

describe("settings redaction", () => {
    it("recognizes secret-looking field names across naming styles", () => {
        for (const key of [
            "secret",
            "apiToken",
            "token_hash",
            "password",
            "privateKeyPem",
            "passkey",
            "jwtSecret",
            "certificatePem",
            "credentials",
        ]) {
            expect(isSensitiveKey(key), key).toBe(true);
        }
        for (const key of ["trustProxy", "primaryHostname", "consoleAllow", "consoleAudit", "checkUpdate", "checkBeta", "disableAuth"]) {
            expect(isSensitiveKey(key), key).toBe(false);
        }
    });

    it("redacts nested objects, arrays and secret-shaped values", () => {
        const input = {
            trustProxy: true,
            apiToken: "imp_abcdefghijklmnop",
            nested: {
                password: "hunter2",
                public: "visible",
                items: [{ privateKey: "key", label: "ok" }, "plain"],
            },
            pem: "-----BEGIN PRIVATE KEY-----",
            jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue",
            url: "https://user:pass@example.com",
            hash: "0123456789abcdef0123456789abcdef",
        };
        const redacted = redactSecrets(input);
        expect(redacted.trustProxy).toBe(true);
        expect(redacted.apiToken).toBe("[redacted]");
        expect(redacted.nested.password).toBe("[redacted]");
        expect(redacted.nested.public).toBe("visible");
        expect(redacted.nested.items).toEqual([{ privateKey: "[redacted]", label: "ok" }, "plain"]);
        expect(redacted.pem).toBe("[redacted]");
        expect(redacted.jwt).toBe("[redacted]");
        expect(redacted.url).toBe("[redacted]");
        expect(redacted.hash).toBe("[redacted]");
        const serialized = JSON.stringify(redacted);
        for (const secret of ["hunter2", "PRIVATE KEY", "signaturevalue", "pass@", "0123456789abcdef"]) {
            expect(serialized).not.toContain(secret);
        }
    });
});
