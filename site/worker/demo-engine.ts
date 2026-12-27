import { DEMO_MAX_ACTIVITY, DEMO_MAX_AUDIT } from "../shared/demo";
import type {
  DemoAction,
  DemoActionResponse,
  DemoActivity,
  DemoPeer,
  DemoStack,
  DemoState,
  McpAuditEntry,
  McpAuditStatus,
  McpRequest,
  McpResponse,
  McpScope,
  McpToolName,
} from "../shared/demo";
import { computeSummary, createSeedState } from "./seed";

export { computeSummary } from "./seed";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const MCP_TOOLS: readonly McpToolName[] = [
  "nodes_list",
  "stack_list",
  "stack_logs",
  "stack_restart",
];
const MCP_SCOPES: readonly McpScope[] = ["read", "admin"];

export interface EngineOptions {
  now?: Date;
  random?: () => number;
}

export class DemoEngineError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DemoEngineError";
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMcpToolName(value: unknown): value is McpToolName {
  return typeof value === "string" && (MCP_TOOLS as readonly string[]).includes(value);
}

export function isMcpScope(value: unknown): value is McpScope {
  return typeof value === "string" && (MCP_SCOPES as readonly string[]).includes(value);
}

export function parseDemoAction(body: unknown): DemoAction {
  if (!isRecord(body) || typeof body.type !== "string") {
    throw new DemoEngineError(400, "Invalid action body: expected an object with a string type.");
  }

  switch (body.type) {
    case "stack.start":
    case "stack.stop":
    case "stack.restart": {
      if (typeof body.stack !== "string" || body.stack.length === 0) {
        throw new DemoEngineError(400, `Invalid action body: ${body.type} requires a stack name.`);
      }
      return { type: body.type, stack: body.stack };
    }
    case "peer.ping": {
      if (typeof body.peer !== "string" || body.peer.length === 0) {
        throw new DemoEngineError(400, "Invalid action body: peer.ping requires a peer name.");
      }
      return { type: "peer.ping", peer: body.peer };
    }
    case "demo.reset":
      return { type: "demo.reset" };
    default:
      throw new DemoEngineError(400, `Unknown action: ${body.type}`);
  }
}

export function parseMcpRequest(body: unknown): McpRequest {
  if (!isRecord(body)) {
    throw new DemoEngineError(400, "Invalid MCP request: expected a JSON object.");
  }
  if (!isMcpToolName(body.tool)) {
    throw new DemoEngineError(400, `Invalid MCP request: unknown tool ${JSON.stringify(body.tool)}.`);
  }
  if (!isMcpScope(body.scope)) {
    throw new DemoEngineError(400, 'Invalid MCP request: scope must be "read" or "admin".');
  }
  if (body.stack !== undefined && typeof body.stack !== "string") {
    throw new DemoEngineError(400, "Invalid MCP request: stack must be a string.");
  }
  if (body.node !== undefined && typeof body.node !== "string") {
    throw new DemoEngineError(400, "Invalid MCP request: node must be a string.");
  }

  const request: McpRequest = { tool: body.tool, scope: body.scope };
  if (body.stack !== undefined) request.stack = body.stack;
  if (body.node !== undefined) request.node = body.node;
  return request;
}

function randomInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function newId(): string {
  return crypto.randomUUID();
}

function findStack(state: DemoState, name: string): DemoStack {
  const stack = state.stacks.find((candidate) => candidate.name === name);
  if (!stack) throw new DemoEngineError(404, `Unknown stack: ${name}`);
  return stack;
}

function findPeer(state: DemoState, name: string): DemoPeer {
  const peer = state.peers.find((candidate) => candidate.name === name);
  if (!peer) throw new DemoEngineError(404, `Unknown peer: ${name}`);
  return peer;
}

function activateStack(stack: DemoStack, at: string): void {
  stack.status = "active";
  stack.updatedAt = at;
  for (const service of stack.services) {
    service.status = "running";
    service.cpuPercent = service.nominalCpuPercent;
    service.memoryMiB = service.nominalMemoryMiB;
  }
}

function deactivateStack(stack: DemoStack, at: string): void {
  stack.status = "exited";
  stack.updatedAt = at;
  for (const service of stack.services) {
    service.status = "exited";
    service.cpuPercent = 0;
    service.memoryMiB = 0;
  }
}

function addActivity(state: DemoState, entry: DemoActivity): void {
  state.activity = [entry, ...state.activity].slice(0, DEMO_MAX_ACTIVITY);
}

function addAudit(state: DemoState, entry: McpAuditEntry): void {
  state.mcpAudit = [entry, ...state.mcpAudit].slice(0, DEMO_MAX_AUDIT);
}

function finalize(state: DemoState): void {
  state.summary = computeSummary(state.stacks, state.peers);
}

