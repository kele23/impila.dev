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
import { ApiTokenService } from "../services/api-tokens";
import { OAuthService } from "../services/oauth";
import type { Runtime } from "../runtime";
import {
    handleAuthorizationServerMetadata,
    handleOAuthAuthorize,
    handleOAuthRegister,
    handleOAuthRevoke,
    handleOAuthToken,
    handleProtectedResourceMetadata,
} from "../mcp/oauth-routes";

const BASE = "https://impila.example.com";
const REDIRECT = "http://127.0.0.1:7777/callback";
const dirs: string[] = [];
const databases: Database[] = [];

afterEach(() => {
    for (const db of databases.splice(0)) {
        db.close();
    }
    for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function setupRuntime() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-oauth-route-test-"));
    dirs.push(dir);
    const db = new Database(dir);
    db.open();
    databases.push(db);
    const tokenRepo = new ApiTokenRepository(db);
    const userRepo = new UserRepository(db);
    const user = userRepo.create("alice", "hash");
    const service = new OAuthService(
        new OAuthClientRepository(db),
        new OAuthAuthorizationCodeRepository(db),
        new OAuthRefreshTokenRepository(db),
        tokenRepo,
        userRepo,
    );
    const apiTokens = new ApiTokenService(tokenRepo, userRepo);
    const runtime = {
        config: { publicUrl: BASE, port: 5001 },
        oauth: service,
        apiTokens,
    } as unknown as Runtime;
    return { runtime, service, apiTokens, user };
}

function req(url: string, init: RequestInit = {}): Request {
    return new Request(url, init);
}

function register(runtime: Runtime, ip = "1.2.3.4", body: Record<string, unknown> = {}) {
    return handleOAuthRegister(
        req(BASE + "/oauth/register", {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": ip },
            body: JSON.stringify({
                client_name: "Route Client",
                redirect_uris: [REDIRECT],
                token_endpoint_auth_method: "none",
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                ...body,
            }),
        }),
        { runtime },
    );
}

function pkce() {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    return { verifier, challenge };
}

describe("OAuth metadata routes", () => {
    it("serves protected resource and authorization server metadata", async () => {
        const { runtime } = setupRuntime();
        const resource = await handleProtectedResourceMetadata(req(BASE + "/.well-known/oauth-protected-resource"), { runtime });
        expect(resource.status).toBe(200);
        expect(await resource.json()).toMatchObject({
            resource: BASE + "/mcp",
            authorization_servers: [BASE],
        });
        const as = await handleAuthorizationServerMetadata(req(BASE + "/.well-known/oauth-authorization-server"), { runtime });
        expect(as.status).toBe(200);
        expect(await as.json()).toMatchObject({
            issuer: BASE,
            authorization_endpoint: BASE + "/oauth/authorize",
            token_endpoint: BASE + "/oauth/token",
            registration_endpoint: BASE + "/oauth/register",
            revocation_endpoint: BASE + "/oauth/revoke",
        });
    });

    it("rejects unsupported methods and missing runtime", async () => {
        const { runtime } = setupRuntime();
        const wrong = await handleProtectedResourceMetadata(req(BASE + "/.well-known/oauth-protected-resource", { method: "POST" }), {
            runtime,
        });
        expect(wrong.status).toBe(405);
        expect(wrong.headers.get("allow")).toBe("GET");
        const noRuntime = await handleProtectedResourceMetadata(req(BASE + "/.well-known/oauth-protected-resource"), {});
        expect(noRuntime.status).toBe(503);
    });
});

describe("OAuth registration endpoint", () => {
    it("registers a client and rejects bad origin/metadata", async () => {
        const { runtime } = setupRuntime();
        const created = await register(runtime);
        expect(created.status).toBe(201);
        const body = (await created.json()) as Record<string, unknown>;
        expect(body.client_id).toMatch(/^imp_client_/);
        expect(body.redirect_uris).toEqual([REDIRECT]);

        const badOrigin = await handleOAuthRegister(
            req(BASE + "/oauth/register", {
                method: "POST",
                headers: { "content-type": "application/json", host: "impila.example.com", origin: "https://evil.example" },
                body: JSON.stringify({ redirect_uris: [REDIRECT] }),
            }),
            { runtime },
        );
        expect(badOrigin.status).toBe(403);

        const invalid = await register(runtime, "1.2.3.5", { redirect_uris: ["http://evil.example/cb"] });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({ error: "invalid_redirect_uri" });

        const wrongMethod = await handleOAuthRegister(req(BASE + "/oauth/register"), { runtime });
        expect(wrongMethod.status).toBe(405);
    });
});

describe("OAuth authorization endpoint", () => {
    it("redirects valid requests to the consent page and errors safely", async () => {
        const { runtime, service } = setupRuntime();
        const client = service.registerClient({ redirect_uris: [REDIRECT] }, "10.0.0.1");
        const { challenge } = pkce();
        const params = new URLSearchParams({
            client_id: client.clientId,
            redirect_uri: REDIRECT,
            response_type: "code",
            scope: "read",
            state: "s1",
            code_challenge: challenge,
            code_challenge_method: "S256",
            resource: BASE + "/mcp",
        });
        const ok = await handleOAuthAuthorize(req(BASE + "/oauth/authorize?" + params.toString()), { runtime });
        expect(ok.status).toBe(302);
        expect(ok.headers.get("location")).toBe(BASE + "/oauth/consent?" + params.toString());

        const unknownClient = await handleOAuthAuthorize(
            req(BASE + "/oauth/authorize?" + new URLSearchParams({ ...Object.fromEntries(params), client_id: "nope" }).toString()),
            { runtime },
        );
        expect(unknownClient.status).toBe(400);
        expect(await unknownClient.json()).toMatchObject({ error: "invalid_request" });

        const badType = await handleOAuthAuthorize(
            req(BASE + "/oauth/authorize?" + new URLSearchParams({ ...Object.fromEntries(params), response_type: "token" }).toString()),
            { runtime },
        );
        expect(badType.status).toBe(302);
        const location = new URL(badType.headers.get("location") as string);
        expect(location.origin + location.pathname).toBe(REDIRECT);
        expect(location.searchParams.get("error")).toBe("unsupported_response_type");
        expect(location.searchParams.get("state")).toBe("s1");
        expect(location.searchParams.get("iss")).toBe(BASE);
    });
});

describe("OAuth token and revocation endpoints", () => {
    it("runs the full authorization code and refresh flow over HTTP", async () => {
        const { runtime, service, apiTokens, user } = setupRuntime();
        const client = service.registerClient({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" }, "10.0.0.2");
        const { verifier, challenge } = pkce();
        const decision = service.decideConsent(
            {
                client_id: client.clientId,
                redirect_uri: REDIRECT,
                response_type: "code",
                scope: "read write",
                state: "s2",
                code_challenge: challenge,
                code_challenge_method: "S256",
                resource: BASE + "/mcp",
            },
            true,
            user.id,
            BASE,
        );
        const code = new URL(decision.redirectUrl).searchParams.get("code") as string;
        const form = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: REDIRECT,
            client_id: client.clientId,
            client_secret: client.clientSecret as string,
            code_verifier: verifier,
        });
        const tokenRes = await handleOAuthToken(
            req(BASE + "/oauth/token", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "10.0.0.2" },
                body: form.toString(),
            }),
            { runtime },
        );
        expect(tokenRes.status).toBe(200);
        expect(tokenRes.headers.get("cache-control")).toBe("no-store");
        const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
        expect(tokens.scope).toBe("read write");
        expect(await apiTokens.authenticate(tokens.access_token, BASE + "/mcp")).not.toBeNull();

        const refresh = await handleOAuthToken(
            req(BASE + "/oauth/token", {
                method: "POST",
                headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.2" },
                body: JSON.stringify({
                    grant_type: "refresh_token",
                    refresh_token: tokens.refresh_token,
                    client_id: client.clientId,
                    client_secret: client.clientSecret as string,
                    scope: "read",
                }),
            }),
            { runtime },
        );
        expect(refresh.status).toBe(200);
        expect(((await refresh.json()) as { scope: string }).scope).toBe("read");

        const revokeRes = await handleOAuthRevoke(
            req(BASE + "/oauth/revoke", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "10.0.0.2" },
                body: new URLSearchParams({
                    token: tokens.access_token,
                    client_id: client.clientId,
                    client_secret: client.clientSecret as string,
                }).toString(),
            }),
            { runtime },
        );
        expect(revokeRes.status).toBe(200);
        expect(await apiTokens.authenticate(tokens.access_token, BASE + "/mcp")).toBeNull();
        // Unknown tokens are still a 200 per RFC 7009.
        const unknown = await handleOAuthRevoke(
            req(BASE + "/oauth/revoke", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    token: "unknown",
                    client_id: client.clientId,
                    client_secret: client.clientSecret as string,
                }).toString(),
            }),
            { runtime },
        );
        expect(unknown.status).toBe(200);
    });

    it("reports invalid_client, invalid_grant and unsupported_grant_type as OAuth errors", async () => {
        const { runtime, service, user } = setupRuntime();
        const client = service.registerClient({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }, "10.0.0.3");
        const wrong = await handleOAuthToken(
            req(BASE + "/oauth/token", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "10.0.0.3" },
                body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: "nope",
                    client_id: client.clientId,
                }).toString(),
            }),
            { runtime },
        );
        expect(wrong.status).toBe(400);
        expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });

        const unsupported = await handleOAuthToken(
            req(BASE + "/oauth/token", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ grant_type: "client_credentials", client_id: client.clientId }).toString(),
            }),
            { runtime },
        );
        expect(unsupported.status).toBe(400);
        expect(await unsupported.json()).toMatchObject({ error: "unsupported_grant_type" });

        const { challenge } = pkce();
        const decision = service.decideConsent(
            {
                client_id: client.clientId,
                redirect_uri: REDIRECT,
                response_type: "code",
                scope: "read",
                code_challenge: challenge,
                code_challenge_method: "S256",
            },
            true,
            user.id,
            BASE,
        );
        const code = new URL(decision.redirectUrl).searchParams.get("code") as string;
        const badSecret = await handleOAuthToken(
            req(BASE + "/oauth/token", {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    grant_type: "authorization_code",
                    code,
                    redirect_uri: REDIRECT,
                    client_id: client.clientId,
                    client_secret: "unexpected",
                    code_verifier: "a".repeat(43),
                }).toString(),
            }),
            { runtime },
        );
        expect(badSecret.status).toBe(401);
        expect(badSecret.headers.get("www-authenticate")).toContain("Basic");
        expect(await badSecret.json()).toMatchObject({ error: "invalid_client" });
    });
});
