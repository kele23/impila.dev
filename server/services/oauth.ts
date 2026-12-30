import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
    ApiTokenRepository,
    OAuthAuthorizationCodeRepository,
    OAuthClientRepository,
    OAuthClientRow,
    OAuthRefreshTokenRepository,
    UserRepository,
} from "../db/repositories";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import { API_SCOPES, API_TOKEN_PREFIX, API_TOKEN_PREFIX_LENGTH, hashApiToken, type ApiScope } from "./api-tokens";

export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const OAUTH_CODE_TTL_SECONDS = 300;
export const OAUTH_DEFAULT_SCOPE: ApiScope = "read";
export const OAUTH_MAX_CLIENTS = 500;
export const OAUTH_MAX_REDIRECT_URIS = 10;
export const OAUTH_SUPPORTED_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
export type OAuthClientAuthMethod = (typeof OAUTH_SUPPORTED_AUTH_METHODS)[number];
export const OAUTH_SUPPORTED_GRANTS = ["authorization_code", "refresh_token"] as const;
export type OAuthGrantType = (typeof OAUTH_SUPPORTED_GRANTS)[number];

const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_SCOPE_LENGTH = 512;
const MAX_STATE_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_CLIENT_ID_LENGTH = 128;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const HTTP_URLS = new Set(["http:", "https:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class OAuthError extends Error {
    readonly retryAfterSeconds?: number;
    readonly headers: Record<string, string>;

    constructor(
        readonly status: number,
        readonly code: string,
        readonly description: string,
        options: { retryAfterSeconds?: number; headers?: Record<string, string> } = {},
    ) {
        super(description);
        this.name = "OAuthError";
        this.retryAfterSeconds = options.retryAfterSeconds;
        this.headers = options.headers ?? {};
    }
}

export interface OAuthClientAuth {
    clientId: string;
    clientSecret: string | null;
    basic: boolean;
}

export interface AuthorizationParams {
    client_id?: string;
    redirect_uri?: string;
    response_type?: string;
    scope?: string;
    state?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    resource?: string;
}

export interface AuthorizationRequest {
    client: OAuthClientRow;
    clientId: string;
    clientName: string;
    redirectUri: string;
    scopes: ApiScope[];
    state: string | null;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    resource: string;
}

export interface OAuthConsentInfo {
    clientId: string;
    clientName: string;
    scopes: ApiScope[];
    resource: string;
    redirectUri: string;
    state: string | null;
}

export interface RegisteredOAuthClient {
    clientId: string;
    clientSecret?: string;
    clientName: string;
    redirectUris: string[];
    grantTypes: OAuthGrantType[];
    responseTypes: ["code"];
    tokenEndpointAuthMethod: OAuthClientAuthMethod;
    scope: ApiScope[];
    createdAt: string;
}

export interface OAuthTokenResponse {
    access_token: string;
    token_type: "Bearer";
    expires_in: number;
    refresh_token?: string;
    scope: string;
}

export interface OAuthServerConfig {
    publicUrl?: string;
    port: number;
}

function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) {
        return false;
    }
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");
    return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function safeEqualString(a: string, b: string): boolean {
    const left = Buffer.from(a, "utf8");
    const right = Buffer.from(b, "utf8");
    return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredStringArray(raw: string): string[] {
    try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
    } catch {
        return [];
    }
}

function parseStoredScopes(raw: string): ApiScope[] | null {
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) {
            return null;
        }
        const selected = new Set<ApiScope>();
        for (const scope of parsed) {
            if (typeof scope === "string" && API_SCOPES.includes(scope as ApiScope)) {
                selected.add(scope as ApiScope);
            }
        }
        return selected.size > 0 ? expandScopeTokens(Array.from(selected)) : null;
    } catch {
        return null;
    }
}

function expandScopeTokens(tokens: readonly ApiScope[]): ApiScope[] {
    const selected = new Set<ApiScope>(tokens);
    if (selected.has("admin")) {
        selected.add("write");
        selected.add("read");
    } else if (selected.has("write")) {
        selected.add("read");
    }
    return API_SCOPES.filter((scope) => selected.has(scope));
}

