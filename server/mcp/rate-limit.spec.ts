import { describe, expect, it } from "vitest";
import { FixedWindowLimiter, McpRateLimits } from "./rate-limit";

describe("FixedWindowLimiter", () => {
    it("allows up to the limit per window and reports Retry-After", () => {
        const limiter = new FixedWindowLimiter(2, 1000);
        const start = 10_000;
        expect(limiter.hit("a", start)).toEqual({ allowed: true, retryAfterSeconds: 0 });
        expect(limiter.hit("a", start + 1)).toEqual({ allowed: true, retryAfterSeconds: 0 });
        expect(limiter.hit("a", start + 2)).toEqual({ allowed: false, retryAfterSeconds: 1 });
        expect(limiter.blocked("a", start + 500)).toEqual({ allowed: false, retryAfterSeconds: 1 });
        expect(limiter.hit("a", start + 1000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
        expect(limiter.hit("b", start + 2).allowed).toBe(true);
        limiter.reset();
        expect(limiter.size).toBe(0);
    });

    it("prunes expired and evicts the oldest key at maxKeys", () => {
        const limiter = new FixedWindowLimiter(10, 1000, 2);
        limiter.hit("old", 0);
        limiter.hit("second", 10);
        // Ticks past the first key's window; the map is at maxKeys so pruning runs first.
        limiter.hit("third", 1001);
        expect(limiter.size).toBe(2);
        expect(limiter.hit("third", 1002).allowed).toBe(true);
        limiter.hit("second", 1003);
        limiter.hit("fourth", 1004);
        expect(limiter.size).toBe(2);
    });
});

describe("McpRateLimits", () => {
    it("configures separate token and auth-failure buckets", () => {
        const limits = new McpRateLimits({ tokenMaxPerMinute: 1, authFailureMaxPerMinute: 1 });
        const t = 1_000_000;
        expect(limits.token.hit("token:1", t).allowed).toBe(true);
        expect(limits.token.hit("token:1", t).allowed).toBe(false);
        expect(limits.authFailures.hit("ip", t).allowed).toBe(true);
        expect(limits.authFailures.hit("ip", t).allowed).toBe(false);
        limits.reset();
        expect(limits.token.hit("token:1", t).allowed).toBe(true);
    });
});
