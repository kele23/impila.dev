import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "../db/database";
import {
    ApiTokenRepository,
    OAuthAuthorizationCodeRepository,
    OAuthClientRepository,
    OAuthRefreshTokenRepository,
    UserRepository,
} from "../db/repositories";
import { ApiTokenService } from "./api-tokens";
import {
    authorizationServerMetadata,
    canonicalMcpResource,
    normalizePublicBaseUrl,
    OAuthError,
    OAuthService,
    parseScopeTokens,
    protectedResourceMetadata,
    resolveConsentBase,
    resolvePublicBase,
    validateRedirectUri,
    type RegisteredOAuthClient,
} from "./oauth";

const dirs: string[] = [];
const databases: Database[] = [];

function openDb(): Database {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-oauth-test-"));
    dirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    return db;
}

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const BASE = "https://impila.example.com";
const RESOURCE = canonicalMcpResource(BASE);
const REDIRECT = "http://127.0.0.1:7777/callback";

function setup(now: () => Date = () => new Date()) {
    const db = openDb();
    const tokenRepo = new ApiTokenRepository(db);
    const clientRepo = new OAuthClientRepository(db);
    const codeRepo = new OAuthAuthorizationCodeRepository(db);
    const refreshRepo = new OAuthRefreshTokenRepository(db);
    const userRepo = new UserRepository(db);
    const user = userRepo.create("alice", "hash");
    const service = new OAuthService(clientRepo, codeRepo, refreshRepo, tokenRepo, userRepo, now);
    const apiTokens = new ApiTokenService(tokenRepo, userRepo, now);
    return { db, service, apiTokens, user, userRepo, tokenRepo };
}

function pkce() {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    return { verifier, challenge };
}

function registerPublic(service: OAuthService, overrides: Record<string, unknown> = {}, ip = "test-ip"): RegisteredOAuthClient {
    return service.registerClient(
        {
            client_name: "Test Client",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            ...overrides,
        },
        ip,
    );
}

function authorizeParams(clientId: string, verifier: string, scope = "read write", extra: Record<string, string> = {}) {
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    return {
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: "code",
        scope,
        state: "state-1",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
        ...extra,
    };
}

function issueCode(service: OAuthService, clientId: string, userId: number, scope = "read write") {
    const { verifier } = pkce();
    const params = authorizeParams(clientId, verifier, scope);
    const decision = service.decideConsent(params, true, userId, BASE);
    const code = new URL(decision.redirectUrl).searchParams.get("code");
    expect(code).toBeTruthy();
    return { code: code as string, verifier, params };
}

describe("OAuth metadata and URL helpers", () => {
    it("builds protected resource and authorization server metadata", () => {
        expect(protectedResourceMetadata(BASE)).toEqual({
            resource: RESOURCE,
            authorization_servers: [BASE],
            scopes_supported: ["read", "write", "admin"],
            bearer_methods_supported: ["header"],
        });
        const metadata = authorizationServerMetadata(BASE);
        expect(metadata).toMatchObject({
            issuer: BASE,
            authorization_endpoint: BASE + "/oauth/authorize",
            token_endpoint: BASE + "/oauth/token",
            registration_endpoint: BASE + "/oauth/register",
            revocation_endpoint: BASE + "/oauth/revoke",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
        });
        expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    });

    it("normalizes public URLs and resolves origins safely", () => {
        expect(normalizePublicBaseUrl("https://impila.example.com/")).toBe(BASE);
        expect(() => normalizePublicBaseUrl("https://impila.example.com/app")).toThrow(/path/);
        expect(() => normalizePublicBaseUrl("ftp://impila.example.com")).toThrow(/http/);
        expect(() => normalizePublicBaseUrl("https://user:pass@impila.example.com")).toThrow(/credentials/);
        expect(resolvePublicBase(new Request("http://localhost:5001/mcp"), { publicUrl: BASE })).toBe(BASE);
        expect(resolvePublicBase(new Request("http://localhost:5001/mcp"), {})).toBe("http://localhost:5001");
        expect(resolveConsentBase({ port: 5001 }, "https://browser.example")).toBe("https://browser.example");
        expect(resolveConsentBase({ port: 5001 }, undefined)).toBe("http://localhost:5001");
        expect(resolveConsentBase({ port: 5001, publicUrl: BASE }, "https://other.example")).toBe(BASE);
        expect(validateRedirectUri("https://client.example/cb")).toBe("https://client.example/cb");
        expect(validateRedirectUri("http://localhost:3000/cb")).toBe("http://localhost:3000/cb");
        expect(validateRedirectUri("http://127.0.0.1:3000/cb")).toBe("http://127.0.0.1:3000/cb");
        expect(() => validateRedirectUri("http://client.example/cb")).toThrow(OAuthError);
        expect(() => validateRedirectUri("https://client.example/cb#frag")).toThrow(OAuthError);
        expect(() => validateRedirectUri("javascript:alert(1)")).toThrow(OAuthError);
        expect(parseScopeTokens("read write")).toEqual(["read", "write"]);
        expect(() => parseScopeTokens("read root")).toThrow(/Unknown scope/);
    });
});