/** Parse a space-delimited scope string; returns null when absent/blank. */
export function parseScopeTokens(raw: unknown): ApiScope[] | null {
    if (raw === undefined || raw === null) {
        return null;
    }
    if (typeof raw !== "string") {
        throw new OAuthError(400, "invalid_scope", "Scope must be a space-delimited string");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }
    if (trimmed.length > MAX_SCOPE_LENGTH) {
        throw new OAuthError(400, "invalid_scope", "Scope is too long");
    }
    const tokens: ApiScope[] = [];
    for (const token of trimmed.split(/\s+/)) {
        if (!API_SCOPES.includes(token as ApiScope)) {
            throw new OAuthError(400, "invalid_scope", "Unknown scope: " + token.slice(0, 40));
        }
        if (!tokens.includes(token as ApiScope)) {
            tokens.push(token as ApiScope);
        }
    }
    return tokens;
}

export function normalizePublicBaseUrl(raw: string): string {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
        throw new Error("Public URL must be a valid http or https origin");
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error("Public URL must be a valid http or https origin");
    }
    if (!HTTP_URLS.has(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("Public URL must be an http or https origin without credentials, query or fragment");
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
        throw new Error("Public URL must be an origin without a path");
    }
    return parsed.origin;
}

export function resolvePublicBase(request: Request, config?: { publicUrl?: string }): string {
    if (config?.publicUrl) {
        return normalizePublicBaseUrl(config.publicUrl);
    }
    const url = new URL(request.url);
    return url.origin;
}

/** Base URL for browser-authorized consent requests (no HTTP request in WS RPCs). */
export function resolveConsentBase(config: OAuthServerConfig, origin?: string): string {
    if (config.publicUrl) {
        return normalizePublicBaseUrl(config.publicUrl);
    }
    if (origin) {
        try {
            const parsed = new URL(origin);
            if (HTTP_URLS.has(parsed.protocol) && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
                return parsed.origin;
            }
        } catch {
            // fall through to the local fallback
        }
    }
    return "http://localhost:" + config.port;
}

export function canonicalMcpResource(base: string): string {
    return base.replace(/\/+$/, "") + "/mcp";
}

export function protectedResourceMetadata(base: string) {
    return {
        resource: canonicalMcpResource(base),
        authorization_servers: [base],
        scopes_supported: [...API_SCOPES],
        bearer_methods_supported: ["header"],
    };
}

export function authorizationServerMetadata(base: string) {
    return {
        issuer: base,
        authorization_endpoint: base + "/oauth/authorize",
        token_endpoint: base + "/oauth/token",
        registration_endpoint: base + "/oauth/register",
        revocation_endpoint: base + "/oauth/revoke",
        response_types_supported: ["code"],
        grant_types_supported: [...OAUTH_SUPPORTED_GRANTS],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [...OAUTH_SUPPORTED_AUTH_METHODS],
        scopes_supported: [...API_SCOPES],
        authorization_response_iss_parameter_supported: true,
    };
}

export function validateRedirectUri(raw: unknown): string {
    if (typeof raw !== "string") {
        throw new OAuthError(400, "invalid_redirect_uri", "Redirect URI must be a string");
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_REDIRECT_URI_LENGTH || trimmed !== raw) {
        throw new OAuthError(400, "invalid_redirect_uri", "Invalid redirect URI");
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new OAuthError(400, "invalid_redirect_uri", "Invalid redirect URI");
    }
    if (parsed.hash) {
        throw new OAuthError(400, "invalid_redirect_uri", "Redirect URI must not include a fragment");
    }
    if (parsed.username || parsed.password) {
        throw new OAuthError(400, "invalid_redirect_uri", "Redirect URI must not include credentials");
    }
    if (parsed.protocol === "https:") {
        if (!parsed.hostname) {
            throw new OAuthError(400, "invalid_redirect_uri", "Redirect URI must include a host");
        }
        return trimmed;
    }
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
        return trimmed;
    }
    throw new OAuthError(400, "invalid_redirect_uri", "Redirect URI must use https or a loopback http address");
}

