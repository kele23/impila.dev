import type { DemoState } from "../shared/demo";
import {
  DemoEngineError,
  SESSION_ID_PATTERN,
  applyAction,
  executeMcp,
  parseDemoAction,
  parseMcpRequest,
} from "./demo-engine";
import { createSeedState } from "./seed";

const STATE_KEY = "state";
const CLEANUP_DELAY_MS = 24 * 60 * 60 * 1000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** Durable Object that owns the persisted demo state for one session id. */
export class DemoSession {
  private readonly ctx: DurableObjectState;
  private queue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part.length > 0);
    const isDemoPath = parts[0] === "api" && parts[1] === "demo";
    const sid = isDemoPath ? parts[2] : undefined;

    if (!sid || !SESSION_ID_PATTERN.test(sid)) {
      return json({ error: "Invalid session id" }, 400);
    }

    const endpoint = parts.slice(3).join("/");
    if (endpoint !== "" && endpoint !== "actions" && endpoint !== "mcp") {
      return json({ error: "Not found" }, 404);
    }

    const expectedMethod = endpoint === "" ? "GET" : "POST";
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (method !== expectedMethod) {
      return json({ error: "Method not allowed" }, 405);
    }

    try {
      if (endpoint === "") {
        return await this.enqueue(async () => json(await this.readState(sid)));
      }
      if (endpoint === "actions") {
        return await this.enqueue(() => this.handleAction(sid, request));
      }
      return await this.enqueue(() => this.handleMcp(sid, request));
    } catch (error) {
      return this.errorResponse(error);
    }
  }

  private async handleAction(sid: string, request: Request): Promise<Response> {
    const action = parseDemoAction(await this.readJson(request));
    const state = await this.readState(sid);
    const response = applyAction(state, action);
    await this.writeState(response.state);
    return json(response);
  }

  private async handleMcp(sid: string, request: Request): Promise<Response> {
    const mcpRequest = parseMcpRequest(await this.readJson(request));
    const state = await this.readState(sid);
    const response = executeMcp(state, mcpRequest);
    await this.writeState(response.state);
    return json(response);
  }

  private async readJson(request: Request): Promise<unknown> {
    try {
      return await request.json();
    } catch {
      throw new DemoEngineError(400, "Invalid JSON body");
    }
  }

  private async readState(sid: string): Promise<DemoState> {
    const stored = await this.ctx.storage.get<DemoState>(STATE_KEY);
    if (stored !== undefined) return stored;

    const seeded = createSeedState(sid);
    await this.writeState(seeded);
    return seeded;
  }

  private async writeState(state: DemoState): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
    await this.ctx.storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  /** Serializes every mutation so concurrent requests cannot lose updates. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => task());
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private errorResponse(error: unknown): Response {
    if (error instanceof DemoEngineError) {
      return json({ error: error.message }, error.status);
    }
    console.error("Unhandled demo session error", error);
    return json({ error: "Internal error" }, 500);
  }
}
