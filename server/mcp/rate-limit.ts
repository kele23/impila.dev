export interface RateLimitDecision {
    allowed: boolean;
    retryAfterSeconds: number;
}

/**
 * Bounded fixed-window limiter. Keys are pruned when the window expires and
 * the map is capped so an attacker cannot grow it without bound.
 */
export class FixedWindowLimiter {
    private readonly buckets = new Map<string, { start: number; count: number }>();

    constructor(
        private readonly max: number,
        private readonly windowMs: number,
        private readonly maxKeys = 10_000,
    ) {}

    blocked(key: string, now = Date.now()): RateLimitDecision {
        const bucket = this.buckets.get(key);
        if (!bucket || now - bucket.start >= this.windowMs) {
            return { allowed: true, retryAfterSeconds: 0 };
        }
        if (bucket.count < this.max) {
            return { allowed: true, retryAfterSeconds: 0 };
        }
        return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((bucket.start + this.windowMs - now) / 1000)),
        };
    }

    hit(key: string, now = Date.now()): RateLimitDecision {
        const check = this.blocked(key, now);
        if (!check.allowed) {
            return check;
        }
        let bucket = this.buckets.get(key);
        if (!bucket || now - bucket.start >= this.windowMs) {
            this.prune(now);
            bucket = { start: now, count: 0 };
            this.buckets.set(key, bucket);
        }
        bucket.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
    }

    reset() {
        this.buckets.clear();
    }

    get size() {
        return this.buckets.size;
    }

    private prune(now: number) {
        if (this.buckets.size < this.maxKeys) {
            return;
        }
        for (const [key, bucket] of this.buckets) {
            if (now - bucket.start >= this.windowMs) {
                this.buckets.delete(key);
            }
        }
        if (this.buckets.size >= this.maxKeys) {
            const oldest = this.buckets.keys().next().value;
            if (oldest !== undefined) {
                this.buckets.delete(oldest);
            }
        }
    }
}

export interface McpRateLimitConfig {
    tokenMaxPerMinute?: number;
    authFailureMaxPerMinute?: number;
    maxKeys?: number;
}

/** Per-token request budget and per-IP authentication-failure budget. */
export class McpRateLimits {
    readonly token: FixedWindowLimiter;
    readonly authFailures: FixedWindowLimiter;

    constructor(config: McpRateLimitConfig = {}) {
        const maxKeys = config.maxKeys ?? 10_000;
        this.token = new FixedWindowLimiter(config.tokenMaxPerMinute ?? 120, 60_000, maxKeys);
        this.authFailures = new FixedWindowLimiter(config.authFailureMaxPerMinute ?? 20, 60_000, maxKeys);
    }

    reset() {
        this.token.reset();
        this.authFailures.reset();
    }
}

export const defaultMcpRateLimits = new McpRateLimits();
