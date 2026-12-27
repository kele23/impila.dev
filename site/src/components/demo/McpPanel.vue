<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  DEMO_TOOLS,
  type DemoState,
  type McpAuditStatus,
  type McpRequest,
  type McpResponse,
  type McpScope,
  type McpToolName,
} from "../../../shared/demo";
import { timeAgo } from "../../lib/format";
import DemoButton from "./DemoButton.vue";
import DemoIcon from "./DemoIcon.vue";

const props = defineProps<{
  state: DemoState;
  busy: boolean;
  now: number;
  runMcp: (request: McpRequest) => Promise<McpResponse | null>;
}>();

const tool = ref<McpToolName>("stack_restart");
const scope = ref<McpScope>("admin");
const stackName = ref<string>(
  props.state.stacks.find((stack) => stack.name === "media")?.name ?? props.state.stacks[0]?.name ?? "",
);
const nodeName = ref<string>(props.state.node.name);
const response = ref<McpResponse | null>(null);

const needsStack = computed(() => tool.value === "stack_logs" || tool.value === "stack_restart");
const activeTool = computed(() => DEMO_TOOLS.find((item) => item.name === tool.value) ?? null);
const nodeOptions = computed(() => [
  { name: props.state.node.name, label: "this node" },
  ...props.state.peers.map((peer) => ({ name: peer.name, label: peer.permissions.join(" / ") })),
]);

const requestBody = computed<McpRequest>(() => {
  const request: McpRequest = { tool: tool.value, scope: scope.value };
  if (needsStack.value) request.stack = stackName.value;
  if (tool.value !== "nodes_list" && nodeName.value) request.node = nodeName.value;
  return request;
});
const requestJson = computed(() => JSON.stringify(requestBody.value, null, 2));

