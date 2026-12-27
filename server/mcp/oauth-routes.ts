import { log } from "../log";
import type { Runtime } from "../runtime";
import { checkOrigin, getUpgradeRequestIP } from "../ws/origin";
import {
    authorizationServerMetadata,
    buildAuthorizationRedirect,
    OAuthError,
    parseClientAuth,
    protectedResourceMetadata,
    resolvePublicBase,
    type OAuthServerConfig,
} from "../services/oauth";

const MAX_BODY_BYTES = 64 * 1024;
const AUTHORIZATION_PARAM_KEYS = [
    "client_id",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
    "resource",
] as const;

export interface OAuthRouteOptions {
    runtime?: Runtime;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
}

function noStoreHeaders(): Record<string, string> {
    return { "cache-control": "no-store", pragma: "no-cache" };
}

function oauthErrorResponse(error: OAuthError): Response {
    const headers: Record<string, string> = { ...noStoreHeaders(), ...error.headers };
    if (error.retryAfterSeconds !== undefined) {
        headers["retry-after"] = String(error.retryAfterSeconds);
    }
    return jsonResponse({ error: error.code, error_description: error.description }, error.status, headers);
}

function unexpectedErrorResponse(context: string, error: unknown): Response {
    log.error("oauth", context + " failed: " + (error instanceof Error ? error.message : String(error)));
    return jsonResponse({ error: "server_error", error_description: "Internal server error" }, 500, noStoreHeaders());
}

function redirectResponse(location: string, status = 302): Response {
    return new Response(null, { status, headers: { location, ...noStoreHeaders() } });
}

function enforceOrigin(request: Request): Response | null {
    const origin = checkOrigin(request, { logMissingOrigin: false });
    if (!origin.ok) {
        return jsonResponse({ error: "Origin not allowed" }, origin.status ?? 403);
    }
    return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readOAuthRaw(request: Request): Promise<unknown> {
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    let raw: string;
    try {
        raw = await request.text();
    } catch {
        throw new OAuthError(400, "invalid_request", "Unable to read request body");
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
        throw new OAuthError(413, "invalid_request", "Request body is too large");
    }
    if (contentType === "application/json") {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw) as unknown;
        } catch {
            throw new OAuthError(400, "invalid_request", "Malformed JSON body");
        }
        if (!isRecord(parsed)) {
            throw new OAuthError(400, "invalid_request", "Request body must be an object");
        }
        return parsed;
    }
    if (contentType === "application/x-www-form-urlencoded" || contentType === "") {
        const params: Record<string, string> = {};
        for (const [key, value] of new URLSearchParams(raw)) {
            if (!(key in params)) {
                params[key] = value;
            }
        }
        return params;
    }
    throw new OAuthError(400, "invalid_request", "Unsupported content type");
}

async function readOAuthBody(request: Request): Promise<Record<string, string>> {
    const parsed = await readOAuthRaw(request);
    if (!isRecord(parsed)) {
        throw new OAuthError(400, "invalid_request", "Request body must be an object");
    }
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (value === undefined) {
            continue;
        }
        if (typeof value !== "string") {
            throw new OAuthError(400, "invalid_request", "Parameter " + key + " must be a string");
        }
        params[key] = value;
    }
    return params;
}

function readAuthorizationQuery(request: Request): Record<string, string> {
    const search = new URL(request.url).searchParams;
    const params: Record<string, string> = {};
    for (const key of AUTHORIZATION_PARAM_KEYS) {
        const value = search.get(key);
        if (value !== null) {
            params[key] = value;
        }
    }
    return params;
}

function resolveBaseForRequest(request: Request, runtime: Runtime): string {
    return resolvePublicBase(request, runtime.config satisfies OAuthServerConfig);
}

function requestIp(request: Request): string {
    return getUpgradeRequestIP(request) || "local";
}

function requireRuntime(options: OAuthRouteOptions): Runtime | Response {
    if (!options.runtime) {
        return jsonResponse({ error: "Server not ready" }, 503);
    }
    return options.runtime;
}

export async function handleProtectedResourceMetadata(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "GET" });
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    let base: string;
    try {
        base = resolveBaseForRequest(request, runtime);
    } catch (error) {
        return unexpectedErrorResponse("protected resource metadata", error);
    }
    return jsonResponse(protectedResourceMetadata(base), 200, { "cache-control": "public, max-age=300" });
}

