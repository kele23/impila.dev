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
}>();

const totalContainers = computed(
  () => props.state.summary.containersRunning + props.state.summary.containersExited,
);
const memoryPct = computed(() =>
  Math.min(100, (props.state.summary.memoryUsedMiB / props.state.summary.memoryTotalMiB) * 100),
);
const cpuWidth = computed(() => `${Math.min(100, props.state.summary.cpuPercent)}%`);
const memoryWidth = computed(() => `${memoryPct.value}%`);
const memoryUsedPct = computed(() => Math.round(memoryPct.value));
const memoryFree = computed(() =>
  Math.max(0, props.state.summary.memoryTotalMiB - props.state.summary.memoryUsedMiB),
);
const stoppedStacks = computed(() => props.state.stacks.filter((stack) => stack.status === "exited"));
const activeStack = computed(
  () => props.state.stacks.find((stack) => stack.status === "active") ?? null,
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
</script>

<template>
  <section class="console-page" aria-labelledby="dashboard-title">
    <header class="console-page__head">
      <div>
        <h2 id="dashboard-title">Dashboard</h2>
        <p>Host health, stack state and the paired mesh.</p>
      </div>
      <div class="console-page__tools">
        <span class="console-page__updated">updated {{ updatedLabel }}</span>
        <DemoButton
          icon="refresh"
          label="Refresh"
          busy-label="Refreshing…"
          :busy="refreshing"
          :disabled="busyKey !== null"
          @click="emit('refresh')"
        />
      </div>
    </header>

    <div class="stat-grid">
      <article class="stat-card">
        <span class="stat-card__label"><DemoIcon name="cpu" /> CPU</span>
        <span class="stat-card__value">{{ state.summary.cpuPercent.toFixed(1) }}<small>%</small></span>
        <div class="meter" role="presentation"><span :style="{ width: cpuWidth }"></span></div>
        <span class="stat-card__sub">container CPU total</span>
      </article>
      <article class="stat-card">
        <span class="stat-card__label"><DemoIcon name="server" /> Memory</span>
        <span class="stat-card__value">
          {{ formatMemory(state.summary.memoryUsedMiB) }}
          <small>/ {{ formatMemory(state.summary.memoryTotalMiB) }}</small>
        </span>
        <div class="meter" role="presentation"><span :style="{ width: memoryWidth }"></span></div>
        <span class="stat-card__sub">
          {{ memoryUsedPct }}% used · {{ formatMemory(memoryFree) }} free
        </span>
      </article>
      <article class="stat-card">
        <span class="stat-card__label"><DemoIcon name="box" /> Containers</span>
        <span class="stat-card__value">
          {{ state.summary.containersRunning }}
          <small>/ {{ totalContainers }} running</small>
        </span>
        <div class="segments" role="presentation">
          <i
            v-for="index in totalContainers"
            :key="index"
            :class="index <= state.summary.containersRunning ? 'is-on' : 'is-off'"
          ></i>
        </div>
        <span class="stat-card__sub">
          {{ state.summary.containersRunning }} running · {{ state.summary.containersExited }} exited
        </span>
      </article>
      <article class="stat-card">
        <span class="stat-card__label"><DemoIcon name="layers" /> Stacks</span>
        <span class="stat-card__value">
          {{ state.summary.stacksActive }}
          <small>active · {{ state.summary.stacksExited }} exited</small>
        </span>
        <div class="segments segments--stacks" role="presentation">
          <i
            v-for="stack in state.stacks"
            :key="stack.name"
            :class="stack.status === 'active' ? 'is-on' : 'is-off'"
          ></i>
        </div>
        <span class="stat-card__sub">{{ state.stacks.length }} Compose stacks</span>
      </article>
    </div>

    <div class="dash-grid">
      <div class="dash-main">
      <section class="panel">
        <header class="panel__head">
          <h2>Stacks</h2>
          <span class="panel__count">{{ state.stacks.length }}</span>
          <span class="panel__spacer"></span>
          <span class="panel__hint">open a stack to inspect it</span>
        </header>
        <ul class="stack-list">
          <li v-for="stack in state.stacks" :key="stack.name">
            <button class="stack-row" type="button" @click="emit('openStack', stack.name)">
              <span class="d-dot" :class="stack.status === 'active' ? 'd-dot--ok' : 'd-dot--warn'"></span>
              <span class="stack-row__name">{{ stack.name }}</span>
              <span class="stack-row__tags">{{ stack.tags.join(' · ') }}</span>
              <span class="stack-row__services">
                {{ stack.services.length }} {{ stack.services.length === 1 ? "service" : "services" }}
              </span>
              <span class="d-chip" :class="stack.status === 'active' ? 'd-chip--ok' : 'd-chip--warn'">
                {{ stack.status }}
              </span>
              <DemoIcon name="chevron-right" class="stack-row__chev" />
            </button>
          </li>
        </ul>
      </section>

      <section class="panel">
        <header class="panel__head">
          <h2>Recent activity</h2>
          <span class="panel__spacer"></span>
          <span class="panel__hint">latest {{ state.activity.length }} events</span>
        </header>
        <ul v-if="state.activity.length" class="activity-list">
          <li v-for="item in state.activity" :key="item.id">
            <span class="activity-dot" :class="`activity-dot--${item.tone}`"></span>
            <span class="activity-msg">{{ item.message }}</span>
            <span class="activity-kind">{{ item.kind }}</span>
            <time :datetime="item.at">{{ timeAgo(item.at, now) }}</time>
          </li>
        </ul>
        <p v-else class="panel__empty">No activity yet.</p>
      </section>
      </div>

      <div class="dash-side">
        <section class="panel">
          <header class="panel__head"><h2>Quick actions</h2></header>
          <div class="quick-actions">
            <button
              v-for="stack in stoppedStacks"
              :key="`start-${stack.name}`"
              class="quick-btn"
              type="button"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'stack.start', stack: stack.name }, `stack.start:${stack.name}`)"
            >
              <span v-if="busyKey === `stack.start:${stack.name}`" class="d-spinner"></span>
              <DemoIcon v-else name="play" />
              <span>Start <span class="mono">{{ stack.name }}</span></span>
            </button>
            <button
              v-if="activeStack"
              class="quick-btn"
              type="button"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'stack.restart', stack: activeStack.name }, `stack.restart:${activeStack.name}`)"
            >
              <span v-if="busyKey === `stack.restart:${activeStack.name}`" class="d-spinner"></span>
              <DemoIcon v-else name="rotate" />
              <span>Restart <span class="mono">{{ activeStack.name }}</span></span>
            </button>
            <button
              v-for="peer in state.peers"
              :key="`ping-${peer.name}`"
              class="quick-btn"
              type="button"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'peer.ping', peer: peer.name }, `peer.ping:${peer.name}`)"
            >
              <span v-if="busyKey === `peer.ping:${peer.name}`" class="d-spinner"></span>
              <DemoIcon v-else name="activity" />
              <span>Ping <span class="mono">{{ peer.name }}</span></span>
              <span class="quick-btn__meta">{{ peer.latencyMs ?? "—" }} ms</span>
            </button>
            <p class="quick-hint">Every action hits the fake Worker API and persists in the sandbox Durable Object.</p>
          </div>
        </section>

        <section class="panel">
          <header class="panel__head">
            <h2>This node</h2>
            <span class="panel__spacer"></span>
            <span class="d-chip d-chip--ok">online</span>
          </header>
          <dl class="node-facts">
            <div><dt>Host</dt><dd>{{ state.node.name }}</dd></div>
            <div><dt>Connection</dt><dd>encrypted mesh</dd></div>
            <div><dt>Docker</dt><dd>{{ state.node.dockerMode }}</dd></div>
            <div><dt>Version</dt><dd>{{ state.node.version }}</dd></div>
            <div><dt>Peers online</dt><dd>{{ state.summary.peersOnline }} / {{ state.summary.peersTotal }}</dd></div>
            <div><dt>Protocol</dt><dd>peer {{ state.node.peerProtocol }}</dd></div>
          </dl>
        </section>
      </div>
    </div>
  </section>
</template>