export function applyAction(
  state: DemoState,
  action: DemoAction,
  options: EngineOptions = {},
): DemoActionResponse {
  const now = options.now ?? new Date();
  const rng = options.random ?? Math.random;
  const at = now.toISOString();
  const next = structuredClone(state);

  switch (action.type) {
    case "stack.start": {
      const stack = findStack(next, action.stack);
      if (stack.status === "active") {
        finalize(next);
        return {
          state: next,
          message: `Stack ${stack.name} is already active.`,
          tone: "info",
        };
      }
      activateStack(stack, at);
      addActivity(next, {
        id: newId(),
        at,
        kind: "stack",
        message: `Started stack ${stack.name}`,
        tone: "ok",
      });
      finalize(next);
      return { state: next, message: `Started stack ${stack.name}`, tone: "ok" };
    }
    case "stack.stop": {
      const stack = findStack(next, action.stack);
      if (stack.status === "exited") {
        finalize(next);
        return {
          state: next,
          message: `Stack ${stack.name} is already stopped.`,
          tone: "info",
        };
      }
      deactivateStack(stack, at);
      addActivity(next, {
        id: newId(),
        at,
        kind: "stack",
        message: `Stopped stack ${stack.name}`,
        tone: "warn",
      });
      finalize(next);
      return { state: next, message: `Stopped stack ${stack.name}`, tone: "warn" };
    }
    case "stack.restart": {
      const stack = findStack(next, action.stack);
      activateStack(stack, at);
      addActivity(next, {
        id: newId(),
        at,
        kind: "stack",
        message: `Restarted stack ${stack.name}`,
        tone: "ok",
      });
      finalize(next);
      return { state: next, message: `Restarted stack ${stack.name}`, tone: "ok" };
    }
    case "peer.ping": {
      const peer = findPeer(next, action.peer);
      const latencyMs = randomInt(rng, 8, 42);
      peer.status = "online";
      peer.latencyMs = latencyMs;
      peer.lastSeen = at;
      const message = `Ping ${peer.name} · ${latencyMs} ms over encrypted tunnel`;
      addActivity(next, {
        id: newId(),
        at,
        kind: "node",
        message,
        tone: "ok",
      });
      finalize(next);
      return { state: next, message, tone: "ok" };
    }
    case "demo.reset": {
      const fresh = createSeedState(next.demo.sessionId, now);
      fresh.demo.resets = state.demo.resets + 1;
      fresh.demo.createdAt = state.demo.createdAt;
      addActivity(fresh, {
        id: newId(),
        at,
        kind: "system",
        message: "Demo reset",
        tone: "info",
      });
      finalize(fresh);
      return { state: fresh, message: "Demo reset", tone: "info" };
    }
    default: {
      const unknown = (action as { type?: unknown }).type;
      throw new DemoEngineError(400, `Unknown action: ${String(unknown)}`);
    }
  }
}

function peerHasRead(peer: DemoPeer): boolean {
  return (
    peer.permissions.includes("read") ||
    peer.permissions.includes("write") ||
    peer.permissions.includes("admin")
  );
}

function peerHasAdmin(peer: DemoPeer): boolean {
  return peer.permissions.includes("admin");
}

function adminPermissionError(peer: DemoPeer): string {
  const grantsMoreThanRead = peer.permissions.includes("write") || peer.permissions.includes("admin");
  return grantsMoreThanRead
    ? `Peer ${peer.name} does not grant admin access.`
    : `Peer ${peer.name} only grants read access.`;
}

function buildStackLogs(stack: DemoStack, now: Date): string[] {
  const lines: string[] = [];
  let clock = now.getTime() - 60_000 * (stack.services.length + 1);
  const stamp = (): string => {
    clock += 750;
    return new Date(clock).toISOString();
  };
  const push = (source: string, message: string): void => {
    lines.push(`${stamp()} ${source} | ${message}`);
  };

  if (stack.status === "active") {
    push(stack.name, `compose up -d (${stack.services.length} service(s))`);
    push(stack.name, "starting services");
    push(stack.name, "waiting for containers to become ready");
    for (const service of stack.services) {
      push(service.name, `started container ${service.image}`);
      push(service.name, service.port ? `listening on port ${service.port}` : "started and healthy");
    }
    push(stack.name, `${stack.services.length} service(s) running`);
  } else {
    push(stack.name, "compose stop");
    push(stack.name, `sending SIGTERM to ${stack.services.length} service(s)`);
    push(stack.name, "waiting for containers to exit");
    for (const service of stack.services) {
      push(service.name, "received SIGTERM, stopping");
      push(service.name, "exited with code 0");
    }
    push(stack.name, `${stack.services.length} service(s) exited`);
  }

  return lines;
}