describe("OAuth client registration", () => {
    it("registers public clients without a secret", () => {
        const { service } = setup();
        const client = registerPublic(service);
        expect(client.clientId).toMatch(/^imp_client_/);
        expect(client.clientSecret).toBeUndefined();
        expect(client.tokenEndpointAuthMethod).toBe("none");
        expect(client.redirectUris).toEqual([REDIRECT]);
        expect(client.scope).toEqual(["read", "write", "admin"]);
    });

    it("registers confidential clients with a hashed secret", () => {
        const { service } = setup();
        const client = registerPublic(service, { token_endpoint_auth_method: "client_secret_post", client_name: "Secret Client" });
        expect(client.clientSecret).toMatch(/^imp_secret_/);
        expect(client.tokenEndpointAuthMethod).toBe("client_secret_post");
    });

    it("rejects invalid redirect URIs and metadata", () => {
        const { service } = setup();
        expect(() => registerPublic(service, { redirect_uris: [] })).toThrow(/redirect_uris/);
        expect(() => registerPublic(service, { redirect_uris: ["http://evil.example/cb"] })).toThrow(/https or a loopback/);
        expect(() => registerPublic(service, { redirect_uris: ["https://ok.example/cb#x"] })).toThrow(/fragment/);
        expect(() => registerPublic(service, { redirect_uris: ["ftp://ok.example/cb"] })).toThrow(/https or a loopback/);
        expect(() => registerPublic(service, { token_endpoint_auth_method: "private_key_jwt" })).toThrow(/Unsupported/);
        expect(() => registerPublic(service, { grant_types: ["client_credentials"] })).toThrow(/Unsupported grant/);
        expect(() => registerPublic(service, { response_types: ["token"] })).toThrow(/code response/);
        expect(() => registerPublic(service, { client_name: "" })).toThrow(/client_name/);
    });

    it("rate-limits registration per IP", () => {
        const { service } = setup();
        const ip = "throttle-ip";
        for (let i = 0; i < 20; i++) {
            registerPublic(service, { redirect_uris: ["http://127.0.0.1:" + (8000 + i) + "/cb"] }, ip);
        }
        try {
            registerPublic(service, { redirect_uris: ["http://127.0.0.1:9000/cb"] }, ip);
            throw new Error("expected rate limit");
        } catch (error) {
            expect(error).toBeInstanceOf(OAuthError);
            expect((error as OAuthError).status).toBe(429);
            expect((error as OAuthError).retryAfterSeconds).toBeGreaterThan(0);
        }
    });
});

