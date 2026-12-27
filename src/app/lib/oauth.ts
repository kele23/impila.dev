import { emitTopAck } from "./socket";
import type { BaseRes } from "./types";

const OAUTH_REQUEST_TIMEOUT_MS = 15000;

/** OAuth authorization request parameters (snake_case per RFC 6749). */
export interface OAuthConsentRequest {
    client_id: string;
    redirect_uri: string;
    response_type: string;
    code_challenge: string;
    code_challenge_method: string;
    scope?: string;
    state?: string;
    resource?: string;
}

export interface OAuthConsentInfo {
    clientId: string;
    clientName: string;
    scopes: string[];
    resource: string;
    redirectUri: string;
    state: string | null;
}

export interface ConsentReply extends BaseRes {
    consent?: OAuthConsentInfo;
}

export interface DecideReply extends BaseRes {
    redirectUrl?: string;
}

const REQUIRED_FIELDS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method"] as const;
const OPTIONAL_FIELDS = ["scope", "state", "resource"] as const;

/**
 * Extract the parameters an authorization request may carry from a query string.
 * Unknown parameters are dropped; a missing or blank required field makes the
 * request invalid (returns null).
 */
export function readOAuthConsentParams(search: string): OAuthConsentRequest | null {
    const query = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    const params: Partial<OAuthConsentRequest> = {};
    for (const field of REQUIRED_FIELDS) {
        const value = query.get(field);
        if (value === null || value.trim() === "") {
            return null;
        }
        params[field] = value;
    }
    for (const field of OPTIONAL_FIELDS) {
        const value = query.get(field);
        if (value !== null && value !== "") {
            params[field] = value;
        }
    }
    return params as OAuthConsentRequest;
}

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave the UI spinning forever. */
function withTimeout<T extends BaseRes>(request: Promise<T>, timeoutMs = OAUTH_REQUEST_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("oauth.errors.timeout"));
        }, timeoutMs);

        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(res);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(timeoutResult<T>("oauth.errors.generic"));
            },
        );
    });
}

/** Load the client, scopes and target resource behind an authorization request. */
export function getOAuthConsentRequest(params: OAuthConsentRequest): Promise<ConsentReply> {
    return withTimeout(emitTopAck<ConsentReply>("getOAuthConsentRequest", { ...params }));
}

/** Approve or deny the authorization request; the reply carries the redirect target. */
export function decideOAuthConsent(params: OAuthConsentRequest, approve: boolean): Promise<DecideReply> {
    return withTimeout(emitTopAck<DecideReply>("decideOAuthConsent", { ...params, approve }));
}
