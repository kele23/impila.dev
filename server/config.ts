import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { log } from "./log";

export interface AppConfig {
    sslKey?: string;
    sslCert?: string;
    sslKeyPassphrase?: string;
    port: number;
    hostname?: string;
    dataDir: string;
    stacksDir: string;
    enableConsole: boolean;
}

interface CliArguments {
    sslKey?: string;
    sslCert?: string;
    sslKeyPassphrase?: string;
    port?: number;
    hostname?: string;
    dataDir?: string;
    stacksDir?: string;
    enableConsole?: boolean;
}

function defaultStacksDir() {
    return process.platform === "win32" ? "./stacks" : "/opt/stacks";
}

/** Minimal parser for the legacy Dockge CLI flags (ts-command-line-args was removed). */
export function parseCliArguments(argv: string[] = process.argv.slice(2)): CliArguments {
    const args: CliArguments = {};
    const readValue = (index: number, inline: string | undefined): [string | undefined, number] => {
        if (inline !== undefined) {
            return [inline, index];
        }
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("--")) {
            return [undefined, index];
        }
        return [next, index + 1];
    };

    for (let i = 0; i < argv.length; i++) {
        const raw = argv[i];
        if (!raw.startsWith("--")) {
            continue;
        }
        const eq = raw.indexOf("=");
        const name = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
        const inline = eq === -1 ? undefined : raw.slice(eq + 1);

        switch (name) {
            case "sslKey":
            case "sslCert":
            case "sslKeyPassphrase":
            case "hostname":
            case "dataDir":
            case "stacksDir": {
                const [value, consumed] = readValue(i, inline);
                if (value !== undefined) {
                    args[name] = value;
                    i = consumed;
                }
                break;
            }
            case "port": {
                const [value, consumed] = readValue(i, inline);
                const port = Number(value);
                if (value !== undefined && Number.isFinite(port)) {
                    args.port = port;
                    i = consumed;
                }
                break;
            }
            case "enableConsole": {
                if (inline !== undefined) {
                    args.enableConsole = inline !== "false" && inline !== "0";
                } else {
                    const next = argv[i + 1];
                    if (next === "true" || next === "false") {
                        args.enableConsole = next === "true";
                        i++;
                    } else {
                        args.enableConsole = true;
                    }
                }
                break;
            }
            default:
                break;
        }
    }
    return args;
}

/** Resolve configuration from CLI flags, IMPILA_* env vars, Nitro env vars and defaults. */
export function loadConfig(argv: string[] = process.argv.slice(2)): AppConfig {
    const args = parseCliArguments(argv);

    const port = Number(args.port ?? process.env.IMPILA_PORT ?? process.env.NITRO_PORT ?? process.env.PORT) || 5001;
    const hostname = args.hostname ?? process.env.IMPILA_HOSTNAME ?? process.env.NITRO_HOST ?? process.env.HOST ?? undefined;

    return {
        sslKey: args.sslKey ?? process.env.IMPILA_SSL_KEY ?? undefined,
        sslCert: args.sslCert ?? process.env.IMPILA_SSL_CERT ?? undefined,
        sslKeyPassphrase: args.sslKeyPassphrase ?? process.env.IMPILA_SSL_KEY_PASSPHRASE ?? undefined,
        port,
        hostname,
        dataDir: args.dataDir ?? process.env.IMPILA_DATA_DIR ?? "./data/",
        stacksDir: args.stacksDir ?? process.env.IMPILA_STACKS_DIR ?? defaultStacksDir(),
        enableConsole: args.enableConsole ?? process.env.IMPILA_ENABLE_CONSOLE === "true",
    };
}

/**
 * Nitro's node-server entry reads PORT/HOST and NITRO_SSL_CERT/NITRO_SSL_KEY
 * from process.env. This runs at plugin module load time (before the server
 * starts listening), so the IMPILA_* variables map onto Nitro's own environment.
 * Only IMPILA_* names are read (no legacy DOCKGE_* fallback). An encrypted TLS
 * key is decrypted with IMPILA_SSL_KEY_PASSPHRASE into PEM for Nitro.
 */
export function applyNitroEnvMapping(argv: string[] = process.argv.slice(2)) {
    // Legacy boot imported "dotenv/config"; Node 24 can load .env natively
    // (without overriding variables that are already set).
    try {
        process.loadEnvFile?.();
    } catch {
        // No .env file (or the platform lacks loadEnvFile): ignore.
    }

    const config = loadConfig(argv);
    process.env.PORT = String(config.port);
    process.env.NITRO_PORT = String(config.port);

    if (config.hostname) {
        process.env.HOST = config.hostname;
        process.env.NITRO_HOST = config.hostname;
    }

    if (config.sslKey && config.sslCert) {
        try {
            let key = config.sslKey;
            if (config.sslKeyPassphrase) {
                const keyPem = key.startsWith("-----BEGIN ") ? key : fs.readFileSync(key, "utf8");
                if (keyPem.includes("ENCRYPTED")) {
                    const keyObject = crypto.createPrivateKey({
                        key: keyPem,
                        passphrase: config.sslKeyPassphrase,
                    });
                    key = keyObject.export({ type: "pkcs8", format: "pem" }).toString();
                }
            }
            process.env.NITRO_SSL_KEY = key;
            process.env.NITRO_SSL_CERT = config.sslCert;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.error("server", "Failed to load SSL key: " + message);
            throw error;
        }
    } else {
        delete process.env.NITRO_SSL_KEY;
        delete process.env.NITRO_SSL_CERT;
    }
}
