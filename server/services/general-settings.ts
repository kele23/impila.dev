import { promises as fsAsync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { isSensitiveKey, redactSecrets } from "./redaction";
import { MainTerminal } from "./terminals";

export const GENERAL_SETTINGS_TYPE = "general";
export const GLOBAL_ENV_PLACEHOLDER = "# VARIABLE=value #comment";

/** Settings that an MCP admin token may change through settings_update. */
export const MCP_SETTINGS_WRITABLE_KEYS = [
    "checkBeta",
    "checkUpdate",
    "consoleAllow",
    "consoleAudit",
    "primaryHostname",
    "trustProxy",
] as const;

export type McpWritableSettingKey = (typeof MCP_SETTINGS_WRITABLE_KEYS)[number];

/** Settings that an MCP read token may see through settings_get. */
export const MCP_SETTINGS_READABLE_KEYS = MCP_SETTINGS_WRITABLE_KEYS;

const WRITABLE_KEY_SET = new Set<string>(MCP_SETTINGS_WRITABLE_KEYS);
const PROTECTED_KEY_SET = new Set(["disableAuth", "globalENV"]);
const PROTECTED_TOKENS = new Set(["auth", "authentication", "authorization", "security", "session", "sessions", "passkey", "passkeys"]);
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** Thrown when an MCP settings update touches a protected setting. */
export class SettingsForbiddenError extends ValidationError {
    readonly code = "forbidden";
}

function isProtectedSettingKey(key: string): boolean {
    const lower = key.toLowerCase();
    if (PROTECTED_KEY_SET.has(key) || lower === "disableauth" || lower === "globalenv" || isSensitiveKey(key)) {
        return true;
    }
    return key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .some((token) => PROTECTED_TOKENS.has(token));
}

function validatePrimaryHostname(value: unknown): string | null {
    if (typeof value !== "string") {
        return "expected a string";
    }
    if (value.length === 0) {
        return null;
    }
    if (value.length > 253) {
        return "must be at most 253 characters";
    }
    const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
    if (isIP(unbracketed)) {
        return null;
    }
    if (value.includes(":")) {
        return "must be a valid hostname";
    }
    if (value.startsWith(".") || value.endsWith(".")) {
        return "must be a valid hostname";
    }
    const labels = value.split(".");
    for (const label of labels) {
        if (label.length === 0 || label.length > 63 || !HOSTNAME_LABEL_RE.test(label)) {
            return "must be a valid hostname";
        }
    }
    return null;
}

function validateSettingValue(key: McpWritableSettingKey, value: unknown): string | null {
    if (key === "primaryHostname") {
        return validatePrimaryHostname(value);
    }
    if (typeof value !== "boolean") {
        return "expected a boolean";
    }
    return null;
}

function validateMcpSettingsPatch(patch: unknown): Record<string, unknown> {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new ValidationError("Settings must be an object");
    }
    const raw = patch as Record<string, unknown>;
    const keys = Object.keys(raw);
    if (keys.length === 0) {
        throw new ValidationError("No settings provided");
    }
    const clean: Record<string, unknown> = {};
    for (const key of keys) {
        if (!WRITABLE_KEY_SET.has(key)) {
            if (isProtectedSettingKey(key)) {
                throw new SettingsForbiddenError("Setting cannot be changed through MCP: " + key);
            }
            throw new ValidationError("Unknown setting: " + key + ". Allowed settings: " + MCP_SETTINGS_WRITABLE_KEYS.join(", "));
        }
        const error = validateSettingValue(key as McpWritableSettingKey, raw[key]);
        if (error) {
            throw new ValidationError("Invalid value for " + key + ": " + error);
        }
        clean[key] = raw[key];
    }
    return clean;
}

export interface GeneralSettingsUpdateResult {
    changed: string[];
    settings: Record<string, unknown>;
}

/**
 * Shared settings write path for the browser setSettings RPC and MCP
 * settings_update: validates the payload shape, applies global.env only when
 * provided, persists general settings and enforces the console kill switch.
 * MCP callers additionally get the strict key/value allowlist.
 */
export async function applyGeneralSettings(
    runtime: Runtime,
    data: unknown,
    options: { mcp?: boolean } = {},
): Promise<GeneralSettingsUpdateResult> {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        throw new ValidationError("Settings must be an object");
    }
    const raw = data as Record<string, unknown>;
    const copy: Record<string, unknown> = options.mcp ? validateMcpSettingsPatch(raw) : { ...raw };
    if (!options.mcp) {
        for (const key of Object.keys(copy)) {
            if (WRITABLE_KEY_SET.has(key)) {
                const error = validateSettingValue(key as McpWritableSettingKey, copy[key]);
                if (error) {
                    throw new ValidationError("Invalid value for " + key + ": " + error);
                }
            }
        }
    }
    const changed = Object.keys(copy).filter((key) => key !== "globalENV");

    if (Object.prototype.hasOwnProperty.call(copy, "globalENV")) {
        const envPath = path.join(runtime.stacksDir, "global.env");
        if (copy.globalENV && copy.globalENV !== GLOBAL_ENV_PLACEHOLDER) {
            await fsAsync.writeFile(envPath, copy.globalENV as string);
        } else {
            await fsAsync.rm(envPath, {
                recursive: true,
                force: true,
            });
        }
        delete copy.globalENV;
    }

    await runtime.settings.setSettings(GENERAL_SETTINGS_TYPE, copy);
    if (copy.consoleAllow === false) {
        const terminal = runtime.terminalService?.getTerminal("console");
        if (terminal instanceof MainTerminal) {
            terminal.forceKill();
        }
    }
    return { changed, settings: copy };
}

/**
 * Read general settings for MCP from an explicit readable-key allowlist, with
 * secret-looking fields redacted as defense in depth. Unknown/future keys and
 * global.env are never returned because general settings and env files may
 * contain secrets.
 */
export async function getMcpGeneralSettings(runtime: Runtime): Promise<Record<string, unknown>> {
    const settings = await runtime.settings.getSettings(GENERAL_SETTINGS_TYPE);
    if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
        return {};
    }
    const stored = settings as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const key of MCP_SETTINGS_READABLE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(stored, key)) {
            safe[key] = stored[key];
        }
    }
    return redactSecrets(safe);
}
