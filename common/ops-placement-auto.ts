/**
 * Shared bounds and defaults for automatic gateway placement. Kept free of
 * runtime imports so server, client and tests can all use them.
 */

/** Automatic placement stays off until an admin enables it (and placement itself). */
export const OPS_PLACEMENT_AUTO_DEFAULTS = {
    enabled: false,
    intervalMinutes: 15,
    cooldownMinutes: 60,
    maxMovesPerRun: 1,
} as const;

export const OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES = 5;
export const OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES = 1_440;
export const OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES = 5;
export const OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES = 10_080;
export const OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN = 1;
export const OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN = 10;

export function isValidAutoPlacementIntervalMinutes(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES &&
        value <= OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES
    );
}

export function isValidAutoPlacementCooldownMinutes(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES &&
        value <= OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES
    );
}

export function isValidAutoPlacementMaxMovesPerRun(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN &&
        value <= OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN
    );
}

export interface OpsPlacementAutoSettingsShape {
    enabled: boolean;
    intervalMinutes: number;
    cooldownMinutes: number;
    maxMovesPerRun: number;
}

/** Runtime validation of effective automatic placement settings; invalid settings fail closed. */
export function validateOpsPlacementAutoSettings(auto: unknown): string[] {
    if (typeof auto !== "object" || auto === null || Array.isArray(auto)) {
        return ["placement.auto must be an object"];
    }
    const settings = auto as Partial<OpsPlacementAutoSettingsShape>;
    const errors: string[] = [];
    if (typeof settings.enabled !== "boolean") {
        errors.push("placement.auto.enabled must be a boolean");
    }
    if (!isValidAutoPlacementIntervalMinutes(settings.intervalMinutes)) {
        errors.push(
            "placement.auto.intervalMinutes must be an integer between " +
                OPS_PLACEMENT_AUTO_MIN_INTERVAL_MINUTES +
                " and " +
                OPS_PLACEMENT_AUTO_MAX_INTERVAL_MINUTES,
        );
    }
    if (!isValidAutoPlacementCooldownMinutes(settings.cooldownMinutes)) {
        errors.push(
            "placement.auto.cooldownMinutes must be an integer between " +
                OPS_PLACEMENT_AUTO_MIN_COOLDOWN_MINUTES +
                " and " +
                OPS_PLACEMENT_AUTO_MAX_COOLDOWN_MINUTES,
        );
    }
    if (!isValidAutoPlacementMaxMovesPerRun(settings.maxMovesPerRun)) {
        errors.push(
            "placement.auto.maxMovesPerRun must be an integer between " +
                OPS_PLACEMENT_AUTO_MIN_MAX_MOVES_PER_RUN +
                " and " +
                OPS_PLACEMENT_AUTO_MAX_MAX_MOVES_PER_RUN,
        );
    }
    return errors;
}
