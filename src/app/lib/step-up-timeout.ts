import { isStepUpActive, onStepUpActivity } from "./step-up-activity";

export interface StepUpAwareTimeoutOptions<T> {
    timeoutMs: number;
    onTimeout: () => T;
    onError: () => T;
    onResult?: (res: T) => T;
}

/**
 * Timeout wrapper for client RPCs that can trigger a step-up prompt. While the
 * step-up modal is open the timer is paused; once the prompt closes the retried
 * request gets a fresh full timeout budget instead of failing mid-confirmation.
 */
export function withStepUpAwareTimeout<T>(request: Promise<T>, options: StepUpAwareTimeoutOptions<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        let remainingMs = options.timeoutMs;
        let startedAt = 0;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let stepUpActive = isStepUpActive();
        let unsubscribe: (() => void) | null = null;

        const clearTimer = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        };

        const finish = (value: T) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimer();
            unsubscribe?.();
            unsubscribe = null;
            resolve(value);
        };

        const schedule = () => {
            if (settled || stepUpActive || timer !== null) {
                return;
            }
            startedAt = Date.now();
            timer = setTimeout(() => {
                timer = null;
                finish(options.onTimeout());
            }, remainingMs);
        };

        const handleActivity = (active: boolean) => {
            if (settled) {
                return;
            }
            if (active) {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                    remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
                }
                stepUpActive = true;
                return;
            }
            stepUpActive = false;
            // The interceptor retries the original call after step-up completes.
            remainingMs = options.timeoutMs;
            schedule();
        };

        if (!stepUpActive) {
            schedule();
        }
        unsubscribe = onStepUpActivity(handleActivity);
        // Close the gap between the initial check and subscribing.
        if (isStepUpActive() !== stepUpActive) {
            handleActivity(isStepUpActive());
        }

        request.then(
            (res) => finish(options.onResult ? options.onResult(res) : res),
            () => finish(options.onError()),
        );
    });
}
