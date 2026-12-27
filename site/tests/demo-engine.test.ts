import { describe, expect, it } from "vitest";
import {
  DEMO_MAX_ACTIVITY,
  DEMO_MAX_AUDIT,
  DEMO_MEMORY_TOTAL_MIB,
} from "../shared/demo";
import type { DemoState } from "../shared/demo";
import {
  DemoEngineError,
  applyAction,
  computeSummary,
  executeMcp,
  parseDemoAction,
  parseMcpRequest,
} from "../worker/demo-engine";
import { createSeedState } from "../worker/seed";

const SESSION_ID = "test-session-0001";
const NOW = new Date("2026-12-27T12:00:00.000Z");
const LATER = new Date("2026-12-27T12:05:00.000Z");
const LATER_ISO = LATER.toISOString();
const SEED_MEMORY_MIB = 1331;
const rngZero = (): number => 0;

function seeded(): DemoState {
  return createSeedState(SESSION_ID, NOW);
}

function findStack(state: DemoState, name: string) {
  const stack = state.stacks.find((candidate) => candidate.name === name);
  if (!stack) throw new Error(`Missing stack ${name}`);
  return stack;
}

function findPeer(state: DemoState, name: string) {
  const peer = state.peers.find((candidate) => candidate.name === name);
  if (!peer) throw new Error(`Missing peer ${name}`);
  return peer;
}

function catchEngineError(run: () => unknown): DemoEngineError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DemoEngineError);
    if (error instanceof DemoEngineError) return error;
    throw error;
  }
  throw new Error("Expected DemoEngineError to be thrown");
}

describe("seed state", () => {
  it("builds the required seed summary and metadata", () => {
    const state = seeded();

    expect(state.demo).toEqual({
      sessionId: SESSION_ID,
      simulated: true,
      resets: 0,
      createdAt: NOW.toISOString(),
    });
    expect(state.node).toEqual({
      id: "6b2998a6-4d2a-4b10-88fc-94e8a912281f",
      name: "home-hub",
      url: "http://127.0.0.1:5010",
      fingerprint: "D781-1345-0C15-286A-FBE7-85FC-CEC8-5304",
      version: "v1.5.0",
      dockerMode: "rootless",
      peerProtocol: "v1",
    });
    expect(state.summary).toEqual({
      cpuPercent: 7.7,
      memoryUsedMiB: SEED_MEMORY_MIB,
      memoryTotalMiB: DEMO_MEMORY_TOTAL_MIB,
      containersRunning: 5,
      containersExited: 2,
      stacksActive: 3,
      stacksExited: 1,
      peersOnline: 2,
      peersTotal: 2,
    });
    expect(state.stacks.map((stack) => [stack.name, stack.status])).toEqual([
      ["home-assistant", "active"],
      ["immich", "exited"],
      ["media", "active"],
      ["monitoring", "active"],
    ]);
    expect(state.activity).toHaveLength(5);
    expect(state.mcpAudit).toHaveLength(2);
    expect(computeSummary(state.stacks, state.peers)).toEqual(state.summary);

    for (const stack of state.stacks) {
      expect(stack.composeYaml).toContain("services:");
      expect(stack.description.length).toBeGreaterThan(0);
      for (const service of stack.services) {
        expect(stack.composeYaml).toContain(service.image);
      }
    }

    for (const service of findStack(state, "immich").services) {
      expect(service.status).toBe("exited");
      expect(service.cpuPercent).toBe(0);
      expect(service.memoryMiB).toBe(0);
    }
  });

  it("builds peer and service details from the contract", () => {
    const state = seeded();

    expect(
      state.peers.map((peer) => [peer.name, peer.status, peer.latencyMs, peer.permissions]),
    ).toEqual([
      ["media-node", "online", 14, ["read", "write", "admin"]],
      ["edge-node", "online", 31, ["read"]],
    ]);
    for (const peer of state.peers) {
      const lastSeen = new Date(peer.lastSeen).getTime();
      expect(lastSeen).toBeLessThanOrEqual(NOW.getTime());
      expect(lastSeen).toBeGreaterThan(NOW.getTime() - 60_000);
    }

    expect(findStack(state, "home-assistant").services).toHaveLength(1);
    expect(
      findStack(state, "immich").services.map((service) => [service.name, service.port]),
    ).toEqual([
      ["immich-server", "2283"],
      ["postgres", null],
    ]);
    expect(findStack(state, "media").tags).toEqual(["media"]);
    expect(findStack(state, "monitoring").tags).toEqual(["ops"]);
  });
});

