/** Shared contract between the Astro/Vue demo UI and the fake Cloudflare Worker backend. */

export type StackStatus = "active" | "exited";
export type ServiceStatus = "running" | "exited";
export type Scope = "read" | "write" | "admin";
export type ActivityTone = "info" | "ok" | "warn" | "err";
export type ActivityKind = "stack" | "node" | "mcp" | "system";
export type DockerMode = "rootless" | "rootful";

export interface DemoService {
  name: string;
  image: string;
  status: ServiceStatus;
  /** Published host port, or null when the service is internal-only. */
  port: string | null;
  /** Current usage reported by the fake backend (0 while exited). */
  cpuPercent: number;
  memoryMiB: number;
  /** Usage restored when the service is started. */
  nominalCpuPercent: number;
  nominalMemoryMiB: number;
}

export interface DemoStack {
  name: string;
  description: string;
  status: StackStatus;
  tags: string[];
  services: DemoService[];
  updatedAt: string;
  composeYaml: string;
}

export type PeerStatus = "online" | "offline";

export interface DemoPeer {
  id: string;
  name: string;
  url: string;
  fingerprint: string;
  version: string;
  status: PeerStatus;
  latencyMs: number | null;
  permissions: Scope[];
  lastSeen: string;
}

export interface DemoNode {
  id: string;
  name: string;
  url: string;
  fingerprint: string;
  version: string;
  dockerMode: DockerMode;
  peerProtocol: "v1";
}

export interface DemoActivity {
  id: string;
  at: string;
  kind: ActivityKind;
  message: string;
  tone: ActivityTone;
}

export type McpToolName = "nodes_list" | "stack_list" | "stack_logs" | "stack_restart";
export type McpScope = "read" | "admin";
export type McpAuditStatus = "ok" | "denied" | "error";

export interface McpAuditEntry {
  id: string;
  at: string;
  tool: McpToolName;
  node: string | null;
  scope: McpScope;
  status: McpAuditStatus;
  durationMs: number;
}

export interface DemoSummary {
  cpuPercent: number;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  containersRunning: number;
  containersExited: number;
  stacksActive: number;
  stacksExited: number;
  peersOnline: number;
  peersTotal: number;
}

export interface DemoState {
  demo: {
    sessionId: string;
    simulated: true;
    resets: number;
    createdAt: string;
  };
  node: DemoNode;
  peers: DemoPeer[];
  stacks: DemoStack[];
  summary: DemoSummary;
  activity: DemoActivity[];
  mcpAudit: McpAuditEntry[];
}

export type DemoAction =
  | { type: "stack.start"; stack: string }
  | { type: "stack.stop"; stack: string }
  | { type: "stack.restart"; stack: string }
  | { type: "peer.ping"; peer: string }
  | { type: "demo.reset" };

export interface DemoActionResponse {
  state: DemoState;
  message: string;
  tone: "ok" | "info" | "warn";
}

export interface McpRequest {
  tool: McpToolName;
  scope: McpScope;
  /** Required for stack_logs and stack_restart. */
  stack?: string;
  /** Local node name or a paired peer name; defaults to the local node. */
  node?: string;
}

export interface McpResponse {
  ok: boolean;
  tool: McpToolName;
  scope: McpScope;
  node: string | null;
  result: unknown;
  error?: string;
  durationMs: number;
  state: DemoState;
}

export interface ApiErrorBody {
  error: string;
}

export const DEMO_TOOLS: { name: McpToolName; scope: McpScope; description: string }[] = [
  { name: "nodes_list", scope: "read", description: "List this node and paired peers available to the token." },
  { name: "stack_list", scope: "read", description: "List stacks, optionally routed to a paired node." },
  { name: "stack_logs", scope: "read", description: "Read recent container logs for one stack." },
  { name: "stack_restart", scope: "admin", description: "Restart a stack. Requires an admin-scoped token." },
];

export const DEMO_MEMORY_TOTAL_MIB = 7782;
export const DEMO_MAX_ACTIVITY = 12;
export const DEMO_MAX_AUDIT = 12;
