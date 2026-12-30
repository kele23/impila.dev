import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
    defaultOpsEmailPort,
    isValidOpsEmailAddress,
    isValidOpsEmailHost,
    isValidOpsEmailPort,
    isValidOpsTelegramBotToken,
    isValidOpsTelegramChatId,
    isOpsEmailSecurity,
    OPS_EMAIL_MAX_RECIPIENTS,
    parseOpsEmailRecipients,
} from "../../../common/ops-alerts";

describe("alert channel client validation", () => {
    it("matches server-side limits for Telegram and email fields", () => {
        expect(isValidOpsTelegramBotToken("123456789:AAHvalid-bot-token-12345678")).toBe(true);
        expect(isValidOpsTelegramBotToken("bad token")).toBe(false);
        expect(isValidOpsTelegramBotToken("123456789:short")).toBe(false);
        expect(isValidOpsTelegramBotToken("x".repeat(513))).toBe(false);
        expect(isValidOpsTelegramChatId("-1001234567890")).toBe(true);
        expect(isValidOpsTelegramChatId("@my_alerts_channel")).toBe(true);
        expect(isValidOpsTelegramChatId("bad chat")).toBe(false);
        expect(isValidOpsTelegramChatId("@bad")).toBe(false);
        expect(isValidOpsEmailHost("smtp.example.com")).toBe(true);
        expect(isValidOpsEmailHost("192.168.1.10")).toBe(true);
        expect(isValidOpsEmailHost("bad host")).toBe(false);
        expect(isValidOpsEmailHost("a..b")).toBe(false);
        expect(isValidOpsEmailPort(587)).toBe(true);
        expect(isValidOpsEmailPort(0)).toBe(false);
        expect(isValidOpsEmailPort(65536)).toBe(false);
        expect(isValidOpsEmailPort(587.5)).toBe(false);
        expect(isOpsEmailSecurity("starttls")).toBe(true);
        expect(isOpsEmailSecurity("tls")).toBe(true);
        expect(isOpsEmailSecurity("none")).toBe(true);
        expect(isOpsEmailSecurity("ssl")).toBe(false);
        expect(defaultOpsEmailPort("starttls")).toBe(587);
        expect(defaultOpsEmailPort("tls")).toBe(465);
        expect(defaultOpsEmailPort("none")).toBe(25);
        expect(isValidOpsEmailAddress("ops@example.com")).toBe(true);
        expect(isValidOpsEmailAddress("ops@example.com\r\nBcc: evil@example.com")).toBe(false);
        expect(OPS_EMAIL_MAX_RECIPIENTS).toBe(20);
    });

    it("parses comma, semicolon and newline separated recipients without duplicates", () => {
        expect(parseOpsEmailRecipients("a@example.com, B@example.com; b@example.com\n c@example.com")).toEqual([
            "a@example.com",
            "B@example.com",
            "c@example.com",
        ]);
        expect(parseOpsEmailRecipients(["ops@example.com", "", "  ", "OPS@example.com"])).toEqual(["ops@example.com"]);
        expect(parseOpsEmailRecipients(null)).toEqual([]);
    });

    it("provides every i18n key used by the alert channel form", () => {
        const en = JSON.parse(readFileSync(path.resolve(process.cwd(), "src/lang/en.json"), "utf8")) as Record<string, unknown>;
        const alerts = ((en.ops as Record<string, unknown>).alerts ?? {}) as Record<string, unknown>;
        const required = [
            "telegramTitle",
            "telegramEnabled",
            "telegramEnabledHint",
            "telegramToken",
            "telegramTokenHint",
            "telegramTokenPlaceholderEmpty",
            "telegramTokenInvalid",
            "telegramTokenRequired",
            "telegramChatId",
            "telegramChatIdHint",
            "telegramChatIdPlaceholder",
            "telegramChatIdInvalid",
            "telegramChatIdRequired",
            "telegramThreadId",
            "telegramThreadIdHint",
            "telegramThreadIdInvalid",
            "emailTitle",
            "emailEnabled",
            "emailEnabledHint",
            "emailHost",
            "emailHostHint",
            "emailHostInvalid",
            "emailHostRequired",
            "emailPort",
            "emailPortHint",
            "emailPortInvalid",
            "emailSecurity",
            "emailSecurityHint",
            "emailSecurityStarttls",
            "emailSecurityTls",
            "emailSecurityNone",
            "emailUsername",
            "emailUsernameHint",
            "emailUsernamePlaceholder",
            "emailUsernameInvalid",
            "emailPassword",
            "emailPasswordPlaceholderEmpty",
            "emailPasswordInvalid",
            "emailPasswordRequired",
            "emailFrom",
            "emailFromHint",
            "emailFromInvalid",
            "emailFromRequired",
            "emailRecipients",
            "emailRecipientsHint",
            "emailRecipientsInvalid",
            "emailRecipientsRequired",
            "emailRecipientsLimit",
            "emailTimeoutSeconds",
            "emailTimeoutHint",
            "emailTimeoutInvalid",
            "emailTlsVerify",
            "emailTlsVerifyHint",
            "testWebhook",
            "testTelegram",
            "testEmail",
            "secretConfigured",
            "secretNotConfigured",
            "secretPlaceholder",
            "secretClearing",
            "secretClear",
            "testDelivered",
            "testNotDelivered",
            "testNotDeliveredDetail",
        ];
        for (const key of required) {
            expect(typeof alerts[key], key).toBe("string");
            expect((alerts[key] as string).length, key).toBeGreaterThan(0);
        }
        const channels = alerts.channel as Record<string, unknown>;
        expect(channels).toMatchObject({ webhook: expect.any(String), telegram: expect.any(String), email: expect.any(String) });
    });
});