describe("actions", () => {
  it("stack.start activates immich, restores nominal usage and logs activity", () => {
    const state = seeded();
    const response = applyAction(state, { type: "stack.start", stack: "immich" }, { now: LATER });

    expect(response.tone).toBe("ok");
    expect(response.message).toBe("Started stack immich");

    const immich = findStack(response.state, "immich");
    expect(immich.status).toBe("active");
    expect(immich.updatedAt).toBe(LATER_ISO);
    expect(
      immich.services.map((service) => [service.status, service.cpuPercent, service.memoryMiB]),
    ).toEqual([
      ["running", 3.4, 980],
      ["running", 0.8, 220],
    ]);
    expect(response.state.summary).toMatchObject({
      cpuPercent: 11.9,
      memoryUsedMiB: SEED_MEMORY_MIB + 1200,
      containersRunning: 7,
      containersExited: 0,
      stacksActive: 4,
      stacksExited: 0,
    });
    expect(response.state.activity[0]).toMatchObject({
      at: LATER_ISO,
      kind: "stack",
      tone: "ok",
      message: "Started stack immich",
    });
    expect(response.state.activity).toHaveLength(6);

    // The input state is never mutated.
    expect(findStack(state, "immich").status).toBe("exited");
    expect(state.activity).toHaveLength(5);
    expect(state.summary.cpuPercent).toBe(7.7);
  });

  it("stack.stop stops media services and zeroes their usage", () => {
    const state = seeded();
    const response = applyAction(state, { type: "stack.stop", stack: "media" }, { now: LATER });

    expect(response.tone).toBe("warn");
    expect(response.message).toBe("Stopped stack media");

    const media = findStack(response.state, "media");
    expect(media.status).toBe("exited");
    expect(media.updatedAt).toBe(LATER_ISO);
    for (const service of media.services) {
      expect(service.status).toBe("exited");
      expect(service.cpuPercent).toBe(0);
      expect(service.memoryMiB).toBe(0);
      expect(service.nominalCpuPercent).toBeGreaterThan(0);
      expect(service.nominalMemoryMiB).toBeGreaterThan(0);
    }
    expect(response.state.summary).toMatchObject({
      cpuPercent: 4,
      memoryUsedMiB: SEED_MEMORY_MIB - 680,
      containersRunning: 3,
      containersExited: 4,
      stacksActive: 2,
      stacksExited: 2,
    });
    expect(response.state.activity[0]).toMatchObject({
      at: LATER_ISO,
      kind: "stack",
      tone: "warn",
      message: "Stopped stack media",
    });
    expect(findStack(state, "media").status).toBe("active");
  });

  it("stack.restart brings an exited stack up at nominal usage", () => {
    const state = seeded();
    const response = applyAction(state, { type: "stack.restart", stack: "immich" }, { now: LATER });

    expect(response.tone).toBe("ok");
    expect(response.message).toBe("Restarted stack immich");
    expect(findStack(response.state, "immich").status).toBe("active");
    expect(response.state.summary).toMatchObject({
      cpuPercent: 11.9,
      memoryUsedMiB: SEED_MEMORY_MIB + 1200,
      containersRunning: 7,
      stacksActive: 4,
      stacksExited: 0,
    });
    expect(response.state.activity[0]).toMatchObject({
      kind: "stack",
      tone: "ok",
      message: "Restarted stack immich",
    });
    expect(findStack(state, "immich").status).toBe("exited");
  });

  it("stack.start and stack.stop are idempotent without adding activity", () => {
    const state = seeded();

    const startAgain = applyAction(
      state,
      { type: "stack.start", stack: "home-assistant" },
      { now: LATER },
    );
    expect(startAgain.tone).toBe("info");
    expect(startAgain.message).toContain("already active");
    expect(startAgain.state).toEqual(state);

    const stopAgain = applyAction(state, { type: "stack.stop", stack: "immich" }, { now: LATER });
    expect(stopAgain.tone).toBe("info");
    expect(stopAgain.message).toContain("already stopped");
    expect(stopAgain.state).toEqual(state);
  });

  it("rejects unknown stacks and peers with a 404 engine error", () => {
    const state = seeded();

    const stackError = catchEngineError(() =>
      applyAction(state, { type: "stack.start", stack: "ghost" }),
    );
    expect(stackError.status).toBe(404);
    expect(stackError.message).toBe("Unknown stack: ghost");

    const peerError = catchEngineError(() =>
      applyAction(state, { type: "peer.ping", peer: "ghost" }),
    );
    expect(peerError.status).toBe(404);
    expect(peerError.message).toBe("Unknown peer: ghost");
  });

  it("peer.ping updates latency and lastSeen with a random latency in range", () => {
    const state = seeded();

    const low = applyAction(
      state,
      { type: "peer.ping", peer: "edge-node" },
      { now: LATER, random: () => 0 },
    );
    const edge = findPeer(low.state, "edge-node");
    expect(edge.status).toBe("online");
    expect(edge.latencyMs).toBe(8);
    expect(edge.lastSeen).toBe(LATER_ISO);
    expect(low.message).toBe("Ping edge-node · 8 ms over encrypted tunnel");
    expect(low.tone).toBe("ok");
    expect(low.state.activity[0]).toMatchObject({
      at: LATER_ISO,
      kind: "node",
      tone: "ok",
      message: "Ping edge-node · 8 ms over encrypted tunnel",
    });
    expect(low.state.summary).toEqual(state.summary);

    const high = applyAction(
      state,
      { type: "peer.ping", peer: "media-node" },
      { now: LATER, random: () => 0.999999 },
    );
    expect(findPeer(high.state, "media-node").latencyMs).toBe(42);

    // Input state is untouched.
    expect(findPeer(state, "edge-node").latencyMs).toBe(31);
    expect(findPeer(state, "edge-node").lastSeen).not.toBe(LATER_ISO);
  });

  it("demo.reset restores the seed, preserves identity and increments resets", () => {
    const state = seeded();
    const mutated = applyAction(state, { type: "stack.stop", stack: "media" }, { now: LATER }).state;
    const withAudit = executeMcp(
      mutated,
      { tool: "nodes_list", scope: "read" },
      { now: LATER, random: () => 0.5 },
    ).state;
    const response = applyAction(
      withAudit,
      { type: "demo.reset" },
      { now: new Date("2026-12-27T13:00:00.000Z") },
    );

    expect(response.message).toBe("Demo reset");
    expect(response.tone).toBe("info");
    expect(response.state.demo.sessionId).toBe(SESSION_ID);
    expect(response.state.demo.resets).toBe(1);
    expect(response.state.demo.createdAt).toBe(NOW.toISOString());
    expect(response.state.summary).toEqual(state.summary);
    expect(findStack(response.state, "media").status).toBe("active");
    expect(findStack(response.state, "immich").status).toBe("exited");
    expect(response.state.activity[0]).toMatchObject({
      kind: "system",
      tone: "info",
      message: "Demo reset",
    });
    expect(response.state.activity).toHaveLength(6);
    expect(response.state.mcpAudit).toHaveLength(2);
    expect(response.state.node).toEqual(state.node);

    const second = applyAction(response.state, { type: "demo.reset" }, { now: LATER });
    expect(second.state.demo.resets).toBe(2);
    expect(second.state.demo.createdAt).toBe(NOW.toISOString());
  });

  it("parseDemoAction rejects malformed bodies and unknown actions with 400", () => {
    const missingType = catchEngineError(() => parseDemoAction({ stack: "media" }));
    expect(missingType.status).toBe(400);
    const unknown = catchEngineError(() =>
      parseDemoAction({ type: "stack.explode", stack: "media" }),
    );
    expect(unknown.status).toBe(400);
    expect(unknown.message).toBe("Unknown action: stack.explode");
    const missingStack = catchEngineError(() => parseDemoAction({ type: "stack.start" }));
    expect(missingStack.status).toBe(400);

    expect(parseDemoAction({ type: "stack.start", stack: "media" })).toEqual({
      type: "stack.start",
      stack: "media",
    });
    expect(parseDemoAction({ type: "demo.reset" })).toEqual({ type: "demo.reset" });

    const engineError = catchEngineError(() =>
      applyAction(seeded(), { type: "stack.explode", stack: "media" } as never),
    );
    expect(engineError.status).toBe(400);
  });
});

