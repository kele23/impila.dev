import { describe, expect, it } from "vitest";
import { normalizeWebSocketClose, safeWebSocketCloseCode, safeWebSocketCloseReason } from "./transport";

describe("safe WebSocket close helpers", () => {
    it("only keeps 1000 and the 3000-4999 application range", () => {
        expect(safeWebSocketCloseCode(1000)).toBe(1000);
        expect(safeWebSocketCloseCode(3000)).toBe(3000);
        expect(safeWebSocketCloseCode(4999)).toBe(4999);
        for (const code of [1001, 1002, 1005, 1006, 1008, 1009, 1011, 2999, 5000, -1, 0, Number.NaN, undefined]) {
            expect(safeWebSocketCloseCode(code), String(code)).toBe(1000);
        }
    });

    it("truncates close reasons to 123 UTF-8 bytes without splitting characters", () => {
        expect(safeWebSocketCloseReason("shutdown")).toBe("shutdown");
        expect(safeWebSocketCloseReason(undefined)).toBe("");
        expect(safeWebSocketCloseReason("")).toBe("");
        expect(safeWebSocketCloseReason("x".repeat(200))).toBe("x".repeat(123));
        const multibyte = safeWebSocketCloseReason("é".repeat(100));
        expect(Buffer.byteLength(multibyte, "utf8")).toBeLessThanOrEqual(123);
        expect(multibyte.length).toBe(61);
        expect(multibyte).toBe("é".repeat(61));
        const emoji = safeWebSocketCloseReason("😀".repeat(40));
        expect(Buffer.byteLength(emoji, "utf8")).toBeLessThanOrEqual(123);
        expect(emoji).toBe("😀".repeat(30));
    });

    it("normalizes tunnel shutdown codes to a WebSocket-valid pair", () => {
        expect(normalizeWebSocketClose(1001, "shutdown")).toEqual({ code: 1000, reason: "shutdown" });
        expect(normalizeWebSocketClose(1008, "unknown-peer")).toEqual({ code: 1000, reason: "unknown-peer" });
        expect(normalizeWebSocketClose(4000, "app")).toEqual({ code: 4000, reason: "app" });
        expect(normalizeWebSocketClose(1002, "x".repeat(200)).code).toBe(1000);
        expect(Buffer.byteLength(normalizeWebSocketClose(1002, "y".repeat(200)).reason, "utf8")).toBe(123);
    });
});
