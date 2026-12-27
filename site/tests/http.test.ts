import { describe, expect, it } from "vitest";
import type {
  DemoActionResponse,
  DemoState,
  McpResponse,
} from "../shared/demo";
import worker, { DemoSession } from "../worker/index";
import type { Env } from "../worker/index";

const SID = "session-abcdef-01";
const OTHER_SID = "session-other-02";

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.values.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async deleteAll(): Promise<void> {
    this.values.clear();
    this.alarm = null;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarm = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
  }
}

interface SessionHandle {
  session: DemoSession;
  storage: MemoryStorage;
}

function createTestEnv() {
  const sessions = new Map<string, SessionHandle>();
  const counters = { idFromName: 0, get: 0 };

  const env = {
    ASSETS: {
      async fetch(_request: Request): Promise<Response> {
        return new Response("<!doctype html><title>impila</title>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=600",
            "X-Frame-Options": "SAMEORIGIN",
          },
        });
      },
    },
    DEMO_SESSION: {
      idFromName(name: string): DurableObjectId {
        counters.idFromName += 1;
        return name as unknown as DurableObjectId;
      },
      get(id: DurableObjectId): DurableObjectStub {
        counters.get += 1;
        const name = id as unknown as string;
        let handle = sessions.get(name);
        if (!handle) {
          const storage = new MemoryStorage();
          const ctx = { storage } as unknown as DurableObjectState;
          handle = { session: new DemoSession(ctx, {}), storage };
          sessions.set(name, handle);
        }
        const active = handle;
        return {
          fetch: (request: Request) => active.session.fetch(request),
        } as unknown as DurableObjectStub;
      },
    },
  };

  return { env: env as unknown as Env, sessions, counters };
}

function apiRequest(path: string, init?: RequestInit): Request {
  return new Request("https://demo.example" + path, init);
}

