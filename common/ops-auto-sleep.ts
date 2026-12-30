/**
 * Shared auto-sleep limits and thresholds for the ops automation feature.
 * Kept free of runtime imports so server, client and tests can all use it.
 */

/** Auto-sleep stays off until an admin enables it in the Ops config. */
export const OPS_AUTO_SLEEP_DEFAULT_IDLE_MINUTES = 60;
export const OPS_AUTO_SLEEP_MIN_IDLE_MINUTES = 5;
export const OPS_AUTO_SLEEP_MAX_IDLE_MINUTES = 10_080;

/** How often the Ops scheduler samples idle candidates. */
export const OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS = 5 * 60_000;

/** A container is active when its sampled CPU usage reaches this percentage. */
export const OPS_AUTO_SLEEP_CPU_PERCENT_THRESHOLD = 1;

/** A container is active when its sampled network I/O grows by at least this many bytes per window. */
export const OPS_AUTO_SLEEP_NETWORK_BYTES_THRESHOLD = 1024 * 1024;

export function isValidAutoSleepIdleMinutes(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= OPS_AUTO_SLEEP_MIN_IDLE_MINUTES &&
        value <= OPS_AUTO_SLEEP_MAX_IDLE_MINUTES
    );
}