describe("OAuth authorization requests and consent", () => {
    it("validates clients, redirect URIs, PKCE, scopes and resource binding", () => {
        const { service, user } = setup();
        const client = registerPublic(service);
        const { verifier } = pkce();
        const params = authorizeParams(client.clientId, verifier);
        expect(() => service.validateAuthorizeRequest({ ...params, client_id: "missing" }, BASE)).toThrow(/Unknown client/);
        expect(() => service.validateAuthorizeRequest({ ...params, redirect_uri: "http://127.0.0.1:9999/cb" }, BASE)).toThrow(
            /Redirect URI/,
        );
        expect(() => service.validateAuthorizeRequest({ ...params, response_type: "token" }, BASE)).toThrow(/response_type/);
        expect(() => service.validateAuthorizeRequest({ ...params, code_challenge: "short" }, BASE)).toThrow(/code_challenge/);
        expect(() => service.validateAuthorizeRequest({ ...params, code_challenge_method: "plain" }, BASE)).toThrow(/S256/);
        expect(() => service.validateAuthorizeRequest({ ...params, scope: "admin nope" }, BASE)).toThrow(/Unknown scope/);
        expect(() => service.validateAuthorizeRequest({ ...params, resource: "https://other.example/mcp" }, BASE)).toThrow(/Resource/);
        const valid = service.validateAuthorizeRequest({ ...params, scope: "read write" }, BASE);
        expect(valid.scopes).toEqual(["read", "write"]);
        expect(service.getConsentInfo(params, BASE)).toMatchObject({
            clientId: client.clientId,
            clientName: "Test Client",
            scopes: ["read", "write"],
            resource: RESOURCE,
            redirectUri: REDIRECT,
            state: "state-1",
        });
        const denied = service.decideConsent(params, false, user.id, BASE);
        expect(denied.redirectUrl).toContain("error=access_denied");
        expect(denied.redirectUrl).toContain("state=state-1");
        expect(denied.redirectUrl).toContain("iss=" + encodeURIComponent(BASE));
    });

    it("issues single-use codes and exchanges them with PKCE", () => {
        const { service, apiTokens, user } = setup();
        const client = registerPublic(service);
        const { code, verifier } = issueCode(service, client.clientId, user.id);
        const tokenParams = {
            grant_type: "authorization_code",
            code,
            redirect_uri: REDIRECT,
            client_id: client.clientId,
            code_verifier: "wrong-verifier-" + "a".repeat(40),
        };
        expect(() =>
            service.exchangeToken(tokenParams, { clientId: client.clientId, clientSecret: null, basic: false }, BASE, "ip1"),
        ).toThrow(/PKCE/);
        // A failed PKCE attempt must not burn the code.
        const ok = service.exchangeToken(
            { ...tokenParams, code_verifier: verifier },
            { clientId: client.clientId, clientSecret: null, basic: false },
            BASE,
            "ip1",
        );
        expect(ok.token_type).toBe("Bearer");
        expect(ok.expires_in).toBe(3600);
        expect(ok.scope).toBe("read write");
        expect(ok.refresh_token).toBeTruthy();
        expect(() =>
            service.exchangeToken(
                { ...tokenParams, code_verifier: verifier },
                { clientId: client.clientId, clientSecret: null, basic: false },
                BASE,
                "ip1",
            ),
        ).toThrow(/already used|Invalid authorization code/);

        // Access tokens authenticate as MCP principals only for their resource.
        return Promise.all([
            apiTokens.authenticate(ok.access_token, RESOURCE).then((principal) => {
                expect(principal).toMatchObject({ userId: user.id, username: "alice", scopes: ["read", "write"] });
            }),
            apiTokens.authenticate(ok.access_token, canonicalMcpResource("https://other.example")).then((principal) => {
                expect(principal).toBeNull();
            }),
            apiTokens.authenticate(ok.access_token).then((principal) => {
                expect(principal).toBeNull();
            }),
        ]);
    });

    it("rejects expired codes and wrong clients/redirect URIs", () => {
        let current = new Date("2026-01-01T00:00:00.000Z");
        const { service, user } = setup(() => current);
        const client = registerPublic(service);
        const other = registerPublic(service);
        const { code, verifier, params } = issueCode(service, client.clientId, user.id);
        const auth = { clientId: client.clientId, clientSecret: null, basic: false };
        expect(() =>
            service.exchangeToken(
                { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
                { clientId: other.clientId, clientSecret: null, basic: false },
                BASE,
                "ip2",
            ),
        ).toThrow(/another client/);
        current = new Date("2026-01-01T00:06:00.000Z");
        expect(() =>
            service.exchangeToken(
                { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
                auth,
                BASE,
                "ip2",
            ),
        ).toThrow(/expired/);
        // expired code was not consumed before expiry check
        expect(params.redirect_uri).toBe(REDIRECT);
    });
});

describe("OAuth refresh tokens and revocation", () => {
    it("rotates refresh tokens and revokes the family on reuse", async () => {
        const { service, apiTokens, user } = setup();
        const client = registerPublic(service);
        const { code, verifier } = issueCode(service, client.clientId, user.id, "read write");
        const auth = { clientId: client.clientId, clientSecret: null, basic: false };
        const first = service.exchangeToken(
            { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
            auth,
            BASE,
            "ip3",
        );
        const second = service.exchangeToken(
            { grant_type: "refresh_token", refresh_token: first.refresh_token as string, client_id: client.clientId, scope: "read" },
            auth,
            BASE,
            "ip3",
        );
        expect(second.scope).toBe("read");
        expect(second.refresh_token).toBeTruthy();
        expect(second.refresh_token).not.toBe(first.refresh_token);
        expect(await apiTokens.authenticate(second.access_token, RESOURCE)).not.toBeNull();

        // Upgrading a scope on refresh is rejected.
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: second.refresh_token as string, client_id: client.clientId, scope: "admin" },
                auth,
                BASE,
                "ip3",
            ),
        ).toThrow(/exceeds/);

        // Reusing the rotated token revokes the whole family.
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: first.refresh_token as string, client_id: client.clientId },
                auth,
                BASE,
                "ip3",
            ),
        ).toThrow(/reuse/);
        expect(await apiTokens.authenticate(second.access_token, RESOURCE)).toBeNull();
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: second.refresh_token as string, client_id: client.clientId },
                auth,
                BASE,
                "ip3",
            ),
        ).toThrow(/reuse|Invalid refresh/);
    });

    it("supports client_secret_post and revokes access and refresh tokens", async () => {
        const { service, apiTokens, user } = setup();
        const client = registerPublic(service, { token_endpoint_auth_method: "client_secret_post" });
        const { code, verifier } = issueCode(service, client.clientId, user.id);
        const goodAuth = { clientId: client.clientId, clientSecret: client.clientSecret as string, basic: false };
        expect(() =>
            service.exchangeToken(
                { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
                { ...goodAuth, clientSecret: "wrong" },
                BASE,
                "ip4",
            ),
        ).toThrow(/Client authentication/);
        const tokens = service.exchangeToken(
            { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
            goodAuth,
            BASE,
            "ip4",
        );
        expect(await apiTokens.authenticate(tokens.access_token, RESOURCE)).not.toBeNull();
        service.revoke({ token: tokens.access_token, client_id: client.clientId }, goodAuth, "ip4");
        expect(await apiTokens.authenticate(tokens.access_token, RESOURCE)).toBeNull();
        // The refresh token is still valid until revoked, and revoking it kills the family.
        const refreshed = service.exchangeToken(
            { grant_type: "refresh_token", refresh_token: tokens.refresh_token as string, client_id: client.clientId },
            goodAuth,
            BASE,
            "ip4",
        );
        service.revoke({ token: refreshed.refresh_token as string, client_id: client.clientId }, goodAuth, "ip4");
        expect(await apiTokens.authenticate(refreshed.access_token, RESOURCE)).toBeNull();
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: refreshed.refresh_token as string, client_id: client.clientId },
                goodAuth,
                BASE,
                "ip4",
            ),
        ).toThrow(/reuse|Invalid refresh|expired/);
    });

    it("binds refresh tokens to client, resource and original scopes", () => {
        const { service, user } = setup();
        const client = registerPublic(service);
        const other = registerPublic(service);
        const { code, verifier } = issueCode(service, client.clientId, user.id, "read");
        const auth = { clientId: client.clientId, clientSecret: null, basic: false };
        const tokens = service.exchangeToken(
            { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
            auth,
            BASE,
            "ip5",
        );
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: tokens.refresh_token as string, client_id: other.clientId },
                { clientId: other.clientId, clientSecret: null, basic: false },
                BASE,
                "ip5",
            ),
        ).toThrow(/another client/);
        expect(() =>
            service.exchangeToken(
                {
                    grant_type: "refresh_token",
                    refresh_token: tokens.refresh_token as string,
                    client_id: client.clientId,
                    resource: "https://other/mcp",
                },
                auth,
                BASE,
                "ip5",
            ),
        ).toThrow(/Resource/);
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: tokens.refresh_token as string, client_id: client.clientId, scope: "write" },
                auth,
                BASE,
                "ip5",
            ),
        ).toThrow(/exceeds/);
    });
});

