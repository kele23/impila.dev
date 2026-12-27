import type { DemoAction, DemoActionResponse, DemoState, McpRequest, McpResponse } from "../../shared/demo";

const SESSION_KEY = "impila.demo.session.v1";
const SESSION_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export class DemoApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "DemoApiError";
    this.status = status;
  }
}

function getSessionId(): string {
  const existing = window.localStorage.getItem(SESSION_KEY);
  if (existing && SESSION_PATTERN.test(existing)) return existing;
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  window.localStorage.setItem(SESSION_KEY, id);
  return id;
}

function errorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = (body as { error?: unknown }).error;
    if (typeof message === "string" && message.trim()) return message;
  }
  return `Demo request failed (${status}).`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      cache: "no-store",
      headers: { accept: "application/json", "content-type": "application/json" },
    });
  } catch {
    throw new DemoApiError("Can’t reach the demo backend. Run the site through the Cloudflare Worker (pnpm preview or pnpm dev).", 0);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const body: unknown = contentType.includes("application/json")
    ? await response.json().catch(() => null)
    : null;
  if (!response.ok) throw new DemoApiError(errorMessage(body, response.status), response.status);
  if (body === null) throw new DemoApiError("The demo backend returned an invalid response.", response.status);
  return body as T;
}

export const demoApi = {
  state(): Promise<DemoState> {
    return request<DemoState>(`/api/demo/${getSessionId()}`);
  },
  action(action: DemoAction): Promise<DemoActionResponse> {
    return request<DemoActionResponse>(`/api/demo/${getSessionId()}/actions`, {
      method: "POST",
      body: JSON.stringify(action),
    });
  },
  mcp(payload: McpRequest): Promise<McpResponse> {
    return request<McpResponse>(`/api/demo/${getSessionId()}/mcp`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
};