function postJson(path: string, body: unknown): Request {
  return apiRequest(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

const SECURITY_HEADERS = [
  "strict-transport-security",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "x-frame-options",
];

describe("Worker HTTP API", () => {
  it("serves /api/health with JSON caching and security headers", async () => {
    const { env, counters } = createTestEnv();
    const response = await worker.fetch(apiRequest("/api/health"), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      service: "impila-demo",
      simulated: true,
    });
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    for (const name of SECURITY_HEADERS) {
      expect(response.headers.get(name), name).toBeTruthy();
    }
    expect(counters.idFromName).toBe(0);
  });

  it("adds security headers to static assets without touching their caching", async () => {
    const { env, counters } = createTestEnv();
    const response = await worker.fetch(apiRequest("/"), env);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("impila");
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=600");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    for (const name of SECURITY_HEADERS) {
      expect(response.headers.get(name), name).toBeTruthy();
    }
    expect(counters.idFromName).toBe(0);

    // Only the /api prefix is treated as the API, not paths that merely start with it.
    const similar = await worker.fetch(apiRequest("/apiary"), env);
    expect(similar.status).toBe(200);
    expect(similar.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("redirects www requests to the apex domain preserving path and query", async () => {
    const { env, counters } = createTestEnv();
    const response = await worker.fetch(
      new Request("https://www.impila.dev/demo/?tab=mcp"),
      env,
    );

    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://impila.dev/demo/?tab=mcp");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(counters.idFromName).toBe(0);

    const apex = await worker.fetch(apiRequest("/"), env);
    expect(apex.status).toBe(200);
    expect(apex.headers.get("location")).toBeNull();
  });

  it("seeds a session, persists mutations and runs MCP through the Durable Object", async () => {
    const { env, sessions } = createTestEnv();

    const first = await worker.fetch(apiRequest(`/api/demo/${SID}`), env);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const initial = await readJson<DemoState>(first);
    expect(initial.demo.sessionId).toBe(SID);
    expect(initial.summary.cpuPercent).toBe(7.7);
    expect(initial.summary.memoryUsedMiB).toBe(1331);

    const handle = sessions.get(SID);
    expect(handle).toBeDefined();
    if (!handle) throw new Error("Session was not created");
    expect(handle.storage.values.has("state")).toBe(true);
    expect(handle.storage.alarm).not.toBeNull();
    const alarmDelay = (handle.storage.alarm ?? 0) - Date.now();
    expect(alarmDelay).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(alarmDelay).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);

    const action = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "stack.start", stack: "immich" }),
      env,
    );
    expect(action.status).toBe(200);
    expect(action.headers.get("cache-control")).toBe("no-store");
    const actionBody = await readJson<DemoActionResponse>(action);
    expect(actionBody.message).toBe("Started stack immich");
    expect(actionBody.state.summary.cpuPercent).toBe(11.9);
    expect(actionBody.state.summary.memoryUsedMiB).toBe(2531);
    expect(actionBody.state.demo.createdAt).toBe(initial.demo.createdAt);

    const second = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${SID}`), env),
    );
    expect(second.summary.cpuPercent).toBe(11.9);
    expect(second.demo.createdAt).toBe(initial.demo.createdAt);
    expect(second.activity[0]?.message).toBe("Started stack immich");

    const mcp = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, {
        tool: "stack_restart",
        scope: "admin",
        stack: "immich",
      }),
      env,
    );
    expect(mcp.status).toBe(200);
    const mcpBody = await readJson<McpResponse>(mcp);
    expect(mcpBody.ok).toBe(true);
    expect(mcpBody.result).toMatchObject({
      node: "home-hub",
      stack: "immich",
      status: "active",
      message: "Restarted stack immich.",
    });
    expect(mcpBody.state.activity[0]).toMatchObject({
      kind: "mcp",
      message: "MCP stack_restart · immich",
    });
    expect(mcpBody.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      node: null,
      scope: "admin",
      status: "ok",
    });

    const afterMcp = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${SID}`), env),
    );
    expect(afterMcp.mcpAudit).toHaveLength(3);

    const other = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${OTHER_SID}`), env),
    );
    expect(other.demo.sessionId).toBe(OTHER_SID);
    expect(other.summary.cpuPercent).toBe(7.7);
    expect(other.activity[0]?.message).toBe("Ping media-node · 14 ms over encrypted tunnel");
    expect(sessions.size).toBe(2);
  });

  it("rejects invalid sids before resolving a Durable Object", async () => {
    const { env, counters } = createTestEnv();

    const short = await worker.fetch(apiRequest("/api/demo/short"), env);
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "Invalid session id" });

    const badChars = await worker.fetch(apiRequest("/api/demo/bad.session"), env);
    expect(badChars.status).toBe(400);
    expect(await badChars.json()).toEqual({ error: "Invalid session id" });

    const encodedSpace = await worker.fetch(apiRequest("/api/demo/bad%20session"), env);
    expect(encodedSpace.status).toBe(400);

    const tooLong = await worker.fetch(apiRequest(`/api/demo/${"x".repeat(65)}`), env);
    expect(tooLong.status).toBe(400);

    const actions = await worker.fetch(
      postJson("/api/demo/short/actions", { type: "demo.reset" }),
      env,
    );
    expect(actions.status).toBe(400);

    expect(counters.idFromName).toBe(0);
    expect(counters.get).toBe(0);
  });

  it("returns 405 for wrong methods and 404 for unknown API routes", async () => {
    const { env, counters } = createTestEnv();

    const statePost = await worker.fetch(postJson(`/api/demo/${SID}`, {}), env);
    expect(statePost.status).toBe(405);
    expect(statePost.headers.get("allow")).toBe("GET");
    expect(await statePost.json()).toEqual({ error: "Method not allowed" });

    const actionsGet = await worker.fetch(apiRequest(`/api/demo/${SID}/actions`), env);
    expect(actionsGet.status).toBe(405);
    expect(actionsGet.headers.get("allow")).toBe("POST");

    const mcpGet = await worker.fetch(apiRequest(`/api/demo/${SID}/mcp`), env);
    expect(mcpGet.status).toBe(405);

    const healthPost = await worker.fetch(postJson("/api/health", {}), env);
    expect(healthPost.status).toBe(405);
    expect(healthPost.headers.get("allow")).toBe("GET");

    const unknown = await worker.fetch(apiRequest("/api/nope"), env);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "Not found" });
    expect(unknown.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const trailing = await worker.fetch(apiRequest(`/api/demo/${SID}/`), env);
    expect(trailing.status).toBe(404);

    expect(counters.idFromName).toBe(0);
  });

  it("maps action and MCP validation errors to the documented HTTP statuses", async () => {
    const { env } = createTestEnv();

    const malformed = await worker.fetch(
      apiRequest(`/api/demo/${SID}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      }),
      env,
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "Invalid JSON body" });

    const unknownAction = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "stack.explode", stack: "media" }),
      env,
    );
    expect(unknownAction.status).toBe(400);
    expect((await readJson<{ error: string }>(unknownAction)).error).toBe(
      "Unknown action: stack.explode",
    );

    const missingStackField = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "stack.start" }),
      env,
    );
    expect(missingStackField.status).toBe(400);

    const unknownStack = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "stack.start", stack: "ghost" }),
      env,
    );
    expect(unknownStack.status).toBe(404);
    expect(await unknownStack.json()).toEqual({ error: "Unknown stack: ghost" });

    const unknownPeer = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "peer.ping", peer: "ghost" }),
      env,
    );
    expect(unknownPeer.status).toBe(404);
    expect(await unknownPeer.json()).toEqual({ error: "Unknown peer: ghost" });

    const badTool = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, { tool: "stack_delete", scope: "read" }),
      env,
    );
    expect(badTool.status).toBe(400);

    const badScope = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, { tool: "nodes_list", scope: "write" }),
      env,
    );
    expect(badScope.status).toBe(400);

    const malformedMcp = await worker.fetch(
      apiRequest(`/api/demo/${SID}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not-json",
      }),
      env,
    );
    expect(malformedMcp.status).toBe(400);

    const toolFailure = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, { tool: "stack_logs", scope: "read", stack: "ghost" }),
      env,
    );
    expect(toolFailure.status).toBe(200);
    const toolFailureBody = await readJson<McpResponse>(toolFailure);
    expect(toolFailureBody.ok).toBe(false);
    expect(toolFailureBody.error).toBe("Unknown stack: ghost");
    expect(toolFailureBody.state.mcpAudit[0]).toMatchObject({
      tool: "stack_logs",
      status: "error",
    });

    const unknownNode = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, { tool: "stack_list", scope: "read", node: "ghost" }),
      env,
    );
    expect(unknownNode.status).toBe(200);
    const unknownNodeBody = await readJson<McpResponse>(unknownNode);
    expect(unknownNodeBody.ok).toBe(false);
    expect(unknownNodeBody.node).toBe("ghost");
    expect(unknownNodeBody.error).toBe("Unknown node: ghost");

    // Stack restart via a read-only peer must also be a 200 with ok:false.
    const deniedPeer = await worker.fetch(
      postJson(`/api/demo/${SID}/mcp`, {
        tool: "stack_restart",
        scope: "admin",
        stack: "immich",
        node: "edge-node",
      }),
      env,
    );
    expect(deniedPeer.status).toBe(200);
    const deniedPeerBody = await readJson<McpResponse>(deniedPeer);
    expect(deniedPeerBody.ok).toBe(false);
    expect(deniedPeerBody.error).toBe("Peer edge-node only grants read access.");
  });

  it("serializes concurrent actions without losing updates", async () => {
    const { env } = createTestEnv();
    const initial = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${SID}`), env),
    );
    expect(initial.activity).toHaveLength(5);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        worker.fetch(
          postJson(`/api/demo/${SID}/actions`, { type: "peer.ping", peer: "edge-node" }),
          env,
        ),
      ),
    );
    for (const response of responses) {
      expect(response.status).toBe(200);
      const body = await readJson<DemoActionResponse>(response);
      const latency = body.state.peers.find((peer) => peer.name === "edge-node")?.latencyMs;
      expect(latency).toBeGreaterThanOrEqual(8);
      expect(latency).toBeLessThanOrEqual(42);
    }

    const finalState = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${SID}`), env),
    );
    const pings = finalState.activity.filter((entry) =>
      entry.message.startsWith("Ping edge-node"),
    );
    expect(pings).toHaveLength(6);
    expect(finalState.activity).toHaveLength(11);
  });

  it("alarm() clears persisted state so the next access seeds a fresh session", async () => {
    const { env, sessions } = createTestEnv();

    const stopped = await worker.fetch(
      postJson(`/api/demo/${SID}/actions`, { type: "stack.stop", stack: "media" }),
      env,
    );
    expect(stopped.status).toBe(200);
    const reset = await readJson<DemoActionResponse>(
      await worker.fetch(postJson(`/api/demo/${SID}/actions`, { type: "demo.reset" }), env),
    );
    expect(reset.state.demo.resets).toBe(1);

    const handle = sessions.get(SID);
    expect(handle).toBeDefined();
    if (!handle) throw new Error("Session was not created");
    expect(handle.storage.values.has("state")).toBe(true);

    await handle.session.alarm();
    expect(handle.storage.values.size).toBe(0);

    const reseeded = await readJson<DemoState>(
      await worker.fetch(apiRequest(`/api/demo/${SID}`), env),
    );
    expect(reseeded.demo.sessionId).toBe(SID);
    expect(reseeded.demo.resets).toBe(0);
    expect(reseeded.activity).toHaveLength(5);
    expect(reseeded.summary.stacksActive).toBe(3);
    expect(handle.storage.values.has("state")).toBe(true);
  });
});