describe("MCP simulation", () => {
  it("nodes_list lists this node and both peers", () => {
    const state = seeded();
    const response = executeMcp(
      state,
      { tool: "nodes_list", scope: "read" },
      { now: LATER, random: rngZero },
    );

    expect(response.ok).toBe(true);
    expect(response.tool).toBe("nodes_list");
    expect(response.scope).toBe("read");
    expect(response.node).toBe("home-hub");
    expect(response.durationMs).toBe(8);
    expect(response.error).toBeUndefined();

    const result = response.result as { nodes: Array<Record<string, unknown>> };
    expect(result.nodes).toHaveLength(3);
    expect(result.nodes[0]).toMatchObject({
      name: "home-hub",
      role: "This node",
      status: "online",
      url: "http://127.0.0.1:5010",
      version: "v1.5.0",
    });
    expect(result.nodes[0]).not.toHaveProperty("permissions");
    expect(result.nodes[1]).toMatchObject({
      name: "media-node",
      role: "Paired peer",
      status: "online",
      latencyMs: 14,
      permissions: ["read", "write", "admin"],
    });
    expect(result.nodes[2]).toMatchObject({
      name: "edge-node",
      role: "Paired peer",
      status: "online",
      latencyMs: 31,
      permissions: ["read"],
    });

    expect(response.state.mcpAudit).toHaveLength(3);
    expect(response.state.mcpAudit[0]).toMatchObject({
      at: LATER_ISO,
      tool: "nodes_list",
      node: null,
      scope: "read",
      status: "ok",
      durationMs: 8,
    });
    expect(response.state.summary).toEqual(state.summary);
    expect(state.mcpAudit).toHaveLength(2);
  });

  it("stack_list works on the local node and through media-node", () => {
    const state = seeded();

    const local = executeMcp(
      state,
      { tool: "stack_list", scope: "read" },
      { now: LATER, random: rngZero },
    );
    expect(local.ok).toBe(true);
    expect(local.node).toBe("home-hub");
    const localResult = local.result as {
      node: string;
      stacks: Array<Record<string, unknown>>;
    };
    expect(localResult.node).toBe("home-hub");
    expect(localResult.stacks).toHaveLength(4);
    expect(localResult.stacks.map((stack) => stack.name)).toEqual([
      "home-assistant",
      "immich",
      "media",
      "monitoring",
    ]);
    expect(localResult.stacks[0]).toMatchObject({
      name: "home-assistant",
      status: "active",
      tags: ["home", "automation"],
      serviceCount: 1,
    });

    const remote = executeMcp(
      state,
      { tool: "stack_list", scope: "read", node: "media-node" },
      { now: LATER, random: rngZero },
    );
    expect(remote.ok).toBe(true);
    expect(remote.node).toBe("media-node");
    const remoteResult = remote.result as { node: string; stacks: unknown[] };
    expect(remoteResult.node).toBe("media-node");
    expect(remoteResult.stacks).toHaveLength(4);
    expect(remote.state.mcpAudit[0]).toMatchObject({
      tool: "stack_list",
      node: "media-node",
      scope: "read",
      status: "ok",
    });

    const admin = executeMcp(
      state,
      { tool: "stack_list", scope: "admin" },
      { now: LATER, random: rngZero },
    );
    expect(admin.ok).toBe(true);
    expect(admin.state.mcpAudit[0]?.scope).toBe("admin");
  });

  it("stack_restart with a read token is denied and audited without side effects", () => {
    const state = seeded();
    const response = executeMcp(
      state,
      { tool: "stack_restart", scope: "read", stack: "immich" },
      { now: LATER, random: rngZero },
    );

    expect(response.ok).toBe(false);
    expect(response.node).toBe("home-hub");
    expect(response.result).toBeNull();
    expect(response.error).toBe("Insufficient token scope: stack_restart requires admin.");
    expect(findStack(response.state, "immich").status).toBe("exited");
    expect(response.state.activity).toHaveLength(5);
    expect(response.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      node: null,
      scope: "read",
      status: "denied",
    });
    expect(response.state.summary).toEqual(state.summary);
    expect(findStack(state, "immich").status).toBe("exited");
  });

  it("stack_restart on read-only edge-node is denied and audited", () => {
    const state = seeded();
    const response = executeMcp(
      state,
      { tool: "stack_restart", scope: "admin", stack: "immich", node: "edge-node" },
      { now: LATER, random: rngZero },
    );

    expect(response.ok).toBe(false);
    expect(response.node).toBe("edge-node");
    expect(response.result).toBeNull();
    expect(response.error).toBe("Peer edge-node only grants read access.");
    expect(findStack(response.state, "immich").status).toBe("exited");
    expect(response.state.activity).toHaveLength(5);
    expect(response.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      node: "edge-node",
      scope: "admin",
      status: "denied",
    });
  });

  it("stack_restart with an admin token restarts locally and records activity", () => {
    const state = seeded();
    const response = executeMcp(
      state,
      { tool: "stack_restart", scope: "admin", stack: "immich" },
      { now: LATER, random: rngZero },
    );

    expect(response.ok).toBe(true);
    expect(response.node).toBe("home-hub");
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      node: "home-hub",
      stack: "immich",
      status: "active",
      message: "Restarted stack immich.",
    });

    const immich = findStack(response.state, "immich");
    expect(immich.status).toBe("active");
    expect(immich.updatedAt).toBe(LATER_ISO);
    expect(
      immich.services.map((service) => [service.status, service.cpuPercent, service.memoryMiB]),
    ).toEqual([
      ["running", 3.4, 980],
      ["running", 0.8, 220],
    ]);
    expect(response.state.summary).toMatchObject({
      cpuPercent: 11.9,
      memoryUsedMiB: SEED_MEMORY_MIB + 1200,
      containersRunning: 7,
      stacksActive: 4,
      stacksExited: 0,
    });
    expect(response.state.activity[0]).toMatchObject({
      at: LATER_ISO,
      kind: "mcp",
      tone: "ok",
      message: "MCP stack_restart · immich",
    });
    expect(response.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      node: null,
      scope: "admin",
      status: "ok",
    });
    expect(findStack(state, "immich").status).toBe("exited");
  });

  it("stack_restart through media-node succeeds because the peer grants admin", () => {
    const state = seeded();
    const response = executeMcp(
      state,
      { tool: "stack_restart", scope: "admin", stack: "immich", node: "media-node" },
      { now: LATER, random: rngZero },
    );

    expect(response.ok).toBe(true);
    expect(response.node).toBe("media-node");
    expect(response.result).toMatchObject({
      node: "media-node",
      stack: "immich",
      status: "active",
    });
    expect(response.state.activity[0]).toMatchObject({
      kind: "mcp",
      tone: "ok",
      message: "MCP stack_restart · immich via media-node",
    });
    expect(response.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      node: "media-node",
      status: "ok",
    });
    expect(findStack(response.state, "immich").status).toBe("active");
  });

  it("stack_logs returns timestamped lines for running and exited stacks", () => {
    const state = seeded();

    const running = executeMcp(
      state,
      { tool: "stack_logs", scope: "read", stack: "media", node: "edge-node" },
      { now: LATER, random: rngZero },
    );
    expect(running.ok).toBe(true);
    expect(running.node).toBe("edge-node");
    const runningResult = running.result as { node: string; stack: string; lines: string[] };
    expect(runningResult.node).toBe("edge-node");
    expect(runningResult.stack).toBe("media");
    expect(runningResult.lines.length).toBeGreaterThanOrEqual(6);
    expect(runningResult.lines.length).toBeLessThanOrEqual(10);
    expect(runningResult.lines.join("\n")).toContain("jellyfin");
    expect(runningResult.lines.join("\n")).toContain("radarr");
    expect(runningResult.lines.every((line) => line.startsWith("20"))).toBe(true);

    const exited = executeMcp(
      state,
      { tool: "stack_logs", scope: "read", stack: "immich" },
      { now: LATER, random: rngZero },
    );
    expect(exited.ok).toBe(true);
    const exitedResult = exited.result as { node: string; stack: string; lines: string[] };
    expect(exitedResult.node).toBe("home-hub");
    expect(exitedResult.stack).toBe("immich");
    expect(exitedResult.lines.length).toBeGreaterThanOrEqual(6);
    expect(exitedResult.lines.length).toBeLessThanOrEqual(10);
    expect(exitedResult.lines.join("\n")).toContain("exited with code 0");

    const single = executeMcp(
      state,
      { tool: "stack_logs", scope: "read", stack: "home-assistant" },
      { now: LATER, random: rngZero },
    );
    const singleResult = single.result as { lines: string[] };
    expect(single.ok).toBe(true);
    expect(singleResult.lines.length).toBeGreaterThanOrEqual(6);
    expect(singleResult.lines.length).toBeLessThanOrEqual(10);
  });

  it("reports unknown nodes and unknown stacks as tool-level errors", () => {
    const state = seeded();

    const unknownNode = executeMcp(
      state,
      { tool: "stack_list", scope: "read", node: "ghost" },
      { now: LATER, random: rngZero },
    );
    expect(unknownNode.ok).toBe(false);
    expect(unknownNode.node).toBe("ghost");
    expect(unknownNode.result).toBeNull();
    expect(unknownNode.error).toBe("Unknown node: ghost");
    expect(unknownNode.state.mcpAudit[0]).toMatchObject({
      tool: "stack_list",
      node: "ghost",
      scope: "read",
      status: "error",
    });

    const unknownStack = executeMcp(
      state,
      { tool: "stack_logs", scope: "read", stack: "ghost" },
      { now: LATER, random: rngZero },
    );
    expect(unknownStack.ok).toBe(false);
    expect(unknownStack.node).toBe("home-hub");
    expect(unknownStack.error).toBe("Unknown stack: ghost");
    expect(unknownStack.state.mcpAudit[0]).toMatchObject({
      tool: "stack_logs",
      scope: "read",
      status: "error",
    });

    const restartUnknown = executeMcp(
      state,
      { tool: "stack_restart", scope: "admin", stack: "ghost" },
      { now: LATER, random: rngZero },
    );
    expect(restartUnknown.ok).toBe(false);
    expect(restartUnknown.error).toBe("Unknown stack: ghost");
    expect(restartUnknown.state.mcpAudit[0]).toMatchObject({
      tool: "stack_restart",
      status: "error",
    });

    const missingStack = executeMcp(
      state,
      { tool: "stack_logs", scope: "read" },
      { now: LATER, random: rngZero },
    );
    expect(missingStack.ok).toBe(false);
    expect(missingStack.error).toBe("Missing required field: stack.");
    expect(state.mcpAudit).toHaveLength(2);
  });

  it("parseMcpRequest rejects invalid tools, scopes and bodies with 400", () => {
    const badBody = catchEngineError(() => parseMcpRequest(null));
    expect(badBody.status).toBe(400);
    const badTool = catchEngineError(() =>
      parseMcpRequest({ tool: "stack_delete", scope: "read" }),
    );
    expect(badTool.status).toBe(400);
    const badScope = catchEngineError(() =>
      parseMcpRequest({ tool: "nodes_list", scope: "write" }),
    );
    expect(badScope.status).toBe(400);

    expect(
      parseMcpRequest({
        tool: "stack_logs",
        scope: "read",
        stack: "media",
        node: "edge-node",
      }),
    ).toEqual({
      tool: "stack_logs",
      scope: "read",
      stack: "media",
      node: "edge-node",
    });

    const engineBadTool = catchEngineError(() =>
      executeMcp(seeded(), { tool: "stack_delete" as never, scope: "read" }),
    );
    expect(engineBadTool.status).toBe(400);
  });

  it("caps the MCP audit trail at DEMO_MAX_AUDIT entries", () => {
    let state = seeded();
    for (let index = 0; index < 15; index += 1) {
      state = executeMcp(
        state,
        { tool: "nodes_list", scope: "read" },
        { now: LATER, random: rngZero },
      ).state;
    }
    expect(state.mcpAudit).toHaveLength(DEMO_MAX_AUDIT);

    state = executeMcp(
      state,
      { tool: "stack_list", scope: "read", node: "edge-node" },
      { now: LATER, random: rngZero },
    ).state;
    expect(state.mcpAudit).toHaveLength(DEMO_MAX_AUDIT);
    expect(state.mcpAudit[0]).toMatchObject({
      tool: "stack_list",
      node: "edge-node",
      status: "ok",
    });
  });

  it("caps the activity feed at DEMO_MAX_ACTIVITY entries", () => {
    let state = seeded();
    for (let index = 0; index < DEMO_MAX_ACTIVITY; index += 1) {
      state = applyAction(state, { type: "stack.restart", stack: "media" }, { now: LATER }).state;
    }
    expect(state.activity).toHaveLength(DEMO_MAX_ACTIVITY);
    expect(state.activity[0]).toMatchObject({
      kind: "stack",
      tone: "ok",
      message: "Restarted stack media",
    });
    expect(state.activity[DEMO_MAX_ACTIVITY - 1]?.message).toBe("Restarted stack media");
  });
});
