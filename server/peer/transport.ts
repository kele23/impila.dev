const MAX_CLOSE_REASON_BYTES = 123;

/**
 * Node's global WebSocket (undici) only accepts close code 1000 or 3000-4999
 * and throws for protocol codes such as 1001, 1002, 1008, 1009 or 1011. Map
 * tunnel close codes onto a code the WebSocket accepts so transport.close()
 * actually closes the socket and the peer sees it go offline.
 */
export function safeWebSocketCloseCode(code?: number): number {
    if (typeof code !== "number" || !Number.isFinite(code)) {
        return 1000;
    }
    if (code === 1000 || (code >= 3000 && code <= 4999)) {
        return code;
    }
    return 1000;
}

/** Truncate a close reason to the 123-byte UTF-8 limit without splitting a character. */
export function safeWebSocketCloseReason(reason?: string): string {
    if (typeof reason !== "string" || reason.length === 0) {
        return "";
    }
    const encoder = new TextEncoder();
    if (encoder.encode(reason).length <= MAX_CLOSE_REASON_BYTES) {
        return reason;
    }
    let truncated = "";
    let bytes = 0;
    for (const char of reason) {
        const size = encoder.encode(char).length;
        if (bytes + size > MAX_CLOSE_REASON_BYTES) {
            break;
        }
        truncated += char;
        bytes += size;
    }
    return truncated;
}

/** Normalize close arguments for the WebSocket API. */
export function normalizeWebSocketClose(code?: number, reason?: string): { code: number; reason: string } {
    return { code: safeWebSocketCloseCode(code), reason: safeWebSocketCloseReason(reason) };
}