interface McpOutcome {
  ok: boolean;
  node: string | null;
  result: unknown;
  error?: string;
}

export function executeMcp(
  state: DemoState,
  request: McpRequest,
  options: EngineOptions = {},
): McpResponse {
  if (!isMcpToolName(request.tool)) {
    throw new DemoEngineError(400, `Invalid MCP request: unknown tool ${JSON.stringify(request.tool)}.`);
  }
  if (!isMcpScope(request.scope)) {
    throw new DemoEngineError(400, 'Invalid MCP request: scope must be "read" or "admin".');
  }

  const now = options.now ?? new Date();
  const rng = options.random ?? Math.random;
  const at = now.toISOString();
  const durationMs = randomInt(rng, 8, 90);
  const next = structuredClone(state);
  const auditNode = request.node ?? null;
  const tool = request.tool;
  const scope = request.scope;

  const finish = (status: McpAuditStatus, outcome: McpOutcome): McpResponse => {
    addAudit(next, {
      id: newId(),
      at,
      tool,
      node: auditNode,
      scope,
      status,
      durationMs,
    });
    finalize(next);
    const response: McpResponse = {
      ok: outcome.ok,
      tool,
      scope,
      node: outcome.node,
      result: outcome.result,
      durationMs,
      state: next,
    };
    if (outcome.error !== undefined) response.error = outcome.error;
    return response;
  };

  let resolvedNode: string;
  let peer: DemoPeer | null = null;

  if (request.node === undefined || request.node === next.node.name) {
    resolvedNode = next.node.name;
  } else {
    const target = next.peers.find((candidate) => candidate.name === request.node);
    if (!target) {
      return finish("error", {
        ok: false,
        node: request.node,
        result: null,
        error: `Unknown node: ${request.node}`,
      });
    }
    peer = target;
    resolvedNode = target.name;
  }

  const targetLabel = peer ? ` via ${resolvedNode}` : "";

  switch (tool) {
    case "nodes_list": {
      const nodes = [
        {
          name: next.node.name,
          role: "This node",
          status: "online",
          url: next.node.url,
          version: next.node.version,
          fingerprint: next.node.fingerprint,
        },
        ...next.peers.map((item) => ({
          name: item.name,
          role: "Paired peer",
          status: item.status,
          url: item.url,
          version: item.version,
          fingerprint: item.fingerprint,
          latencyMs: item.latencyMs,
          permissions: [...item.permissions],
        })),
      ];
      return finish("ok", { ok: true, node: resolvedNode, result: { nodes } });
    }
    case "stack_list": {
      const stacks = next.stacks.map((stack) => ({
        name: stack.name,
        status: stack.status,
        tags: [...stack.tags],
        serviceCount: stack.services.length,
        updatedAt: stack.updatedAt,
      }));
      return finish("ok", {
        ok: true,
        node: resolvedNode,
        result: { node: resolvedNode, stacks },
      });
    }
    case "stack_logs": {
      if (!request.stack) {
        return finish("error", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: "Missing required field: stack.",
        });
      }
      if (peer && !peerHasRead(peer)) {
        return finish("denied", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: `Peer ${peer.name} does not grant read access.`,
        });
      }
      const stack = next.stacks.find((candidate) => candidate.name === request.stack);
      if (!stack) {
        return finish("error", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: `Unknown stack: ${request.stack}`,
        });
      }
      return finish("ok", {
        ok: true,
        node: resolvedNode,
        result: {
          node: resolvedNode,
          stack: stack.name,
          lines: buildStackLogs(stack, now),
        },
      });
    }
    case "stack_restart": {
      if (scope !== "admin") {
        return finish("denied", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: "Insufficient token scope: stack_restart requires admin.",
        });
      }
      if (!request.stack) {
        return finish("error", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: "Missing required field: stack.",
        });
      }
      const stack = next.stacks.find((candidate) => candidate.name === request.stack);
      if (!stack) {
        return finish("error", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: `Unknown stack: ${request.stack}`,
        });
      }
      if (peer && !peerHasAdmin(peer)) {
        return finish("denied", {
          ok: false,
          node: resolvedNode,
          result: null,
          error: adminPermissionError(peer),
        });
      }
      activateStack(stack, at);
      addActivity(next, {
        id: newId(),
        at,
        kind: "mcp",
        message: `MCP stack_restart · ${stack.name}${targetLabel}`,
        tone: "ok",
      });
      return finish("ok", {
        ok: true,
        node: resolvedNode,
        result: {
          node: resolvedNode,
          stack: stack.name,
          status: "active",
          message: `Restarted stack ${stack.name}.`,
        },
      });
    }
    default: {
      throw new DemoEngineError(400, `Invalid MCP request: unknown tool ${JSON.stringify(tool)}.`);
    }
  }
}