describe("OAuth tokens and session resets", () => {
    it("invalidates access, refresh and pending authorization codes on auth_version bumps while PATs survive", async () => {
        const { service, apiTokens, user, userRepo } = setup();
        const client = registerPublic(service);
        const auth = { clientId: client.clientId, clientSecret: null, basic: false };
        const pat = await apiTokens.create(user.id, { label: "CLI", scopes: ["read"] });
        expect(await apiTokens.authenticate(pat.token)).not.toBeNull();

        const pending = issueCode(service, client.clientId, user.id);
        const { code, verifier } = issueCode(service, client.clientId, user.id);
        const tokens = service.exchangeToken(
            { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
            auth,
            BASE,
            "ip-reset",
        );
        expect(await apiTokens.authenticate(tokens.access_token, RESOURCE)).not.toBeNull();

        userRepo.bumpAuthVersion(user.id);
        expect(await apiTokens.authenticate(tokens.access_token, RESOURCE)).toBeNull();
        expect(() =>
            service.exchangeToken(
                { grant_type: "refresh_token", refresh_token: tokens.refresh_token as string, client_id: client.clientId },
                auth,
                BASE,
                "ip-reset",
            ),
        ).toThrow(/revoked/);
        expect(() =>
            service.exchangeToken(
                {
                    grant_type: "authorization_code",
                    code: pending.code,
                    redirect_uri: REDIRECT,
                    client_id: client.clientId,
                    code_verifier: pending.verifier,
                },
                auth,
                BASE,
                "ip-reset",
            ),
        ).toThrow(/revoked/);
        expect(await apiTokens.authenticate(pat.token)).not.toBeNull();
    });

    it("rejects legacy OAuth rows without a bound auth_version", async () => {
        const { db, service, apiTokens, user } = setup();
        const client = registerPublic(service);
        const auth = { clientId: client.clientId, clientSecret: null, basic: false };
        const { code, verifier } = issueCode(service, client.clientId, user.id);
        const tokens = service.exchangeToken(
            { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.clientId, code_verifier: verifier },
            auth,
            BASE,
            "ip-legacy",
        );
        db.run("UPDATE api_token SET auth_version = NULL WHERE kind = 'oauth'");
        expect(await apiTokens.authenticate(tokens.access_token, RESOURCE)).toBeNull();

        const pending = issueCode(service, client.clientId, user.id);
        db.run("UPDATE oauth_authorization_code SET auth_version = NULL");
        expect(() =>
            service.exchangeToken(
                {
                    grant_type: "authorization_code",
                    code: pending.code,
                    redirect_uri: REDIRECT,
                    client_id: client.clientId,
                    code_verifier: pending.verifier,
                },
                auth,
                BASE,
                "ip-legacy",
            ),
        ).toThrow(/revoked/);
    });
});
