<script setup lang="ts">
import { computed } from "vue";
import type { DemoAction, DemoState } from "../../../shared/demo";
import { formatMemory, timeAgo } from "../../lib/format";
import DemoButton from "./DemoButton.vue";
import DemoIcon from "./DemoIcon.vue";

const props = defineProps<{
  state: DemoState;
  busyKey: string | null;
  now: number;
  refreshing: boolean;
}>();

const emit = defineEmits<{
  refresh: [];
  action: [action: DemoAction, key: string];
  openStack: [name: string];
  openWorkspace: [];
}>();

interface QuickAction {
  key: string;
  icon: string;
  label: string;
  action: DemoAction;
}

const totalContainers = computed(
  () => props.state.summary.containersRunning + props.state.summary.containersExited,
);
const containerUnits = computed(() => Array.from({ length: totalContainers.value }, () => "on"));
const stackUnits = computed(() =>
  props.state.stacks.map((stack) => (stack.status === "active" ? "ok" : "warn")),
);
const memoryPct = computed(() =>
  Math.min(100, (props.state.summary.memoryUsedMiB / props.state.summary.memoryTotalMiB) * 100),
);
const cpuBarWidth = computed(() => `${Math.min(100, props.state.summary.cpuPercent)}%`);
const memoryBarWidth = computed(() => `${memoryPct.value}%`);
const memoryUsedPct = computed(() => Math.round(memoryPct.value));
const memoryFree = computed(() =>
  Math.max(0, props.state.summary.memoryTotalMiB - props.state.summary.memoryUsedMiB),
);
const latestUpdate = computed(
  () =>
    [...props.state.stacks].map((stack) => stack.updatedAt).sort().at(-1) ??
    props.state.activity[0]?.at ??
    null,
);
const updatedLabel = computed(() =>
  latestUpdate.value ? timeAgo(latestUpdate.value, props.now) : "—",
);

const immich = computed(() => props.state.stacks.find((stack) => stack.name === "immich") ?? null);
const restartable = computed(
  () =>
    props.state.stacks.find((stack) => stack.name !== "immich" && stack.status === "active") ??
    null,
);
const pingPeer = computed(() => props.state.peers[0] ?? null);

const quickActions = computed<QuickAction[]>(() => {
  const actions: QuickAction[] = [];
  if (immich.value) {
    const active = immich.value.status === "active";
    actions.push({
      key: `stack.${active ? "stop" : "start"}:immich`,
      icon: active ? "stop" : "play",
      label: `${active ? "Stop" : "Start"} immich`,
      action: { type: active ? "stack.stop" : "stack.start", stack: "immich" },
    });
  }
  if (restartable.value) {
    actions.push({
      key: `stack.restart:${restartable.value.name}`,
      icon: "rotate",
      label: `Restart ${restartable.value.name}`,
      action: { type: "stack.restart", stack: restartable.value.name },
    });
  }
  if (pingPeer.value) {
    actions.push({
      key: `peer.ping:${pingPeer.value.name}`,
      icon: "activity",
      label: `Ping ${pingPeer.value.name}`,
      action: { type: "peer.ping", peer: pingPeer.value.name },
    });
  }
  return actions;
});
</script>

