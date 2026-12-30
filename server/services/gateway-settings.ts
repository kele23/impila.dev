import { isIP } from "node:net";
import {
    GATEWAY_DEFAULT_IMAGE,
    GATEWAY_LEGACY_DEFAULT_IMAGE,
    GATEWAY_MAX_TRUSTED_PROXIES,
    defaultGatewaySettings,
    isGatewayPort,
    normalizeGatewayTrustedProxy,
    type GatewaySettings,
} from "../../common/gateway";
import type { SettingsService } from "./settings";
import { ValidationError } from "../util";

export const GATEWAY_SETTING_KEY = "gateway";
export const GATEWAY_SETTING_TYPE = "gateway";

const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const MAX_ACME_DIRECTORY_LENGTH = 2048;
const MAX_ACME_ROOT_PEM_LENGTH = 65_536;
const MAX_DNS_SERVERS = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeAcmeDirectoryValue(value: unknown): string | null | undefined {
    if (value === null) {
        return null;
    }
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }
    if (trimmed.length > MAX_ACME_DIRECTORY_LENGTH) {
        return undefined;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:") {
            return undefined;
        }
    } catch {
        return undefined;
    }
    return trimmed;
}

function normalizeAcmeRootPemValue(value: unknown): string | null | undefined {
    if (value === null) {
        return null;
    }
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }
    if (
        trimmed.length > MAX_ACME_ROOT_PEM_LENGTH ||
        !trimmed.includes("-----BEGIN CERTIFICATE-----") ||
        !trimmed.includes("-----END CERTIFICATE-----")
    ) {
        return undefined;
    }
    return trimmed + "\n";
}

function normalizeDnsServersValue(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const servers: string[] = [];
    for (const entry of value) {
        if (typeof entry !== "string") {
            return undefined;
        }
        const trimmed = entry.trim();
        if (!trimmed) {
            continue;
        }
        if (isIP(trimmed) === 0) {
            return undefined;
        }
        if (!servers.includes(trimmed)) {
            servers.push(trimmed);
        }
    }
    if (servers.length > MAX_DNS_SERVERS) {
        return undefined;
    }
    return servers;
}

function normalizeTrustedProxiesValue(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || value.length > GATEWAY_MAX_TRUSTED_PROXIES) {
        return undefined;
    }
    const proxies: string[] = [];
    for (const entry of value) {
        if (typeof entry !== "string") {
            return undefined;
        }
        const trimmed = entry.trim();
        if (!trimmed) {
            continue;
        }
        const normalized = normalizeGatewayTrustedProxy(trimmed);
        if (!normalized) {
            return undefined;
        }
        if (!proxies.includes(normalized)) {
            proxies.push(normalized);
        }
    }
    return proxies;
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
    const rawImage = typeof raw.image === "string" && IMAGE_RE.test(raw.image.trim()) ? raw.image.trim() : null;
    const rawImageMode = raw.imageMode === "default" || raw.imageMode === "custom" ? raw.imageMode : null;
    const customImage =
        rawImageMode === "custom" ||
        (rawImageMode === null && rawImage !== null && rawImage !== defaults.image && rawImage !== GATEWAY_LEGACY_DEFAULT_IMAGE);
    if (customImage && rawImage !== null) {
        result.image = rawImage;
        result.imageMode = "custom";
    } else {
        result.image = defaults.image;
        result.imageMode = "default";
    }
    if (raw.httpPort === null || isGatewayPort(raw.httpPort)) {
        result.httpPort = raw.httpPort;
    }
    if (raw.httpsPort === null || isGatewayPort(raw.httpsPort)) {
        result.httpsPort = raw.httpsPort;
    }
    if (raw.dataUdpPort === null || isGatewayPort(raw.dataUdpPort)) {
        result.dataUdpPort = raw.dataUdpPort;
    }
    if (raw.dataWsPort === null || isGatewayPort(raw.dataWsPort)) {
        result.dataWsPort = raw.dataWsPort;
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
    const reserved = new Set<number>();
    if (result.httpPort !== null) {
        reserved.add(result.httpPort);
    }
    if (result.httpsPort !== null) {
        reserved.add(result.httpsPort);
    }
    for (const port of result.portPool) {
        reserved.add(port);
    }
    if (result.dataUdpPort !== null && reserved.has(result.dataUdpPort)) {
        result.dataUdpPort = null;
    }
    if (result.dataWsPort !== null && reserved.has(result.dataWsPort)) {
        result.dataWsPort = null;
    }
    if (result.dataUdpPort !== null && result.dataUdpPort === result.dataWsPort) {
        result.dataUdpPort = null;
        result.dataWsPort = null;
    }
    const acmeDirectory = normalizeAcmeDirectoryValue(raw.acmeDirectory);
    if (acmeDirectory !== undefined) {
        result.acmeDirectory = acmeDirectory;
    }
    const acmeTrustedRootPem = normalizeAcmeRootPemValue(raw.acmeTrustedRootPem);
    if (acmeTrustedRootPem !== undefined) {
        result.acmeTrustedRootPem = acmeTrustedRootPem;
    }
    if (typeof raw.acmeDisableTlsAlpn === "boolean") {
        result.acmeDisableTlsAlpn = raw.acmeDisableTlsAlpn;
    }
    if (Array.isArray(raw.dnsServers)) {
        const servers: string[] = [];
        for (const entry of raw.dnsServers) {
            if (typeof entry !== "string") {
                continue;
            }
            const trimmed = entry.trim();
            if (!trimmed || isIP(trimmed) === 0 || servers.includes(trimmed)) {
                continue;
            }
            servers.push(trimmed);
        }
        result.dnsServers = servers.slice(0, MAX_DNS_SERVERS);
    }
    if (typeof raw.hstsEnabled === "boolean") {
        result.hstsEnabled = raw.hstsEnabled;
    }
    if (Array.isArray(raw.trustedProxies)) {
        const proxies: string[] = [];
        for (const entry of raw.trustedProxies) {
            if (typeof entry !== "string") {
                continue;
            }
            const normalized = normalizeGatewayTrustedProxy(entry);
            if (!normalized || proxies.includes(normalized)) {
                continue;
            }
            proxies.push(normalized);
        }
        result.trustedProxies = proxies.slice(0, GATEWAY_MAX_TRUSTED_PROXIES);
    }
    return result;
}

