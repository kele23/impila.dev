import { SESSION_ID_PATTERN } from "./demo-engine";
import { acceptsMarkdown, appendVary, markdownAssetPathForRoute } from "../shared/markdown";

export { DemoSession } from "./demo-session";

export interface Env {
  ASSETS: Fetcher;
  DEMO_SESSION: DurableObjectNamespace;
}

const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "X-Frame-Options": "DENY",
};

const APEX_HOST = "impila.dev";
const WWW_HOST = "www.impila.dev";

function withSecurityHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return headers;
}

function redirectToApex(url: URL): Response {
  url.protocol = "https:";
  url.hostname = APEX_HOST;
  url.port = "";
  return new Response(null, {
    status: 301,
    headers: withSecurityHeaders(new Headers({ Location: url.toString() })),
  });
}

function apiJson(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = withSecurityHeaders(new Headers(extraHeaders));
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function apiResponse(response: Response): Response {
  const headers = withSecurityHeaders(response.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function assetResponse(response: Response): Response {
  const headers = withSecurityHeaders(response.headers);
  const contentType = (headers.get("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) appendVary(headers, "Accept");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function markdownResponseFor(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!acceptsMarkdown(request.headers.get("accept"))) return null;
  const markdownPath = markdownAssetPathForRoute(url.pathname);
  if (!markdownPath) return null;
  const markdownUrl = new URL(url);
  markdownUrl.pathname = markdownPath;
  markdownUrl.search = "";
  markdownUrl.hash = "";
  let markdownAsset: Response;
  try {
    markdownAsset = await env.ASSETS.fetch(new Request(markdownUrl.toString(), { method: request.method }));
  } catch {
    return null;
  }
  if (markdownAsset.status !== 200) return null;
  const contentType = (markdownAsset.headers.get("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) return null;
  const headers = withSecurityHeaders(markdownAsset.headers);
  headers.set("Content-Type", "text/markdown; charset=utf-8");
  appendVary(headers, "Accept");
  return new Response(request.method === "HEAD" ? null : markdownAsset.body, {
    status: 200,
    statusText: markdownAsset.statusText,
    headers,
  });
}

function methodNotAllowed(allow: string): Response {
  return apiJson({ error: "Method not allowed" }, 405, { Allow: allow });
}

interface SessionRoute {
  sid: string;
  endpoint: "state" | "actions" | "mcp";
}

function matchSessionRoute(pathname: string): SessionRoute | null {
  const stateMatch = /^\/api\/demo\/([^/]+)$/.exec(pathname);
  if (stateMatch) return { sid: stateMatch[1], endpoint: "state" };
  const actionsMatch = /^\/api\/demo\/([^/]+)\/actions$/.exec(pathname);
  if (actionsMatch) return { sid: actionsMatch[1], endpoint: "actions" };
  const mcpMatch = /^\/api\/demo\/([^/]+)\/mcp$/.exec(pathname);
  if (mcpMatch) return { sid: mcpMatch[1], endpoint: "mcp" };
  return null;
}

async function forwardToSession(request: Request, env: Env, sid: string): Promise<Response> {
  try {
    const id = env.DEMO_SESSION.idFromName(sid);
    const stub = env.DEMO_SESSION.get(id);
    const response = await stub.fetch(request);
    return apiResponse(response);
  } catch (error) {
    console.error("Demo session request failed", error);
    return apiJson({ error: "Internal error" }, 500);
  }
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === "/api/health") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return apiJson({ ok: true, service: "impila-demo", simulated: true });
  }

  const route = matchSessionRoute(pathname);
  if (route) {
    if (!SESSION_ID_PATTERN.test(route.sid)) {
      return apiJson({ error: "Invalid session id" }, 400);
    }
    const expectedMethod = route.endpoint === "state" ? "GET" : "POST";
    if (request.method !== expectedMethod) {
      return methodNotAllowed(expectedMethod);
    }
    return forwardToSession(request, env, route.sid);
  }

  return apiJson({ error: "Not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === WWW_HOST) {
      return redirectToApex(url);
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }
    const markdown = await markdownResponseFor(request, env, url);
    if (markdown) return markdown;
    const response = await env.ASSETS.fetch(request);
    return assetResponse(response);
  },
} satisfies ExportedHandler<Env>;