<template>
  <section class="console-page" aria-labelledby="dashboard-title">
    <header class="page-head">
      <div>
        <h2 id="dashboard-title">Dashboard</h2>
        <p class="page-sub">
          <span>Host health, stacks and node status</span>
          <span class="sep" aria-hidden="true">·</span>
          <span>updated {{ updatedLabel }}</span>
        </p>
      </div>
      <div class="page-actions">
        <DemoButton
          icon="refresh"
          label="Refresh"
          busy-label="Refreshing…"
          :busy="refreshing"
          :disabled="busyKey !== null"
          @click="emit('refresh')"
        />
        <button
          class="d-btn d-btn--accent"
          type="button"
          :disabled="busyKey !== null"
          @click="emit('openWorkspace')"
        >
          <DemoIcon name="layers" />
          <span>Open workspace</span>
        </button>
      </div>
    </header>

    <section class="stat-strip" aria-label="Host summary">
      <article class="stat">
        <div class="stat-top">
          <span class="label">CPU</span>
          <span class="stat-ico"><DemoIcon name="cpu" /></span>
        </div>
        <div class="stat-val">
          <span class="stat-num">{{ state.summary.cpuPercent.toFixed(1) }}</span>
          <span class="unit">%</span>
        </div>
        <div class="bar" role="presentation"><i :style="{ width: cpuBarWidth }"></i></div>
        <div class="stat-sub">container CPU total</div>
      </article>

      <article class="stat">
        <div class="stat-top">
          <span class="label">Memory</span>
          <span class="stat-ico"><DemoIcon name="server" /></span>
        </div>
        <div class="stat-val">
          <span class="stat-num">{{ formatMemory(state.summary.memoryUsedMiB) }}</span>
          <span class="unit">/ {{ formatMemory(state.summary.memoryTotalMiB) }}</span>
        </div>
        <div class="bar" role="presentation"><i :style="{ width: memoryBarWidth }"></i></div>
        <div class="stat-sub">
          {{ memoryUsedPct }}% used · {{ formatMemory(memoryFree) }} free
        </div>
      </article>

      <article class="stat">
        <div class="stat-top">
          <span class="label">Containers</span>
          <span class="stat-ico"><DemoIcon name="box" /></span>
        </div>
        <div class="stat-val">
          <span class="stat-num">{{ totalContainers }}</span>
        </div>
        <div class="units" role="presentation">
          <i v-for="(tone, index) in containerUnits" :key="index" :class="`u-${tone}`"></i>
        </div>
        <div class="stat-sub">
          {{ state.summary.containersRunning }} running · {{ state.summary.containersExited }} exited
        </div>
      </article>

      <article class="stat">
        <div class="stat-top">
          <span class="label">Stacks</span>
          <span class="stat-ico"><DemoIcon name="layers" /></span>
        </div>
        <div class="stat-val">
          <span class="stat-num">{{ state.stacks.length }}</span>
        </div>
        <div class="units" role="presentation">
          <i v-for="(tone, index) in stackUnits" :key="index" :class="`u-${tone}`"></i>
        </div>
        <div class="stat-sub">
          <span v-if="state.summary.stacksActive > 0" class="summary-item">
            <span class="summary-dot tone-ok" aria-hidden="true"></span>{{ state.summary.stacksActive }} active
          </span>
          <span v-if="state.summary.stacksActive > 0 && state.summary.stacksExited > 0" class="sep" aria-hidden="true">·</span>
          <span v-if="state.summary.stacksExited > 0" class="summary-item">
            <span class="summary-dot tone-warn" aria-hidden="true"></span>{{ state.summary.stacksExited }} exited
          </span>
        </div>
      </article>
    </section>

    <div class="dash-grid">
      <div class="dash-col">
        <section class="panel">
          <header class="panel__head">
            <h2>Stacks</h2>
            <span class="panel__count">{{ state.stacks.length }}</span>
            <span class="panel__spacer"></span>
            <button class="p-link" type="button" @click="emit('openWorkspace')">
              Open workspace <DemoIcon name="chevron-right" />
            </button>
          </header>
          <div class="stack-list">
            <button
              v-for="stack in state.stacks"
              :key="stack.name"
              class="ds-row"
              type="button"
              @click="emit('openStack', stack.name)"
            >
              <span
                class="ds-dot"
                :class="stack.status === 'active' ? 'tone-ok' : 'tone-warn'"
                aria-hidden="true"
              ></span>
              <span class="ds-name">{{ stack.name }}</span>
              <span class="ds-file mono">compose.yaml</span>
              <span
                class="d-chip d-chip--dot"
                :class="stack.status === 'active' ? 'd-chip--ok' : 'd-chip--warn'"
              >
                <span class="d-chip__dot" aria-hidden="true"></span>{{ stack.status }}
              </span>
              <DemoIcon name="chevron-right" class="ds-chev" />
            </button>
          </div>
        </section>

        <section class="panel">
          <header class="panel__head">
            <h2>Recent activity</h2>
            <span class="panel__spacer"></span>
            <span class="panel__hint">demo preview</span>
          </header>
          <ul v-if="state.activity.length" class="activity-list">
            <li v-for="item in state.activity" :key="item.id">
              <span class="activity-dot" :class="`activity-dot--${item.tone}`" aria-hidden="true"></span>
              <span class="activity-msg">{{ item.message }}</span>
              <span class="activity-kind">{{ item.kind }}</span>
              <time :datetime="item.at">{{ timeAgo(item.at, now) }}</time>
            </li>
          </ul>
          <p v-else class="panel__empty">No activity yet.</p>
        </section>
      </div>

      <div class="dash-col">
        <section class="panel">
          <header class="panel__head"><h2>Quick actions</h2></header>
          <div class="quick-grid">
            <button
              v-for="quick in quickActions"
              :key="quick.key"
              class="q-btn"
              type="button"
              :disabled="busyKey !== null"
              @click="emit('action', quick.action, quick.key)"
            >
              <span v-if="busyKey === quick.key" class="d-spinner" aria-hidden="true"></span>
              <DemoIcon v-else :name="quick.icon" class="q-ico" />
              <span>{{ quick.label }}</span>
            </button>
            <button class="q-btn" type="button" @click="emit('openWorkspace')">
              <DemoIcon name="layers" class="q-ico" />
              <span>Open workspace</span>
            </button>
          </div>
        </section>

        <section class="panel">
          <header class="panel__head">
            <h2>This node</h2>
            <span class="panel__spacer"></span>
            <span class="d-chip d-chip--dot d-chip--ok"><span class="d-chip__dot" aria-hidden="true"></span>online</span>
          </header>
          <dl class="kv">
            <div><dt>Host</dt><dd>{{ state.node.name }}</dd></div>
            <div><dt>User</dt><dd>admin</dd></div>
            <div><dt>Version</dt><dd class="mono">{{ state.node.version }}</dd></div>
            <div><dt>Connection</dt><dd class="mono">connected</dd></div>
            <div>
              <dt>Docker</dt>
              <dd>
                <span class="d-chip d-chip--dot d-chip--ok">
                  <span class="d-chip__dot" aria-hidden="true"></span>{{ state.node.dockerMode }}
                </span>
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  </section>
</template>
