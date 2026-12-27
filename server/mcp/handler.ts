import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { log } from "../log";
import { getRuntime } from "../runtime-singleton";
import type { Runtime } from "../runtime";
import { checkOrigin, getUpgradeRequestIP } from "../ws/origin";
import { defaultMcpRateLimits, type McpRateLimits } from "./rate-limit";
import { buildMcpServer } from "./tools";
import { canonicalMcpResource, resolvePublicBase } from "../services/oauth";

export interface McpHandlerOptions {
    runtime?: Runtime;
    rateLimits?: McpRateLimits;
    now?: () => number;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
}

function unauthorized(resourceMetadataUrl?: string): Response {
    const challenge = resourceMetadataUrl ? 'Bearer resource_metadata="' + resourceMetadataUrl + '"' : "Bearer";
    return jsonResponse({ error: "Unauthorized" }, 401, { "WWW-Authenticate": challenge });
}

function rateLimited(retryAfterSeconds: number): Response {
    return jsonResponse({ error: "Too many requests" }, 429, { "Retry-After": String(retryAfterSeconds) });
}

function extractBearerToken(request: Request): string | null {
    const header = request.headers.get("authorization");
    if (!header) {
        return null;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : null;
}

async function resolveClientIp(runtime: Runtime, request: Request): Promise<string> {
    let trustProxy = false;
    try {
        const settings = (runtime as unknown as { settings?: { get?: (key: string) => Promise<unknown> } }).settings;
        trustProxy = (await settings?.get?.("trustProxy")) === true;
    } catch {
        trustProxy = false;
    }
    if (trustProxy) {
        return getUpgradeRequestIP(request) || "unknown";
    }
    const direct = (request as Request & { ip?: unknown }).ip;
    if (typeof direct === "string" && direct.length > 0) {
        return direct.replace(/^::ffff:/, "");
    }
    return "unknown";
}

export async function handleMcpRequest(request: Request, options: McpHandlerOptions = {}): Promise<Response> {
    try {
        const origin = checkOrigin(request, { logMissingOrigin: false });
        if (!origin.ok) {
            return jsonResponse({ error: "Origin not allowed" }, origin.status ?? 403);
        }

        const method = request.method.toUpperCase();
        if (method === "OPTIONS") {
            return new Response(null, { status: 204, headers: { Allow: "POST, OPTIONS" } });
        }
        if (method !== "POST") {
            return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST, OPTIONS" });
        }

        const runtime = options.runtime ?? getRuntime();
        if (!runtime) {
            return jsonResponse({ error: "Server not ready" }, 503);
        }

        let publicBase: string;
        try {
            publicBase = resolvePublicBase(request, runtime.config);
        } catch (error) {
            log.error("mcp", "Invalid public URL configuration: " + (error instanceof Error ? error.message : String(error)));
            return jsonResponse({ error: "Server misconfigured" }, 500);
        }
        const resource = canonicalMcpResource(publicBase);
        const resourceMetadataUrl = publicBase + "/.well-known/oauth-protected-resource";

        const rateLimits = options.rateLimits ?? defaultMcpRateLimits;
        const now = options.now ?? (() => Date.now());
        const ip = await resolveClientIp(runtime, request);

        const ipBlocked = rateLimits.authFailures.blocked(ip, now());
        if (!ipBlocked.allowed) {
            return rateLimited(ipBlocked.retryAfterSeconds);
        }

        const bearer = extractBearerToken(request);
        const principal = bearer ? await runtime.apiTokens.authenticate(bearer, resource) : null;
        if (!principal) {
            const failure = rateLimits.authFailures.hit(ip, now());
            if (!failure.allowed) {
                return rateLimited(failure.retryAfterSeconds);
            }
            return unauthorized(resourceMetadataUrl);
        }

        const tokenLimit = rateLimits.token.hit("token:" + principal.tokenId, now());
        if (!tokenLimit.allowed) {
            return rateLimited(tokenLimit.retryAfterSeconds);
        }

        const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        const server = buildMcpServer(runtime, principal);
        try {
            await server.connect(transport);
            return await transport.handleRequest(request);
        } finally {
            try {
                await server.close();
            } catch (error) {
                log.warn("mcp", "Failed to close MCP session: " + (error instanceof Error ? error.message : String(error)));
            }
        }
    } catch (error) {
        log.error("mcp", "Request failed: " + (error instanceof Error ? error.message : String(error)));
        return jsonResponse({ error: "Internal server error" }, 500);
    }
}
