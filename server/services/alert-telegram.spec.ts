import { describe, expect, it, vi } from "vitest";
import { formatAlertMessage, redactKnownSecret, sendTelegramAlert, splitTelegramMessage, type AlertMessageContent } from "./alert-telegram";
import type { OpsTelegramConfig } from "./ops-types";

const TOKEN = "123456789:AAHsuper-secret-bot-token-12345";

function makeConfig(overrides: Partial<OpsTelegramConfig> = {}): OpsTelegramConfig {
    return { enabled: true, botToken: TOKEN, chatId: "-1001234567890", messageThreadId: 7, ...overrides };
}

function makeContent(overrides: Partial<AlertMessageContent> = {}): AlertMessageContent {
    return {
        kind: "backup-failed",
        subject: "demo",
        message: "Backup failed for stack demo",
        timestamp: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("telegram sender", () => {
    it("posts the alert to the Bot API with chat and optional thread id", async () => {
        const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, result: {} }));
        const result = await sendTelegramAlert(makeConfig(), makeContent(), { fetchImpl: fetchImpl as unknown as typeof fetch });
        expect(result).toEqual({ ok: true });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("https://api.telegram.org/bot" + TOKEN + "/sendMessage");
        expect(init.method).toBe("POST");
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body.chat_id).toBe("-1001234567890");
        expect(body.message_thread_id).toBe(7);
        expect(body.disable_web_page_preview).toBe(true);
        expect(body.text).toBe(formatAlertMessage(makeContent()));
        expect(String(init.body)).not.toContain("parse_mode");
    });

    it("omits message_thread_id when no thread is configured", async () => {
        const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
        await sendTelegramAlert(makeConfig({ messageThreadId: null }), makeContent(), {
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });
        const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(JSON.parse(String(init.body))).not.toHaveProperty("message_thread_id");
    });

    it("classifies 401, 403, 429 retry-after and other non-2xx responses without leaking the token", async () => {
        const unauthorized = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: vi.fn(async () => jsonResponse({ description: "Unauthorized " + TOKEN }, 401)) as unknown as typeof fetch,
        });
        expect(unauthorized.ok).toBe(false);
        expect(unauthorized.error).toMatch(/rejected the bot token \(HTTP 401\)/);
        expect(unauthorized.error).not.toContain(TOKEN);
        expect(unauthorized.error).toContain("[redacted]");

        const forbidden = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: vi.fn(async () => jsonResponse({ description: "Forbidden" }, 403)) as unknown as typeof fetch,
        });
        expect(forbidden.error).toMatch(/denied access to the chat \(HTTP 403\)/);

        const rateLimited = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: vi.fn(async () =>
                jsonResponse({ description: "Too Many Requests", parameters: { retry_after: 12 } }, 429),
            ) as unknown as typeof fetch,
        });
        expect(rateLimited.error).toMatch(/rate limited.*HTTP 429.*retry after 12s/i);

        const serverError = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: vi.fn(async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch,
        });
        expect(serverError.error).toBe("Telegram API returned HTTP 502");
    });

    it("reports missing token/chat and network failures with the secret redacted", async () => {
        expect((await sendTelegramAlert(makeConfig({ botToken: "" }), makeContent())).error).toMatch(/token is not configured/);
        expect((await sendTelegramAlert(makeConfig({ chatId: "" }), makeContent())).error).toMatch(/chat ID is not configured/);
        const failed = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: vi.fn(async () => {
                throw new Error("socket failed for " + TOKEN);
            }) as unknown as typeof fetch,
        });
        expect(failed.ok).toBe(false);
        expect(failed.error).toMatch(/Telegram request failed/);
        expect(failed.error).not.toContain(TOKEN);
        expect(redactKnownSecret("x " + TOKEN + " y", TOKEN)).toBe("x [redacted] y");
    });

    it("aborts on timeout and reports a timeout error", async () => {
        const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                const abort = () => reject(new DOMException("The operation was aborted due to timeout", "AbortError"));
                if (signal?.aborted) {
                    abort();
                } else {
                    signal?.addEventListener("abort", abort);
                }
            });
        });
        const result = await sendTelegramAlert(makeConfig(), makeContent(), {
            fetchImpl: fetchImpl as unknown as typeof fetch,
            timeoutMs: 5,
        });
        expect(result).toEqual({ ok: false, error: "Telegram request timed out" });
    });

    it("splits long messages safely, stops at the part limit and never breaks surrogate pairs", async () => {
        const emojiLine = "😀".repeat(2500);
        const text = [emojiLine, "line two", "line three", "line four", "line five", "line six"].join("\r\n");
        const parts = splitTelegramMessage(text);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.length).toBeLessThanOrEqual(5);
        for (const part of parts) {
            expect(part.length).toBeLessThanOrEqual(4096);
            expect(part.replace(/\r\n/g, "\n").isWellFormed()).toBe(true);
        }
        expect(parts.some((part) => part.includes("line six"))).toBe(true);

        const manyLines = Array.from({ length: 40 }, (_, index) => "line " + index + " " + "x".repeat(1000)).join("\n");
        const capped = splitTelegramMessage(manyLines);
        expect(capped).toHaveLength(5);
        expect(capped[4].length).toBeLessThanOrEqual(4096);
        expect(capped[4].endsWith("...")).toBe(true);

        const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
        const result = await sendTelegramAlert(makeConfig(), makeContent({ message: manyLines }), {
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });
        expect(result).toEqual({ ok: true });
        expect(fetchImpl).toHaveBeenCalledTimes(5);
        for (const call of fetchImpl.mock.calls) {
            const init = (call as unknown as [string, RequestInit])[1];
            const body = JSON.parse(String(init.body)) as { text: string };
            expect(body.text.length).toBeLessThanOrEqual(4096);
        }
    });
});