const SETTINGS_PATCH_KEYS = new Set([
    "enabled",
    "image",
    "acmeDirectory",
    "acmeTrustedRootPem",
    "acmeDisableTlsAlpn",
    "dnsServers",
    "hstsEnabled",
    "trustedProxies",
]);

/** Parse and validate an admin-supplied settings patch; throws ValidationError on bad input. */
export function parseGatewaySettingsPatch(raw: unknown): Partial<GatewaySettings> {
    if (!isPlainObject(raw)) {
        throw new ValidationError("Gateway settings must be an object");
    }
    for (const key of Object.keys(raw)) {
        if (!SETTINGS_PATCH_KEYS.has(key)) {
            if (key === "httpPort" || key === "httpsPort" || key === "portPool" || key === "dataUdpPort" || key === "dataWsPort") {
                throw new ValidationError("Gateway ports are allocated automatically and cannot be changed");
            }
            throw new ValidationError("Unknown gateway setting: " + key);
        }
    }
    const patch: Partial<GatewaySettings> = {};
    if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== "boolean") {
            throw new ValidationError("enabled must be a boolean");
        }
        patch.enabled = raw.enabled;
    }
    if (raw.image !== undefined) {
        if (typeof raw.image !== "string" || !IMAGE_RE.test(raw.image.trim())) {
            throw new ValidationError("image must be a valid container image reference");
        }
        patch.image = raw.image.trim();
        patch.imageMode = patch.image === GATEWAY_DEFAULT_IMAGE ? "default" : "custom";
    }
    if (raw.acmeDirectory !== undefined) {
        const directory = normalizeAcmeDirectoryValue(raw.acmeDirectory);
        if (directory === undefined) {
            throw new ValidationError("acmeDirectory must be an https URL or null");
        }
        patch.acmeDirectory = directory;
    }
    if (raw.acmeTrustedRootPem !== undefined) {
        const pem = normalizeAcmeRootPemValue(raw.acmeTrustedRootPem);
        if (pem === undefined) {
            throw new ValidationError("acmeTrustedRootPem must be a PEM certificate or null");
        }
        patch.acmeTrustedRootPem = pem;
    }
    if (raw.acmeDisableTlsAlpn !== undefined) {
        if (typeof raw.acmeDisableTlsAlpn !== "boolean") {
            throw new ValidationError("acmeDisableTlsAlpn must be a boolean");
        }
        patch.acmeDisableTlsAlpn = raw.acmeDisableTlsAlpn;
    }
    if (raw.dnsServers !== undefined) {
        if (!Array.isArray(raw.dnsServers) || raw.dnsServers.some((entry) => typeof entry !== "string")) {
            throw new ValidationError("dnsServers must be an array of IP addresses");
        }
        const servers = normalizeDnsServersValue(raw.dnsServers);
        if (servers === undefined) {
            throw new ValidationError("dnsServers must contain at most " + MAX_DNS_SERVERS + " valid IP addresses");
        }
        patch.dnsServers = servers;
    }
    if (raw.hstsEnabled !== undefined) {
        if (typeof raw.hstsEnabled !== "boolean") {
            throw new ValidationError("hstsEnabled must be a boolean");
        }
        patch.hstsEnabled = raw.hstsEnabled;
    }
    if (raw.trustedProxies !== undefined) {
        if (!Array.isArray(raw.trustedProxies) || raw.trustedProxies.some((entry) => typeof entry !== "string")) {
            throw new ValidationError("trustedProxies must be an array of IP addresses or CIDRs");
        }
        const proxies = normalizeTrustedProxiesValue(raw.trustedProxies);
        if (proxies === undefined) {
            throw new ValidationError(
                "trustedProxies must contain valid IP addresses or CIDRs (at most " + GATEWAY_MAX_TRUSTED_PROXIES + ")",
            );
        }
        patch.trustedProxies = proxies;
    }
    return patch;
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
