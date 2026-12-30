import { OPS_ALERT_MAX_ERROR_LENGTH, OPS_TELEGRAM_MAX_MESSAGE_LENGTH, OPS_TELEGRAM_MAX_MESSAGE_PARTS } from "../../common/ops-alerts";
import type { OpsAlertSendResult, OpsTelegramConfig } from "./ops-types";

export const TELEGRAM_DEFAULT_TIMEOUT_MS = 10_000;
export const TELEGRAM_API_BASE = "https://api.telegram.org";

export interface AlertMessageContent {
    kind: string;
    subject: string;
    message: string;
    timestamp: string;
}

export interface TelegramSendOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

function truncate(value: string, max = OPS_ALERT_MAX_ERROR_LENGTH): string {
    if (value.length <= max) {
        return value;
    }
    return max <= 3 ? value.slice(0, max) : value.slice(0, max - 3) + "...";
}

/** Remove a known secret (bot token) from text before it can reach UI/logs/history. */
export function redactKnownSecret(value: string, secret: string): string {
    if (!secret) {
        return value;
    }
    return value.split(secret).join("[redacted]").split(encodeURIComponent(secret)).join("[redacted]");
}

/** Stable plain-text notification body shared by Telegram and email. */
export function formatAlertMessage(content: AlertMessageContent): string {
    return "[Impila] " + content.kind + ": " + content.subject + "\n" + content.message + "\n" + content.timestamp;
}

function splitLongLine(line: string, maxLength: number): string[] {
    const parts: string[] = [];
    let rest = line;
    while (rest.length > maxLength) {
        let end = maxLength;
        const code = rest.charCodeAt(end - 1);
        // Do not split a UTF-16 surrogate pair across messages.
        if (code >= 0xd800 && code <= 0xdbff) {
            end -= 1;
        }
        if (end <= 0) {
            end = maxLength;
        }
        parts.push(rest.slice(0, end));
        rest = rest.slice(end);
    }
    parts.push(rest);
    return parts;
}

/**
 * Bound and split a Telegram message at line boundaries (hard-splitting long
 * lines and keeping surrogate pairs intact). Extra parts beyond maxParts are
 * dropped and the final part ends with an ellipsis.
 */
export function splitTelegramMessage(
    text: string,
    maxLength = OPS_TELEGRAM_MAX_MESSAGE_LENGTH,
    maxParts = OPS_TELEGRAM_MAX_MESSAGE_PARTS,
): string[] {
    const normalized = text.replace(/\r\n?/g, "\n");
    if (normalized.length <= maxLength) {
        return [normalized];
    }
    const chunks: string[] = [];
    let current = "";
    for (const rawLine of normalized.split("\n")) {
        const pieces = rawLine.length > maxLength ? splitLongLine(rawLine, maxLength) : [rawLine];
        for (const piece of pieces) {
            if (current.length === 0) {
                current = piece;
            } else if (current.length + 1 + piece.length <= maxLength) {
                current += "\n" + piece;
            } else {
                chunks.push(current);
                current = piece;
            }
        }
    }
    if (current.length > 0 || chunks.length === 0) {
        chunks.push(current);
    }
    if (chunks.length <= maxParts) {
        return chunks;
    }
    const kept = chunks.slice(0, maxParts);
    const suffix = "\n...";
    let last = kept[maxParts - 1];
    if (last.length + suffix.length > maxLength) {
        last = last.slice(0, Math.max(0, maxLength - suffix.length));
    }
    kept[maxParts - 1] = last + suffix;
    return kept;
}

interface TelegramErrorInfo {
    description?: string;
    retryAfterSeconds?: number;
}

async function readTelegramError(response: Response): Promise<TelegramErrorInfo> {
    try {
        const body = (await response.json()) as unknown;
        if (body && typeof body === "object" && !Array.isArray(body)) {
            const record = body as Record<string, unknown>;
            const info: TelegramErrorInfo = {};
            if (typeof record.description === "string" && record.description.length > 0) {
                info.description = record.description;
            }
            const parameters = record.parameters;
            if (parameters && typeof parameters === "object" && !Array.isArray(parameters)) {
                const retry = (parameters as Record<string, unknown>).retry_after;
                if (typeof retry === "number" && Number.isFinite(retry) && retry >= 0) {
                    info.retryAfterSeconds = Math.ceil(retry);
                }
            }
            return info;
        }
    } catch {
        // Non-JSON error response; the HTTP status classification still applies.
    }
    return {};
}

function describeTelegramFailure(status: number, info: TelegramErrorInfo): string {
    let message: string;
    if (status === 401) {
        message = "Telegram rejected the bot token (HTTP 401)";
    } else if (status === 403) {
        message = "Telegram denied access to the chat (HTTP 403)";
    } else if (status === 429) {
        message =
            info.retryAfterSeconds !== undefined
                ? "Telegram rate limited the request (HTTP 429); retry after " + info.retryAfterSeconds + "s"
                : "Telegram rate limited the request (HTTP 429)";
    } else {
        message = "Telegram API returned HTTP " + status;
    }
    if (info.description) {
        const description = info.description.replace(/[\r\n\0]+/g, " ").trim();
        if (description.length > 0) {
            message += ": " + description.slice(0, 200);
        }
    }
    return message;
}

/**
 * Send a Telegram alert via the Bot API. Long messages are split into bounded
 * parts, all API errors are classified (401/403/429 retry-after) and the bot
 * token is redacted from every error string. No token is ever logged.
 */
export async function sendTelegramAlert(
    config: OpsTelegramConfig,
    content: AlertMessageContent,
    options: TelegramSendOptions = {},
): Promise<OpsAlertSendResult> {
    const token = config.botToken.trim();
    const chatId = config.chatId.trim();
    if (!token) {
        return { ok: false, error: "Telegram bot token is not configured" };
    }
    if (!chatId) {
        return { ok: false, error: "Telegram chat ID is not configured" };
    }
    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? TELEGRAM_DEFAULT_TIMEOUT_MS;
    const url = TELEGRAM_API_BASE + "/bot" + token + "/sendMessage";
    const parts = splitTelegramMessage(formatAlertMessage(content));
    for (const part of parts) {
        const payload: Record<string, unknown> = {
            chat_id: chatId,
            text: part,
            disable_web_page_preview: true,
        };
        if (config.messageThreadId !== null) {
            payload.message_thread_id = config.messageThreadId;
        }
        try {
            const response = await fetchImpl(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok) {
                const info = await readTelegramError(response);
                return {
                    ok: false,
                    error: truncate(redactKnownSecret(describeTelegramFailure(response.status, info), token)),
                };
            }
        } catch (error) {
            const raw = error instanceof Error ? error.message : String(error);
            const message =
                raw.toLowerCase().includes("timeout") || raw.toLowerCase().includes("abort")
                    ? "Telegram request timed out"
                    : "Telegram request failed: " + raw;
            return { ok: false, error: truncate(redactKnownSecret(message, token)) };
        }
    }
    return { ok: true };
}
