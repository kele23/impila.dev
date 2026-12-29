import { defaultGatewaySettings, isGatewayPort, type GatewaySettings } from "../../common/gateway";
import type { SettingsService } from "./settings";

export const GATEWAY_SETTING_KEY = "gateway";
export const GATEWAY_SETTING_TYPE = "gateway";

const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge stored gateway settings over defaults, tolerating corrupt or partial rows.
 * Unknown keys are ignored; invalid values fall back to the defaults.
 */
export function normalizeGatewaySettings(raw: unknown): GatewaySettings {
    const defaults = defaultGatewaySettings();
    if (!isPlainObject(raw)) {
        return defaults;
    }
    const result = { ...defaults };
    if (typeof raw.enabled === "boolean") {
        result.enabled = raw.enabled;
    }
    if (typeof raw.image === "string" && IMAGE_RE.test(raw.image.trim())) {
        result.image = raw.image.trim();
    }
    if (raw.httpPort === null || isGatewayPort(raw.httpPort)) {
        result.httpPort = raw.httpPort;
    }
    if (raw.httpsPort === null || isGatewayPort(raw.httpsPort)) {
        result.httpsPort = raw.httpsPort;
    }
    if (Array.isArray(raw.portPool)) {
        const pool: number[] = [];
        for (const value of raw.portPool) {
            if (isGatewayPort(value) && !pool.includes(value)) {
                pool.push(value);
            }
        }
        result.portPool = pool;
    }
    if (result.httpPort !== null && result.httpsPort !== null && result.httpPort === result.httpsPort) {
        result.httpPort = defaults.httpPort;
        result.httpsPort = defaults.httpsPort;
    }
    result.portPool = result.portPool.filter((port) => port !== result.httpPort && port !== result.httpsPort);
    return result;
}

export async function getGatewaySettings(settings: SettingsService): Promise<GatewaySettings> {
    let stored: unknown;
    try {
        stored = await settings.get(GATEWAY_SETTING_KEY);
    } catch {
        stored = undefined;
    }
    return normalizeGatewaySettings(stored);
}

export async function saveGatewaySettings(settings: SettingsService, next: GatewaySettings): Promise<GatewaySettings> {
    const normalized = normalizeGatewaySettings(next);
    await settings.set(GATEWAY_SETTING_KEY, normalized, GATEWAY_SETTING_TYPE);
    return normalized;
}

export async function patchGatewaySettings(
    settings: SettingsService,
    patch: Partial<GatewaySettings>,
): Promise<{ previous: GatewaySettings; next: GatewaySettings }> {
    const previous = await getGatewaySettings(settings);
    const next = normalizeGatewaySettings({ ...previous, ...patch });
    await settings.set(GATEWAY_SETTING_KEY, next, GATEWAY_SETTING_TYPE);
    return { previous, next };
}
