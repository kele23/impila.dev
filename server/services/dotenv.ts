/**
 * Minimal dotenv parser shared by the port inventory and the port remap code so
 * both resolve `.env`/`global.env` values identically.
 */

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function unescapeDoubleQuoted(value: string): string {
    return value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseEnvValue(raw: string): string {
    const value = raw.trim();
    const quote = value.charAt(0);
    if (quote === '"' || quote === "'") {
        let close = -1;
        for (let index = 1; index < value.length; index += 1) {
            const char = value.charAt(index);
            if (quote === '"' && char === "\\" && index + 1 < value.length) {
                index += 1;
                continue;
            }
            if (char === quote) {
                close = index;
                break;
            }
        }
        if (close !== -1) {
            const rest = value.slice(close + 1).trim();
            if (rest.length === 0 || rest.startsWith("#")) {
                const inner = value.slice(1, close);
                return quote === '"' ? unescapeDoubleQuoted(inner) : inner;
            }
        }
    }
    for (let index = 1; index < value.length; index += 1) {
        if (value.charAt(index) === "#" && /\s/.test(value.charAt(index - 1))) {
            return value.slice(0, index).trim();
        }
    }
    return value;
}

/** Parse dotenv text into a key/value map. Unsupported lines are skipped. */
export function parseDotenv(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    if (!text) {
        return env;
    }
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        let trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
            continue;
        }
        if (/^export\s+/.test(trimmed)) {
            trimmed = trimmed.replace(/^export\s+/, "");
        }
        const equals = trimmed.indexOf("=");
        if (equals <= 0) {
            continue;
        }
        const key = trimmed.slice(0, equals).trim();
        if (!KEY_RE.test(key)) {
            continue;
        }
        env[key] = parseEnvValue(trimmed.slice(equals + 1));
    }
    return env;
}