const responseText = computed(() => {
  const current = response.value;
  if (!current) return "";
  if (current.ok) {
    return JSON.stringify(
      {
        ok: current.ok,
        tool: current.tool,
        scope: current.scope,
        node: current.node,
        result: current.result,
        durationMs: current.durationMs,
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      ok: current.ok,
      tool: current.tool,
      scope: current.scope,
      node: current.node,
      error: current.error ?? "Tool call failed.",
      durationMs: current.durationMs,
    },
    null,
    2,
  );
});
const responseError = computed(() =>
  response.value && !response.value.ok ? response.value.error ?? "Tool call failed." : null,
);

function statusChip(status: McpAuditStatus): string {
  if (status === "ok") return "d-chip--ok";
  if (status === "denied") return "d-chip--warn";
  return "d-chip--err";
}

watch(tool, () => {
  if (needsStack.value && !props.state.stacks.some((stack) => stack.name === stackName.value)) {
    stackName.value = props.state.stacks[0]?.name ?? "";
  }
});

async function execute(): Promise<void> {
  if (props.busy) return;
  const result = await props.runMcp(requestBody.value);
  if (result) response.value = result;
}
</script>

<template>
  <section class="console-page" aria-labelledby="mcp-title">
    <header class="console-page__head">
      <div>
        <h2 id="mcp-title">MCP tools</h2>
        <p>Call a fake Streamable HTTP MCP endpoint with a read or admin token. Scopes and peer permissions are enforced by the demo Worker.</p>
      </div>
      <div class="console-page__tools">
        <span class="endpoint-chip"><span class="http http--post">POST</span> /api/demo/:session/mcp</span>
      </div>
    </header>

    <div class="mcp-demo-grid">
      <section class="panel mcp-form">
        <header class="panel__head">
          <h2>Call a tool</h2>
          <span class="panel__spacer"></span>
          <span class="d-chip d-chip--sm d-chip--accent">fake /mcp</span>
        </header>
        <div class="panel__body">
          <div class="field-row">
            <div class="field">
              <label for="mcp-tool">Tool</label>
              <select id="mcp-tool" v-model="tool">
                <option v-for="item in DEMO_TOOLS" :key="item.name" :value="item.name">{{ item.name }}</option>
              </select>
            </div>
            <div class="field">
              <span>Token scope</span>
              <div class="scope-switch" role="group" aria-label="Token scope">
                <button
                  type="button"
                  :class="{ 'is-active': scope === 'read' }"
                  :aria-pressed="scope === 'read'"
                  @click="scope = 'read'"
                >
                  read-only
                </button>
                <button
                  type="button"
                  :class="{ 'is-active': scope === 'admin' }"
                  :aria-pressed="scope === 'admin'"
                  @click="scope = 'admin'"
                >
                  admin
                </button>
              </div>
            </div>
          </div>
          <div class="field-row">
            <div class="field" :class="{ 'is-disabled': !needsStack }">
              <label for="mcp-stack">Stack</label>
              <select id="mcp-stack" v-model="stackName" :disabled="!needsStack">
                <option v-for="stack in state.stacks" :key="stack.name" :value="stack.name">
                  {{ stack.name }} · {{ stack.status }}
                </option>
              </select>
            </div>
            <div class="field" :class="{ 'is-disabled': tool === 'nodes_list' }">
              <label for="mcp-node">Node</label>
              <select id="mcp-node" v-model="nodeName" :disabled="tool === 'nodes_list'">
                <option v-for="option in nodeOptions" :key="option.name" :value="option.name">
                  {{ option.name }} · {{ option.label }}
                </option>
              </select>
            </div>
          </div>
          <p class="mcp-hint">
            <DemoIcon name="key" />
            <span>
              {{ activeTool?.description }}
              <template v-if="tool === 'stack_restart'">
                Try <strong>read-only</strong> or the <strong>edge-node</strong> peer (read only) to see the
                call denied and recorded in the audit log.
              </template>
            </span>
          </p>
          <div class="mcp-actions">
            <DemoButton
              variant="accent"
              icon="play"
              label="Run tool"
              busy-label="Running…"
              :busy="busy"
              :disabled="busy"
              @click="execute"
            />
            <span class="mcp-actions__meta">HTTP 200 · JSON body · no real Docker</span>
          </div>
        </div>
      </section>

      <section class="panel mcp-request">
        <header class="panel__head">
          <h2>Request</h2>
          <span class="panel__spacer"></span>
          <span class="panel__hint">McpRequest</span>
        </header>
        <pre class="code-block"><code>{{ requestJson }}</code></pre>
      </section>
    </div>

    <div class="mcp-demo-grid">
      <section class="panel mcp-response">
        <header class="panel__head">
          <h2>Response</h2>
          <span class="panel__spacer"></span>
          <template v-if="response">
            <span class="panel__hint">
              {{ response.tool }} · {{ response.node ?? "local" }} · {{ response.scope }} · {{ response.durationMs }} ms
            </span>
            <span class="d-chip d-chip--sm" :class="response.ok ? 'd-chip--ok' : 'd-chip--warn'">
              {{ response.ok ? "ok" : "failed" }}
            </span>
          </template>
        </header>
        <div v-if="!response" class="mcp-empty">
          <DemoIcon name="terminal" />
          <p>Run a tool to see the fake backend reply.</p>
        </div>
        <template v-else>
          <p v-if="responseError" class="response-error" role="status">
            <DemoIcon name="x" /> {{ responseError }}
          </p>
          <pre class="code-block"><code>{{ responseText }}</code></pre>
        </template>
      </section>

      <section class="panel mcp-audit">
        <header class="panel__head">
          <h2>mcp_audit</h2>
          <span class="panel__count">{{ state.mcpAudit.length }}</span>
          <span class="panel__spacer"></span>
          <span class="panel__hint">latest calls</span>
        </header>
        <ul v-if="state.mcpAudit.length" class="audit-list">
          <li v-for="entry in state.mcpAudit" :key="entry.id" class="audit-row">
            <time :datetime="entry.at">{{ timeAgo(entry.at, now) }}</time>
            <span class="audit-row__main">
              <strong>{{ entry.tool }}</strong>
              <small>{{ entry.node ?? "local node" }} · {{ entry.scope }} · {{ entry.durationMs }} ms</small>
            </span>
            <span class="d-chip d-chip--sm" :class="statusChip(entry.status)">{{ entry.status }}</span>
          </li>
        </ul>
        <p v-else class="panel__empty">No calls yet.</p>
      </section>
    </div>
  </section>
</template>
