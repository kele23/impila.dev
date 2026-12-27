import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { McpRateLimits } from "../mcp/rate-limit";
import { handleMcpRequest } from "../mcp/handler";
import mcpRoute from "./mcp";

const INITIALIZE = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
    },
};

interface FakeOptions {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
}

function request(options: FakeOptions = {}): Request {
    const headers = new Headers({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...options.headers,
    });
    if (options.token) {
        headers.set("authorization", "Bearer " + options.token);
    }
    const method = options.method ?? "POST";
    return new Request("http://localhost:5001/mcp", {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(options.body ?? INITIALIZE) : undefined,
    });
}

function fakeRuntime(
    authenticate = vi.fn(async (token: string) => {
        if (token === "valid-read") {
            return { tokenId: 1, userId: 7, username: "alice", role: "admin", scopes: ["read"] as const };
        }
        if (token === "valid-write") {
            return { tokenId: 2, userId: 7, username: "alice", role: "admin", scopes: ["read", "write"] as const };
        }
        return null;
    }),
) {
    return {
        runtime: {
            packageVersion: "1.5.0",
            apiTokens: { authenticate },
            mcpAudit: { record: vi.fn() },
            stackService: {},
            fileService: {},
            terminalService: { getTerminal: vi.fn() },
            sendStackList: vi.fn(async () => undefined),
        } as unknown as Runtime,
        authenticate,
    };
}

beforeEach(() => {
    vi.stubEnv("UPTIME_KUMA_WS_ORIGIN_CHECK", "");
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("MCP HTTP endpoint", () => {
    it("handles OPTIONS/GET/DELETE without touching auth", async () => {
        const { authenticate } = fakeRuntime();
        const options = { method: "OPTIONS" };
        const optionsResponse = await mcpRoute.fetch(request(options));
        expect(optionsResponse.status).toBe(204);
        expect(optionsResponse.headers.get("allow")).toBe("POST, OPTIONS");

        const getResponse = await mcpRoute.fetch(request({ method: "GET" }));
        expect(getResponse.status).toBe(405);
        expect(getResponse.headers.get("allow")).toBe("POST, OPTIONS");
        expect(await getResponse.json()).toEqual({ error: "Method not allowed" });

        const deleteResponse = await mcpRoute.fetch(request({ method: "DELETE" }));
        expect(deleteResponse.status).toBe(405);
        expect(deleteResponse.headers.get("allow")).toBe("POST, OPTIONS");
        expect(authenticate).not.toHaveBeenCalled();
    });

    it("rejects cross-host origins through the Nitro route handler", async () => {
        const response = await mcpRoute.fetch(
            request({
                headers: { host: "localhost:5001", origin: "http://evil.example" },
            }),
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "Origin not allowed" });
    });

    it("requires a valid bearer token before starting the MCP transport", async () => {
        const { runtime, authenticate } = fakeRuntime();
        const rateLimits = new McpRateLimits();
        const challenge = 'Bearer resource_metadata="http://localhost:5001/.well-known/oauth-protected-resource"';
        const missing = await handleMcpRequest(request(), { runtime, rateLimits });
        expect(missing.status).toBe(401);
        expect(missing.headers.get("www-authenticate")).toBe(challenge);
        expect(missing.headers.get("content-type")).toContain("application/json");
        expect(await missing.json()).toEqual({ error: "Unauthorized" });
        expect(authenticate).not.toHaveBeenCalled();

        const invalid = await handleMcpRequest(request({ token: "imp_invalid" }), { runtime, rateLimits });
        expect(invalid.status).toBe(401);
        expect(invalid.headers.get("www-authenticate")).toBe(challenge);
        expect(authenticate).toHaveBeenCalledWith("imp_invalid", "http://localhost:5001/mcp");

        const wrongScheme = await handleMcpRequest(
            new Request("http://localhost:5001/mcp", {
                method: "POST",
                headers: { authorization: "Basic abc", accept: "application/json, text/event-stream" },
                body: JSON.stringify(INITIALIZE),
            }),
            { runtime, rateLimits },
        );
        expect(wrongScheme.status).toBe(401);
    });

    it("allows matching and missing origins with a valid token", async () => {
        const { runtime } = fakeRuntime();
        const rateLimits = new McpRateLimits();
        const matching = await handleMcpRequest(
            request({
                token: "valid-read",
                headers: { host: "localhost:5001", origin: "http://localhost:5001" },
            }),
            { runtime, rateLimits },
        );
        expect(matching.status).toBe(200);

        const missing = await handleMcpRequest(request({ token: "valid-read" }), { runtime, rateLimits });
        expect(missing.status).toBe(200);
    });

    it("lists only the tools allowed by the token scopes", async () => {
        const { runtime } = fakeRuntime();
        const rateLimits = new McpRateLimits();
        const init = await handleMcpRequest(request({ token: "valid-write" }), { runtime, rateLimits });
        expect(init.status).toBe(200);
        const initBody = (await init.json()) as { result?: { serverInfo?: { name?: string } } };
        expect(initBody.result?.serverInfo?.name).toBe("impila");

        const list = await handleMcpRequest(
            request({ token: "valid-write", body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } }),
            { runtime, rateLimits },
        );
        expect(list.status).toBe(200);
        const listBody = (await list.json()) as { result?: { tools?: Array<{ name: string }> } };
        const names = (listBody.result?.tools ?? []).map((tool) => tool.name);
        expect(names).toContain("stack_get");
        expect(names).toContain("file_write");
        expect(names).not.toContain("stack_delete");
        expect(names).not.toContain("stack_exec");
    });

    it("rate-limits authentication failures per IP with Retry-After", async () => {
        const { runtime } = fakeRuntime(vi.fn(async () => null));
        const rateLimits = new McpRateLimits({ authFailureMaxPerMinute: 2, tokenMaxPerMinute: 120 });
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++) {
            const response = await handleMcpRequest(request({ token: "imp_nope" }), { runtime, rateLimits });
            statuses.push(response.status);
            if (response.status === 429) {
                expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
                expect(await response.json()).toEqual({ error: "Too many requests" });
            }
        }
        expect(statuses).toEqual([401, 401, 429]);
    });

    it("rate-limits authenticated requests per token", async () => {
        const { runtime } = fakeRuntime();
        const rateLimits = new McpRateLimits({ tokenMaxPerMinute: 1, authFailureMaxPerMinute: 20 });
        const first = await handleMcpRequest(request({ token: "valid-read" }), { runtime, rateLimits });
        expect(first.status).toBe(200);
        const second = await handleMcpRequest(
            request({ token: "valid-read", body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } }),
            { runtime, rateLimits },
        );
        expect(second.status).toBe(429);
        expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    });

    it("returns a generic 500 without leaking internal error details", async () => {
        const { runtime } = fakeRuntime(
            vi.fn(async () => {
                throw new Error("super secret database path");
            }),
        );
        const rateLimits = new McpRateLimits();
        const response = await handleMcpRequest(request({ token: "valid-read" }), { runtime, rateLimits });
        expect(response.status).toBe(500);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({ error: "Internal server error" });
        expect(text).not.toContain("secret");
        expect(text).not.toContain("at ");
    });
});