function validateResource(raw: unknown, base: string): string {
    const canonical = canonicalMcpResource(base);
    if (raw === undefined || raw === null) {
        return canonical;
    }
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
        throw new OAuthError(400, "invalid_target", "Invalid resource indicator");
    }
    let parsed: URL;
    try {
        parsed = new URL(raw.trim());
    } catch {
        throw new OAuthError(400, "invalid_target", "Invalid resource indicator");
    }
    if (!HTTP_URLS.has(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new OAuthError(400, "invalid_target", "Invalid resource indicator");
    }
    const normalized = parsed.origin + parsed.pathname.replace(/\/+$/, "");
    if (normalized !== canonical) {
        throw new OAuthError(400, "invalid_target", "Resource is not this MCP server");
    }
    return canonical;
}

function randomToken(prefix: string, bytes = 32): string {
    return prefix + randomBytes(bytes).toString("base64url");
}

function decodeBasicComponent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function parseClientAuth(headers: Headers, params: Record<string, string>): OAuthClientAuth {
    const header = headers.get("authorization");
    if (header && /^Basic\s+/i.test(header.trim())) {
        let decoded: string;
        try {
            decoded = Buffer.from(header.trim().replace(/^Basic\s+/i, ""), "base64").toString("utf8");
        } catch {
            throw new OAuthError(401, "invalid_client", "Invalid client authentication");
        }
        const separator = decoded.indexOf(":");
        if (separator < 0) {
            throw new OAuthError(401, "invalid_client", "Invalid client authentication");
        }
        return {
            clientId: decodeBasicComponent(decoded.slice(0, separator)),
            clientSecret: decodeBasicComponent(decoded.slice(separator + 1)),
            basic: true,
        };
    }
    const clientId = typeof params.client_id === "string" ? params.client_id : "";
    const clientSecret = typeof params.client_secret === "string" ? params.client_secret : null;
    return { clientId, clientSecret, basic: false };
}

function invalidClientError(): OAuthError {
    return new OAuthError(401, "invalid_client", "Client authentication failed", {
        headers: { "WWW-Authenticate": 'Basic realm="impila"' },
    });
}

function buildRedirect(redirectUri: string, values: Record<string, string | null>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(values)) {
        if (value !== null && value !== undefined && value !== "") {
            url.searchParams.set(key, value);
        }
    }
    return url.toString();
}

/** Normalize a redirect error/result URL for the authorization endpoint. */
export function buildAuthorizationRedirect(
    redirectUri: string,
    base: string,
    values: { code?: string; error?: string; errorDescription?: string; state?: string | null },
): string {
    const params: Record<string, string | null> = { iss: base };
    if (values.code) {
        params.code = values.code;
    }
    if (values.error) {
        params.error = values.error;
        if (values.errorDescription) {
            params.error_description = values.errorDescription;
        }
    }
    if (values.state) {
        params.state = values.state;
    }
    return buildRedirect(redirectUri, params);
}

export class OAuthService {
    private readonly registerLimiter = new FixedWindowLimiter(20, 60_000);
    private readonly tokenLimiter = new FixedWindowLimiter(120, 60_000);
    private readonly revokeLimiter = new FixedWindowLimiter(60, 60_000);

    constructor(
        private readonly clients: OAuthClientRepository,
        private readonly codes: OAuthAuthorizationCodeRepository,
        private readonly refreshTokens: OAuthRefreshTokenRepository,
        private readonly tokens: ApiTokenRepository,
        private readonly users: UserRepository,
        private readonly now: () => Date = () => new Date(),
    ) {}

