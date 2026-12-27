<script setup lang="ts">
import { computed } from "vue";
import type { DemoAction, DemoState, DemoStack } from "../../../shared/demo";
import { formatMemory, timeAgo } from "../../lib/format";
import DemoButton from "./DemoButton.vue";
import DemoIcon from "./DemoIcon.vue";

const props = defineProps<{
  state: DemoState;
  selected: string | null;
  busyKey: string | null;
  now: number;
}>();

const emit = defineEmits<{
  action: [action: DemoAction, key: string];
  select: [name: string];
  back: [];
}>();

const stack = computed<DemoStack | null>(() => {
  if (!props.selected) return null;
  return props.state.stacks.find((item) => item.name === props.selected) ?? null;
});

function stackKey(type: "start" | "stop" | "restart", name: string): string {
  return `stack.${type}:${name}`;
}

function statusChip(status: DemoStack["status"]): string {
  return status === "active" ? "d-chip--ok" : "d-chip--warn";
}
</script>

<template>
  <section class="console-page" aria-labelledby="stacks-title">
    <template v-if="!stack">
      <header class="console-page__head">
        <div>
          <h2 id="stacks-title">Stacks</h2>
          <p>Compose projects on this node. Open one to inspect services, files and logs.</p>
        </div>
      </header>

      <div class="stack-cards">
        <article v-for="item in state.stacks" :key="item.name" class="panel stack-card">
          <header class="stack-card__head">
            <div>
              <h2>{{ item.name }}</h2>
              <p>{{ item.description }}</p>
            </div>
            <span class="d-chip d-chip--dot" :class="statusChip(item.status)"><span class="d-chip__dot" aria-hidden="true"></span>{{ item.status }}</span>
          </header>
          <div class="stack-card__meta">
            <span><DemoIcon name="file-text" /> <span class="mono">/opt/stacks/{{ item.name }}</span></span>
            <span>{{ item.services.length }} {{ item.services.length === 1 ? "service" : "services" }}</span>
            <span>updated {{ timeAgo(item.updatedAt, now) }}</span>
          </div>
          <div class="tag-row">
            <span v-for="tag in item.tags" :key="tag" class="tag">{{ tag }}</span>
          </div>
          <div class="stack-card__actions">
            <DemoButton icon="file-text" label="Open workspace" @click="emit('select', item.name)" />
            <template v-if="item.status === 'exited'">
              <DemoButton
                variant="accent"
                icon="play"
                label="Start"
                busy-label="Starting…"
                :busy="busyKey === stackKey('start', item.name)"
                :disabled="busyKey !== null"
                @click="emit('action', { type: 'stack.start', stack: item.name }, stackKey('start', item.name))"
              />
            </template>
            <template v-else>
              <DemoButton
                icon="rotate"
                label="Restart"
                busy-label="Restarting…"
                :busy="busyKey === stackKey('restart', item.name)"
                :disabled="busyKey !== null"
                @click="emit('action', { type: 'stack.restart', stack: item.name }, stackKey('restart', item.name))"
              />
              <DemoButton
                variant="danger"
                icon="stop"
                label="Stop"
                busy-label="Stopping…"
                :busy="busyKey === stackKey('stop', item.name)"
                :disabled="busyKey !== null"
                @click="emit('action', { type: 'stack.stop', stack: item.name }, stackKey('stop', item.name))"
              />
            </template>
          </div>
        </article>
      </div>
    </template>

    <template v-else>
      <button class="back-link" type="button" @click="emit('back')">
        <DemoIcon name="arrow-left" /> All stacks
      </button>
      <header class="console-page__head stack-detail__head">
        <div>
          <div class="stack-title">
            <h2 id="stacks-title">{{ stack.name }}</h2>
            <span class="d-chip d-chip--dot" :class="statusChip(stack.status)"><span class="d-chip__dot" aria-hidden="true"></span>{{ stack.status }}</span>
          </div>
          <p class="stack-path mono">/opt/stacks/{{ stack.name }}/compose.yaml</p>
          <p class="stack-desc">{{ stack.description }}</p>
        </div>
        <div class="console-page__tools">
          <template v-if="stack.status === 'exited'">
            <DemoButton
              variant="accent"
              icon="play"
              label="Start stack"
              busy-label="Starting…"
              :busy="busyKey === stackKey('start', stack.name)"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'stack.start', stack: stack.name }, stackKey('start', stack.name))"
            />
          </template>
          <template v-else>
            <DemoButton
              icon="rotate"
              label="Restart"
              busy-label="Restarting…"
              :busy="busyKey === stackKey('restart', stack.name)"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'stack.restart', stack: stack.name }, stackKey('restart', stack.name))"
            />
            <DemoButton
              variant="danger"
              icon="stop"
              label="Stop"
              busy-label="Stopping…"
              :busy="busyKey === stackKey('stop', stack.name)"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'stack.stop', stack: stack.name }, stackKey('stop', stack.name))"
            />
          </template>
        </div>
      </header>

      <div class="tag-row">
        <span v-for="tag in stack.tags" :key="tag" class="tag">{{ tag }}</span>
      </div>

      <section class="panel">
        <header class="panel__head">
          <h2>Services</h2>
          <span class="panel__count">{{ stack.services.length }}</span>
          <span class="panel__spacer"></span>
          <span class="panel__hint">updated {{ timeAgo(stack.updatedAt, now) }}</span>
        </header>
        <div class="service-table-wrap">
          <table class="service-table">
            <thead>
              <tr>
                <th scope="col">Service</th>
                <th scope="col">Image</th>
                <th scope="col">Status</th>
                <th scope="col">Port</th>
                <th scope="col" class="num">CPU</th>
                <th scope="col" class="num">Memory</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="service in stack.services" :key="service.name">
                <td>
                  <span class="d-dot" :class="service.status === 'running' ? 'd-dot--ok' : 'd-dot--warn'"></span>
                  <strong>{{ service.name }}</strong>
                </td>
                <td class="mono service-image" :title="service.image">{{ service.image }}</td>
                <td>
                  <span class="d-chip d-chip--sm d-chip--dot" :class="service.status === 'running' ? 'd-chip--ok' : 'd-chip--warn'">
                    <span class="d-chip__dot" aria-hidden="true"></span>{{ service.status }}
                  </span>
                </td>
                <td class="mono">{{ service.port ? `:${service.port}` : "internal" }}</td>
                <td class="mono num">{{ service.cpuPercent.toFixed(1) }}%</td>
                <td class="mono num">{{ formatMemory(service.memoryMiB) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <header class="panel__head">
          <h2><DemoIcon name="file-text" /> compose.yaml</h2>
          <span class="panel__spacer"></span>
          <span class="panel__hint">read-only preview · the file stays on disk</span>
        </header>
        <pre class="compose-preview"><code>{{ stack.composeYaml }}</code></pre>
      </section>
    </template>
  </section>
</template>
