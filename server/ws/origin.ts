import { isDev } from "../../common/util-common";
import { log } from "../log";

export interface OriginCheckResult {
    ok: boolean;
    status?: number;
}

export interface OriginCheckOptions {
    /** Keep the legacy info log for missing Origin headers (WS default). */
    logMissingOrigin?: boolean;
}

export function getUpgradeRequestIP(request: Request): string {
    const requestWithIP = request as Request & { ip?: string };
    if (typeof requestWithIP.ip === "string") {
        return requestWithIP.ip;
    }
    return request.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "";
}

/**
 * Legacy Socket.IO allowRequest policy: bypass in development or with
 * UPTIME_KUMA_WS_ORIGIN_CHECK=bypass; otherwise a present Origin must match
 * the Host header. Missing Origin (server-side remote agents) is allowed.
 */
export function checkOrigin(request: Request, options: OriginCheckOptions = {}): OriginCheckResult {
    const bypass = isDev || process.env.UPTIME_KUMA_WS_ORIGIN_CHECK === "bypass";
    const ip = getUpgradeRequestIP(request);

    if (bypass) {
        log.debug("auth", "Origin check is bypassed");
        return { ok: true };
    }

    const host = request.headers.get("host");
    const origin = request.headers.get("origin");

    if (origin) {
        try {
            const originURL = new URL(origin);

            if (host !== originURL.host) {
                log.error("auth", `Origin (${origin}) does not match host (${host}), IP: ${ip}`);
                return { ok: false, status: 403 };
            }
        } catch {
            // Invalid origin url, probably not from browser
            log.error("auth", `Invalid origin url (${origin}), IP: ${ip}`);
            return { ok: false, status: 403 };
        }
    } else {
        if (options.logMissingOrigin !== false) {
            log.info("auth", `Origin is not set, IP: ${ip}`);
        }
    }

    return { ok: true };
}
