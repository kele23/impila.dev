import { afterEach, describe, expect, it, vi } from "vitest";
import { beginStepUpActivity, endStepUpActivity, resetStepUpActivityForTests } from "./step-up-activity";
import { withStepUpAwareTimeout } from "./step-up-timeout";

afterEach(() => {
    vi.useRealTimers();
    resetStepUpActivityForTests();
});

describe("withStepUpAwareTimeout", () => {
    it("times out normally and maps errors and results", async () => {
        vi.useFakeTimers();
        const pending = withStepUpAwareTimeout(new Promise<string>(() => {}), {
            timeoutMs: 15000,
            onTimeout: () => "timeout",
            onError: () => "error",
        });
        await vi.advanceTimersByTimeAsync(14999);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toBe("timeout");

        await expect(
            withStepUpAwareTimeout(Promise.resolve(21), {
                timeoutMs: 1000,
                onTimeout: () => 0,
                onError: () => -1,
                onResult: (value) => value * 2,
            }),
        ).resolves.toBe(42);
        await expect(
            withStepUpAwareTimeout(Promise.reject(new Error("boom")), {
                timeoutMs: 1000,
                onTimeout: () => "timeout",
                onError: () => "error",
            }),
        ).resolves.toBe("error");
    });

    it("pauses while the step-up prompt is open and gives the retry a fresh budget", async () => {
        vi.useFakeTimers();
        beginStepUpActivity();
        const request = new Promise<string>(() => {});
        const pending = withStepUpAwareTimeout(request, {
            timeoutMs: 15000,
            onTimeout: () => "timeout",
            onError: () => "error",
        });
        await vi.advanceTimersByTimeAsync(60000);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        endStepUpActivity();
        await vi.advanceTimersByTimeAsync(14999);
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toBe("timeout");
    });

    it("pauses an in-flight timer when step-up starts and resumes with a full window", async () => {
        vi.useFakeTimers();
        const pending = withStepUpAwareTimeout(new Promise<string>(() => {}), {
            timeoutMs: 15000,
            onTimeout: () => "timeout",
            onError: () => "error",
        });
        await vi.advanceTimersByTimeAsync(10000);
        beginStepUpActivity();
        await vi.advanceTimersByTimeAsync(120000);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        endStepUpActivity();
        await vi.advanceTimersByTimeAsync(14999);
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toBe("timeout");
    });

    it("resolves a retried request after step-up without waiting for the timeout", async () => {
        vi.useFakeTimers();
        beginStepUpActivity();
        const deferred: { resolve: ((value: string) => void) | null } = { resolve: null };
        const request = new Promise<string>((resolve) => {
            deferred.resolve = resolve;
        });
        const pending = withStepUpAwareTimeout(request, {
            timeoutMs: 15000,
            onTimeout: () => "timeout",
            onError: () => "error",
        });
        await vi.advanceTimersByTimeAsync(60000);
        endStepUpActivity();
        const settle = deferred.resolve as (value: string) => void;
        settle("retried");
        await expect(pending).resolves.toBe("retried");
        await vi.advanceTimersByTimeAsync(20000);
    });
});
