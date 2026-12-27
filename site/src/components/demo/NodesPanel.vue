<script setup lang="ts">
import type { DemoAction, DemoState, Scope } from "../../../shared/demo";
import { timeAgo } from "../../lib/format";
import DemoButton from "./DemoButton.vue";
import DemoIcon from "./DemoIcon.vue";

const props = defineProps<{
  state: DemoState;
  busyKey: string | null;
  now: number;
}>();

const emit = defineEmits<{
  action: [action: DemoAction, key: string];
}>();

function peerKey(name: string): string {
  return `peer.ping:${name}`;
}

function isReadOnly(permissions: Scope[]): boolean {
  return !permissions.includes("write") && !permissions.includes("admin");
}
</script>

<template>
  <section class="console-page" aria-labelledby="nodes-title">
    <header class="console-page__head">
      <div>
        <h2 id="nodes-title">Nodes</h2>
        <p>This node and the impila instances paired with it through the encrypted mesh.</p>
      </div>
    </header>

    <section class="panel node-self">
      <header class="panel__head">
        <h2><DemoIcon name="server" /> This node</h2>
        <span class="panel__spacer"></span>
        <span class="d-chip d-chip--dot d-chip--ok"><span class="d-chip__dot" aria-hidden="true"></span>online</span>
      </header>
      <div class="node-self__body">
        <div class="node-self__identity">
          <span class="node-glyph"><DemoIcon name="server" /></span>
          <div>
            <h3>{{ state.node.name }}</h3>
            <p class="mono">{{ state.node.url }}</p>
          </div>
        </div>
        <dl class="node-facts node-facts--wide">
          <div><dt>Node ID</dt><dd class="mono">{{ state.node.id }}</dd></div>
          <div><dt>Fingerprint</dt><dd class="mono">{{ state.node.fingerprint }}</dd></div>
          <div><dt>Version</dt><dd>{{ state.node.version }} · peer protocol {{ state.node.peerProtocol }}</dd></div>
          <div><dt>Docker mode</dt><dd>{{ state.node.dockerMode }} docker</dd></div>
        </dl>
      </div>
    </section>

    <section class="panel">
      <header class="panel__head">
        <h2>Paired nodes</h2>
        <span class="panel__count">{{ state.peers.length }}</span>
        <span class="panel__spacer"></span>
        <span class="panel__hint">SAS verified · encrypted tunnel</span>
      </header>
      <div class="peer-list">
        <article v-for="peer in state.peers" :key="peer.id" class="peer-card">
          <header class="peer-card__head">
            <div class="peer-card__name">
              <span class="d-dot" :class="peer.status === 'online' ? 'd-dot--ok' : 'd-dot--warn'"></span>
              <h3>{{ peer.name }}</h3>
              <span class="d-chip d-chip--sm d-chip--dot" :class="peer.status === 'online' ? 'd-chip--ok' : 'd-chip--warn'">
                <span class="d-chip__dot" aria-hidden="true"></span>{{ peer.status }}
              </span>
            </div>
            <DemoButton
              icon="activity"
              label="Ping"
              busy-label="Pinging…"
              :busy="busyKey === peerKey(peer.name)"
              :disabled="busyKey !== null"
              @click="emit('action', { type: 'peer.ping', peer: peer.name }, peerKey(peer.name))"
            />
          </header>
          <dl class="node-facts node-facts--peer">
            <div><dt>Node ID</dt><dd class="mono">{{ peer.id }}</dd></div>
            <div><dt>Fingerprint</dt><dd class="mono">{{ peer.fingerprint }}</dd></div>
            <div><dt>URL</dt><dd class="mono">{{ peer.url }}</dd></div>
            <div><dt>Latency</dt><dd>{{ peer.latencyMs !== null ? `${peer.latencyMs} ms` : "—" }}</dd></div>
            <div><dt>Last seen</dt><dd>{{ timeAgo(peer.lastSeen, now) }}</dd></div>
            <div><dt>Version</dt><dd>{{ peer.version }}</dd></div>
          </dl>
          <footer class="peer-card__foot">
            <span class="peer-card__perm-label">Peer permissions</span>
            <span v-for="permission in peer.permissions" :key="permission" class="perm" :class="`perm--${permission}`">
              {{ permission }}
            </span>
            <span v-if="isReadOnly(peer.permissions)" class="peer-card__readonly">
              <DemoIcon name="lock" /> read-only peer
            </span>
          </footer>
        </article>
      </div>
    </section>

    <div class="demo-callout">
      <DemoIcon name="lock" />
      <div>
        <strong>Pairing is simulated in this demo.</strong> In impila, a one-time link or code pairs two
        nodes, both derive a short SAS code to compare before trusting the link, and every frame is
        authenticated and encrypted at the application layer.
        <a href="https://github.com/kele23/impila.dev/blob/main/docs/PEERING.md" target="_blank" rel="noreferrer">
          Read the protocol <DemoIcon name="external" />
        </a>
      </div>
    </div>
  </section>
</template>