    private checkLimit(limiter: FixedWindowLimiter, key: string): void {
        const result = limiter.hit(key, this.now().getTime());
        if (!result.allowed) {
            throw new OAuthError(429, "too_many_requests", "Too many requests. Try again later.", {
                retryAfterSeconds: result.retryAfterSeconds,
            });
        }
    }

    private authenticateClient(params: Record<string, string>, auth: OAuthClientAuth): OAuthClientRow {
        const clientId = auth.clientId.trim();
        if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) {
            throw invalidClientError();
        }
        if (auth.basic && typeof params.client_id === "string" && params.client_id.trim() !== "" && params.client_id.trim() !== clientId) {
            throw new OAuthError(400, "invalid_request", "Conflicting client_id values");
        }
        if (auth.basic && typeof params.client_secret === "string" && params.client_secret !== "") {
            throw new OAuthError(400, "invalid_request", "Use only one client authentication method");
        }
        const client = this.clients.findByClientId(clientId);
        if (!client) {
            throw invalidClientError();
        }
        const method = client.token_endpoint_auth_method;
        if (method === "none") {
            if (auth.basic || (auth.clientSecret !== null && auth.clientSecret !== "")) {
                throw invalidClientError();
            }
            return client;
        }
        const secret = auth.clientSecret;
        if (secret === null || secret === "") {
            throw invalidClientError();
        }
        if (method === "client_secret_basic" && !auth.basic) {
            throw invalidClientError();
        }
        if (method === "client_secret_post" && auth.basic) {
            throw invalidClientError();
        }
        if (!client.client_secret_hash || !safeEqualHex(sha256Hex(secret), client.client_secret_hash)) {
            throw invalidClientError();
        }
        return client;
    }

    registerClient(input: unknown, ip: string): RegisteredOAuthClient {
        this.checkLimit(this.registerLimiter, "register:" + ip);
        if (this.clients.count() >= OAUTH_MAX_CLIENTS) {
            throw new OAuthError(429, "too_many_requests", "Client registration limit reached");
        }
        if (!isRecord(input)) {
            throw new OAuthError(400, "invalid_client_metadata", "Registration body must be an object");
        }
        const rawUris = input.redirect_uris;
        if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > OAUTH_MAX_REDIRECT_URIS) {
            throw new OAuthError(
                400,
                "invalid_redirect_uri",
                "redirect_uris must contain between 1 and " + OAUTH_MAX_REDIRECT_URIS + " entries",
            );
        }
        const redirectUris: string[] = [];
        for (const uri of rawUris) {
            const validated = validateRedirectUri(uri);
            if (!redirectUris.includes(validated)) {
                redirectUris.push(validated);
            }
        }
        let clientName = "MCP client";
        if (input.client_name !== undefined) {
            if (
                typeof input.client_name !== "string" ||
                input.client_name.trim().length === 0 ||
                input.client_name.trim().length > MAX_CLIENT_NAME_LENGTH
            ) {
                throw new OAuthError(
                    400,
                    "invalid_client_metadata",
                    "client_name must be between 1 and " + MAX_CLIENT_NAME_LENGTH + " characters",
                );
            }
            clientName = input.client_name.trim();
        }
        let authMethod: OAuthClientAuthMethod = "none";
        if (input.token_endpoint_auth_method !== undefined) {
            if (
                typeof input.token_endpoint_auth_method !== "string" ||
                !OAUTH_SUPPORTED_AUTH_METHODS.includes(input.token_endpoint_auth_method as OAuthClientAuthMethod)
            ) {
                throw new OAuthError(400, "invalid_client_metadata", "Unsupported token_endpoint_auth_method");
            }
            authMethod = input.token_endpoint_auth_method as OAuthClientAuthMethod;
        }
        let grantTypes: OAuthGrantType[] = ["authorization_code", "refresh_token"];
        if (input.grant_types !== undefined) {
            if (!Array.isArray(input.grant_types) || input.grant_types.length === 0) {
                throw new OAuthError(400, "invalid_client_metadata", "grant_types must be a non-empty array");
            }
            const parsed: OAuthGrantType[] = [];
            for (const grant of input.grant_types) {
                if (typeof grant !== "string" || !OAUTH_SUPPORTED_GRANTS.includes(grant as OAuthGrantType)) {
                    throw new OAuthError(400, "invalid_client_metadata", "Unsupported grant type");
                }
                if (!parsed.includes(grant as OAuthGrantType)) {
                    parsed.push(grant as OAuthGrantType);
                }
            }
            if (!parsed.includes("authorization_code")) {
                throw new OAuthError(400, "invalid_client_metadata", "authorization_code grant is required");
            }
            grantTypes = parsed;
        }
        if (input.response_types !== undefined) {
            if (!Array.isArray(input.response_types) || input.response_types.length !== 1 || input.response_types[0] !== "code") {
                throw new OAuthError(400, "invalid_client_metadata", "Only the code response type is supported");
            }
        }
        let scopes: ApiScope[];
        try {
            const requested = parseScopeTokens(input.scope);
            scopes = expandScopeTokens(requested ?? [...API_SCOPES]);
        } catch {
            throw new OAuthError(400, "invalid_client_metadata", "Invalid scope metadata");
        }
        const now = this.now();
        const createdAt = now.toISOString();
        const clientId = randomToken("imp_client_", 16);
        const clientSecret = authMethod === "none" ? undefined : randomToken("imp_secret_", 32);
        this.clients.insert({
            clientId,
            clientName,
            clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
            redirectUris: JSON.stringify(redirectUris),
            grantTypes: JSON.stringify(grantTypes),
            responseTypes: JSON.stringify(["code"]),
            tokenEndpointAuthMethod: authMethod,
            scope: scopes.join(" "),
            createdAt,
        });
        return {
            clientId,
            clientSecret,
            clientName,
            redirectUris,
            grantTypes,
            responseTypes: ["code"],
            tokenEndpointAuthMethod: authMethod,
            scope: scopes,
            createdAt,
        };
    }

    validateAuthorizeTarget(
        params: Record<string, string>,
        _baseUrl: string,
    ): { client: OAuthClientRow; redirectUri: string; state: string | null } {
        const clientId = typeof params.client_id === "string" ? params.client_id.trim() : "";
        if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) {
            throw new OAuthError(400, "invalid_request", "client_id is required");
        }
        const client = this.clients.findByClientId(clientId);
        if (!client) {
            throw new OAuthError(400, "invalid_request", "Unknown client");
        }
        const registered = parseStoredStringArray(client.redirect_uris);
        let redirectUri = typeof params.redirect_uri === "string" ? params.redirect_uri : "";
        if (!redirectUri) {
            if (registered.length === 1) {
                redirectUri = registered[0];
            } else {
                throw new OAuthError(400, "invalid_request", "redirect_uri is required");
            }
        }
        if (!registered.includes(redirectUri)) {
            throw new OAuthError(400, "invalid_request", "Redirect URI is not registered");
        }
        if (params.state !== undefined && (typeof params.state !== "string" || params.state.length > MAX_STATE_LENGTH)) {
            throw new OAuthError(400, "invalid_request", "Invalid state parameter");
        }
        const state = typeof params.state === "string" && params.state.length > 0 ? params.state : null;
        return { client, redirectUri, state };
    }

    validateAuthorizeRequest(params: Record<string, string>, baseUrl: string): AuthorizationRequest {
        const target = this.validateAuthorizeTarget(params, baseUrl);
        const clientGrants = parseStoredStringArray(target.client.grant_types);
        if (!clientGrants.includes("authorization_code")) {
            throw new OAuthError(400, "unauthorized_client", "Client is not authorized for the authorization code grant");
        }
        if (params.response_type !== "code") {
            throw new OAuthError(400, "unsupported_response_type", "Only response_type=code is supported");
        }
        const codeChallenge = typeof params.code_challenge === "string" ? params.code_challenge : "";
        if (!PKCE_CHALLENGE_RE.test(codeChallenge)) {
            throw new OAuthError(400, "invalid_request", "A valid code_challenge is required");
        }
        const method = params.code_challenge_method ?? "";
        if (method !== "S256") {
            throw new OAuthError(400, "invalid_request", "code_challenge_method must be S256");
        }
        const requestedTokens = parseScopeTokens(params.scope);
        const scopes = expandScopeTokens(requestedTokens ?? [OAUTH_DEFAULT_SCOPE]);
        const resource = validateResource(params.resource, baseUrl);
        return {
            client: target.client,
            clientId: target.client.client_id,
            clientName: target.client.client_name,
            redirectUri: target.redirectUri,
            scopes,
            state: target.state,
            codeChallenge,
            codeChallengeMethod: "S256",
            resource,
        };
    }

    getConsentInfo(params: Record<string, string>, baseUrl: string): OAuthConsentInfo {
        const request = this.validateAuthorizeRequest(params, baseUrl);
        return {
            clientId: request.clientId,
            clientName: request.clientName,
            scopes: request.scopes,
            resource: request.resource,
            redirectUri: request.redirectUri,
            state: request.state,
        };
    }

    decideConsent(params: Record<string, string>, approve: boolean, userId: number, baseUrl: string): { redirectUrl: string } {
        const request = this.validateAuthorizeRequest(params, baseUrl);
        const user = this.users.findByIdActive(userId);
        if (!user) {
            throw new OAuthError(403, "access_denied", "User is not active");
        }
        if (!approve) {
            return {
                redirectUrl: buildAuthorizationRedirect(request.redirectUri, baseUrl, {
                    error: "access_denied",
                    errorDescription: "The user denied the request",
                    state: request.state,
                }),
            };
        }
        const now = this.now();
        const nowIso = now.toISOString();
        this.codes.deleteExpired(nowIso);
        const code = randomBytes(32).toString("base64url");
        this.codes.insert({
            codeHash: sha256Hex(code),
            clientId: request.clientId,
            userId: user.id,
            redirectUri: request.redirectUri,
            scopes: JSON.stringify(request.scopes),
            resource: request.resource,
            codeChallenge: request.codeChallenge,
            codeChallengeMethod: request.codeChallengeMethod,
            expiresAt: new Date(now.getTime() + OAUTH_CODE_TTL_SECONDS * 1000).toISOString(),
            createdAt: nowIso,
            authVersion: user.auth_version,
        });
        return {
            redirectUrl: buildAuthorizationRedirect(request.redirectUri, baseUrl, {
                code,
                state: request.state,
            }),
        };
    }

    private issueTokens(
        client: OAuthClientRow,
        userId: number,
        authVersion: number,
        scopes: ApiScope[],
        resource: string,
        familyId: string,
    ): OAuthTokenResponse {
        const now = this.now();
        const createdAt = now.toISOString();
        const accessToken = randomToken(API_TOKEN_PREFIX, 32);
        const accessPrefix = accessToken.slice(0, API_TOKEN_PREFIX_LENGTH);
        const accessExpiresAt = new Date(now.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
        this.tokens.insertOAuth({
            userId,
            label: ("OAuth: " + client.client_name).slice(0, 100),
            prefix: accessPrefix,
            tokenHash: hashApiToken(accessToken),
            scopes: JSON.stringify(scopes),
            expiresAt: accessExpiresAt,
            createdAt,
            oauthClientId: client.client_id,
            familyId,
            resource,
            authVersion,
        });
        let refreshToken: string | undefined;
        if (parseStoredStringArray(client.grant_types).includes("refresh_token")) {
            refreshToken = randomToken("imp_rt_", 32);
            this.refreshTokens.insert({
                tokenHash: sha256Hex(refreshToken),
                clientId: client.client_id,
                userId,
                familyId,
                scopes: JSON.stringify(scopes),
                resource,
                expiresAt: new Date(now.getTime() + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
                createdAt,
                authVersion,
            });
        }
        this.clients.touch(client.client_id, createdAt);
        const response: OAuthTokenResponse = {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
            scope: scopes.join(" "),
        };
        if (refreshToken) {
            response.refresh_token = refreshToken;
        }
        return response;
    }

    exchangeToken(params: Record<string, string>, auth: OAuthClientAuth, baseUrl: string, ip: string): OAuthTokenResponse {
        this.checkLimit(this.tokenLimiter, "token:" + ip);
        const grantType = typeof params.grant_type === "string" ? params.grant_type : "";
        if (!OAUTH_SUPPORTED_GRANTS.includes(grantType as OAuthGrantType)) {
            throw new OAuthError(400, "unsupported_grant_type", "Unsupported grant_type");
        }
        const client = this.authenticateClient(params, auth);
        if (!parseStoredStringArray(client.grant_types).includes(grantType)) {
            throw new OAuthError(400, "unauthorized_client", "Client is not authorized for this grant type");
        }
        if (grantType === "authorization_code") {
            return this.exchangeAuthorizationCode(params, client, baseUrl);
        }
        return this.exchangeRefreshToken(params, client, baseUrl);
    }

    private exchangeAuthorizationCode(params: Record<string, string>, client: OAuthClientRow, baseUrl: string): OAuthTokenResponse {
        const code = typeof params.code === "string" ? params.code : "";
        const redirectUri = typeof params.redirect_uri === "string" ? params.redirect_uri : "";
        const codeVerifier = typeof params.code_verifier === "string" ? params.code_verifier : "";
        if (!code || !redirectUri || !codeVerifier) {
            throw new OAuthError(400, "invalid_request", "code, redirect_uri and code_verifier are required");
        }
        if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
            throw new OAuthError(400, "invalid_grant", "Invalid code_verifier");
        }
        const now = this.now();
        const nowIso = now.toISOString();
        const row = this.codes.findByCodeHash(sha256Hex(code));
        if (!row || row.used_at !== null) {
            throw new OAuthError(400, "invalid_grant", "Invalid authorization code");
        }
        const expiresMs = Date.parse(row.expires_at);
        if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
            throw new OAuthError(400, "invalid_grant", "Authorization code expired");
        }
        if (row.client_id !== client.client_id) {
            throw new OAuthError(400, "invalid_grant", "Authorization code was issued to another client");
        }
        if (row.redirect_uri !== redirectUri) {
            throw new OAuthError(400, "invalid_grant", "redirect_uri does not match");
        }
        if (row.code_challenge_method !== "S256") {
            throw new OAuthError(400, "invalid_grant", "Unsupported code_challenge_method");
        }
        const expectedResource = canonicalMcpResource(baseUrl);
        if (row.resource !== expectedResource) {
            throw new OAuthError(400, "invalid_target", "Resource does not match");
        }
        if (params.resource !== undefined && params.resource !== "" && validateResource(params.resource, baseUrl) !== expectedResource) {
            throw new OAuthError(400, "invalid_target", "Resource does not match");
        }
        const computedChallenge = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
        if (!safeEqualString(computedChallenge, row.code_challenge)) {
            throw new OAuthError(400, "invalid_grant", "PKCE verification failed");
        }
        if (!this.codes.consume(row.id, nowIso)) {
            throw new OAuthError(400, "invalid_grant", "Authorization code was already used");
        }
        const scopes = parseStoredScopes(row.scopes);
        if (!scopes) {
            throw new OAuthError(400, "invalid_grant", "Invalid authorization scope");
        }
        const user = this.users.findByIdActive(row.user_id);
        if (!user) {
            throw new OAuthError(400, "invalid_grant", "User is not active");
        }
        if (row.auth_version === null || row.auth_version !== user.auth_version) {
            throw new OAuthError(400, "invalid_grant", "Authorization code was revoked");
        }
        return this.issueTokens(client, user.id, user.auth_version, scopes, row.resource, randomUUID());
    }

    private exchangeRefreshToken(params: Record<string, string>, client: OAuthClientRow, baseUrl: string): OAuthTokenResponse {
        const rawToken = typeof params.refresh_token === "string" ? params.refresh_token : "";
        if (!rawToken) {
            throw new OAuthError(400, "invalid_request", "refresh_token is required");
        }
        const now = this.now();
        const nowIso = now.toISOString();
        const row = this.refreshTokens.findByTokenHash(sha256Hex(rawToken));
        if (!row) {
            throw new OAuthError(400, "invalid_grant", "Invalid refresh token");
        }
        if (row.revoked_at !== null) {
            this.refreshTokens.revokeFamily(row.family_id, nowIso);
            this.tokens.revokeOAuthFamily(row.family_id, nowIso);
            throw new OAuthError(400, "invalid_grant", "Refresh token reuse detected");
        }
        const expiresMs = Date.parse(row.expires_at);
        if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
            throw new OAuthError(400, "invalid_grant", "Refresh token expired");
        }
        if (row.client_id !== client.client_id) {
            throw new OAuthError(400, "invalid_grant", "Refresh token was issued to another client");
        }
        const expectedResource = canonicalMcpResource(baseUrl);
        if (row.resource !== expectedResource) {
            throw new OAuthError(400, "invalid_target", "Resource does not match");
        }
        if (params.resource !== undefined && params.resource !== "" && validateResource(params.resource, baseUrl) !== expectedResource) {
            throw new OAuthError(400, "invalid_target", "Resource does not match");
        }
        const user = this.users.findByIdActive(row.user_id);
        if (!user) {
            throw new OAuthError(400, "invalid_grant", "User is not active");
        }
        if (row.auth_version === null || row.auth_version !== user.auth_version) {
            this.refreshTokens.revokeFamily(row.family_id, nowIso);
            this.tokens.revokeOAuthFamily(row.family_id, nowIso);
            throw new OAuthError(400, "invalid_grant", "Refresh token was revoked");
        }
        const originalScopes = parseStoredScopes(row.scopes);
        if (!originalScopes) {
            throw new OAuthError(400, "invalid_grant", "Invalid refresh token scope");
        }
        const requestedTokens = parseScopeTokens(params.scope);
        let scopes: ApiScope[];
        if (requestedTokens === null) {
            scopes = originalScopes;
        } else {
            for (const token of requestedTokens) {
                if (!originalScopes.includes(token)) {
                    throw new OAuthError(400, "invalid_scope", "Requested scope exceeds the original grant");
                }
            }
            scopes = expandScopeTokens(requestedTokens);
        }
        if (!this.refreshTokens.revoke(row.id, nowIso)) {
            this.refreshTokens.revokeFamily(row.family_id, nowIso);
            this.tokens.revokeOAuthFamily(row.family_id, nowIso);
            throw new OAuthError(400, "invalid_grant", "Refresh token reuse detected");
        }
        return this.issueTokens(client, user.id, user.auth_version, scopes, row.resource, row.family_id);
    }

    revoke(params: Record<string, string>, auth: OAuthClientAuth, ip: string): void {
        this.checkLimit(this.revokeLimiter, "revoke:" + ip);
        const client = this.authenticateClient(params, auth);
        const rawToken = typeof params.token === "string" ? params.token : "";
        if (!rawToken) {
            throw new OAuthError(400, "invalid_request", "token is required");
        }
        const nowIso = this.now().toISOString();
        const hash = sha256Hex(rawToken);
        const access = this.tokens.findByTokenHash(hash);
        if (access && access.kind === "oauth" && access.oauth_client_id === client.client_id) {
            this.tokens.revoke(access.id, access.user_id, nowIso);
            return;
        }
        const refresh = this.refreshTokens.findByTokenHash(hash);
        if (refresh && refresh.client_id === client.client_id) {
            this.refreshTokens.revokeFamily(refresh.family_id, nowIso);
            this.tokens.revokeOAuthFamily(refresh.family_id, nowIso);
        }
    }
}
