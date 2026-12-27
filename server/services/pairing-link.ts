import { hashCredential, normalizePairCode } from "../peer/crypto";
import { normalizeBaseUrl } from "./node-identity";

export interface ParsedPairingLink {
    url: string;
    kind: "secret" | "code";
    credential: string;
}

const MAX_PAIRING_LINK_LENGTH = 2048;

/**
 * Parse a pairing link or invite URL of the forms
 * `base/pair#secret`, `base?pair=secret` or `base?code=XXXX-...`.
 * Returns null for anything that is not a valid pairing link.
 */
export function parsePairingLink(raw: string): ParsedPairingLink | null {
    if (typeof raw !== "string") {
        return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_PAIRING_LINK_LENGTH) {
        return null;
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }
    let fragment = parsed.hash.replace(/^#/, "");
    const pair = parsed.searchParams.get("pair");
    const code = parsed.searchParams.get("code");
    if (!fragment && !pair?.trim() && !code?.trim()) {
        return null;
    }
    let pathname = parsed.pathname.replace(/\/+$/, "");
    if (pathname.endsWith("/pair")) {
        pathname = pathname.slice(0, -"/pair".length).replace(/\/+$/, "");
    }
    let url: string;
    try {
        url = normalizeBaseUrl(parsed.origin + pathname);
    } catch {
        return null;
    }
    if (fragment) {
        try {
            fragment = decodeURIComponent(fragment);
        } catch {
            // keep the raw fragment
        }
        if (!fragment.trim()) {
            return null;
        }
        return { url, kind: "secret", credential: fragment.trim() };
    }
    if (pair && pair.trim()) {
        return { url, kind: "secret", credential: pair.trim() };
    }
    if (code && code.trim()) {
        return { url, kind: "code", credential: code.trim() };
    }
    return null;
}

/** Stable non-secret fingerprint used to remember which env invite was already consumed. */
export function pairingLinkFingerprint(link: ParsedPairingLink): string {
    const canonical = link.kind === "secret" ? link.credential.trim() : normalizePairCode(link.credential);
    return hashCredential(canonical);
}