export async function handleAuthorizationServerMetadata(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "GET" });
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    let base: string;
    try {
        base = resolveBaseForRequest(request, runtime);
    } catch (error) {
        return unexpectedErrorResponse("authorization server metadata", error);
    }
    return jsonResponse(authorizationServerMetadata(base), 200, { "cache-control": "public, max-age=300" });
}

export async function handleOAuthRegister(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { allow: "POST, OPTIONS" } });
    }
    if (method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "POST, OPTIONS" });
    }
    const originError = enforceOrigin(request);
    if (originError) {
        return originError;
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    try {
        const body = await readOAuthRaw(request);
        const registered = runtime.oauth.registerClient(body, requestIp(request));
        const response: Record<string, unknown> = {
            client_id: registered.clientId,
            client_id_issued_at: Math.floor(Date.parse(registered.createdAt) / 1000),
            client_name: registered.clientName,
            redirect_uris: registered.redirectUris,
            grant_types: registered.grantTypes,
            response_types: registered.responseTypes,
            token_endpoint_auth_method: registered.tokenEndpointAuthMethod,
            scope: registered.scope.join(" "),
        };
        if (registered.clientSecret) {
            response.client_secret = registered.clientSecret;
            response.client_secret_expires_at = 0;
        }
        return jsonResponse(response, 201, noStoreHeaders());
    } catch (error) {
        if (error instanceof OAuthError) {
            return oauthErrorResponse(error);
        }
        return unexpectedErrorResponse("client registration", error);
    }
}

export async function handleOAuthAuthorize(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "GET" });
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    let base: string;
    try {
        base = resolveBaseForRequest(request, runtime);
    } catch (error) {
        return unexpectedErrorResponse("authorization", error);
    }
    const params = readAuthorizationQuery(request);
    let target: { redirectUri: string; state: string | null };
    try {
        target = runtime.oauth.validateAuthorizeTarget(params, base);
    } catch (error) {
        if (error instanceof OAuthError) {
            return oauthErrorResponse(error);
        }
        return unexpectedErrorResponse("authorization", error);
    }
    try {
        runtime.oauth.validateAuthorizeRequest(params, base);
    } catch (error) {
        if (error instanceof OAuthError) {
            const location = buildAuthorizationRedirect(target.redirectUri, base, {
                error: error.code,
                errorDescription: error.description,
                state: target.state,
            });
            return redirectResponse(location);
        }
        return unexpectedErrorResponse("authorization", error);
    }
    const query = new URLSearchParams();
    for (const key of AUTHORIZATION_PARAM_KEYS) {
        if (params[key] !== undefined) {
            query.set(key, params[key]);
        }
    }
    return redirectResponse(base + "/oauth/consent?" + query.toString());
}

export async function handleOAuthToken(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { allow: "POST, OPTIONS" } });
    }
    if (method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "POST, OPTIONS" });
    }
    const originError = enforceOrigin(request);
    if (originError) {
        return originError;
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    try {
        const base = resolveBaseForRequest(request, runtime);
        const params = await readOAuthBody(request);
        const auth = parseClientAuth(request.headers, params);
        const tokens = runtime.oauth.exchangeToken(params, auth, base, requestIp(request));
        return jsonResponse(tokens, 200, noStoreHeaders());
    } catch (error) {
        if (error instanceof OAuthError) {
            return oauthErrorResponse(error);
        }
        return unexpectedErrorResponse("token", error);
    }
}

export async function handleOAuthRevoke(request: Request, options: OAuthRouteOptions = {}): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { allow: "POST, OPTIONS" } });
    }
    if (method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, { allow: "POST, OPTIONS" });
    }
    const originError = enforceOrigin(request);
    if (originError) {
        return originError;
    }
    const runtime = requireRuntime(options);
    if (runtime instanceof Response) {
        return runtime;
    }
    try {
        const params = await readOAuthBody(request);
        const auth = parseClientAuth(request.headers, params);
        runtime.oauth.revoke(params, auth, requestIp(request));
        return new Response(null, { status: 200, headers: noStoreHeaders() });
    } catch (error) {
        if (error instanceof OAuthError) {
            return oauthErrorResponse(error);
        }
        return unexpectedErrorResponse("revocation", error);
    }
}
