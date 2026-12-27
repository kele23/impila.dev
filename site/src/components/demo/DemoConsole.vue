<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { DemoAction, DemoState, McpRequest, McpResponse } from "../../../shared/demo";
import { demoApi } from "../../lib/demo-api";
import DashboardPanel from "./DashboardPanel.vue";
import DemoIcon from "./DemoIcon.vue";
import McpPanel from "./McpPanel.vue";
import NodesPanel from "./NodesPanel.vue";
import StacksPanel from "./StacksPanel.vue";

type Tab = "dashboard" | "stacks" | "nodes" | "mcp";
type ToastTone = "ok" | "info" | "err";

const tabs: { id: Tab; label: string; icon: string }[] = [
  { id: "dashboard", label: "Dashboard", icon: "grid" },
  { id: "stacks", label: "Stacks", icon: "layers" },
  { id: "nodes", label: "Nodes", icon: "share" },
  { id: "mcp", label: "MCP", icon: "terminal" },
];

const state = ref<DemoState | null>(null);
const loading = ref(true);
const loadError = ref<string | null>(null);
const refreshing = ref(false);
const busyKey = ref<string | null>(null);
const tab = ref<Tab>("dashboard");
const selectedStack = ref<string | null>(null);
const toast = ref<{ message: string; tone: ToastTone } | null>(null);
const now = ref(Date.now());
let toastTimer: number | undefined;
let clockTimer: number | undefined;

const activeLabel = computed(
  () => tabs.find((item) => item.id === tab.value)?.label ?? "Dashboard",
);

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong while talking to the demo backend.";
}

function showToast(message: string, tone: ToastTone = "ok"): void {
  toast.value = { message, tone };
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.value = null;
  }, 4200);
}

function tabFromLocation(): Tab {
  const candidate = new URLSearchParams(window.location.search).get("tab");
  if (candidate === "stacks" || candidate === "nodes" || candidate === "mcp") return candidate;
  return "dashboard";
}

function syncTabUrl(value: Tab): void {
  const url = new URL(window.location.href);
  if (value === "dashboard") url.searchParams.delete("tab");
  else url.searchParams.set("tab", value);
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

function changeTab(next: Tab): void {
  tab.value = next;
  selectedStack.value = null;
  syncTabUrl(next);
}

function openStack(name: string): void {
  tab.value = "stacks";
  selectedStack.value = name;
  syncTabUrl("stacks");
}

async function loadState(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    state.value = await demoApi.state();
  } catch (error) {
    loadError.value = errorMessage(error);
  } finally {
    loading.value = false;
  }
}

async function refresh(): Promise<void> {
  if (refreshing.value || busyKey.value) return;
  refreshing.value = true;
  try {
    state.value = await demoApi.state();
    showToast("Snapshot refreshed from the fake backend.", "info");
  } catch (error) {
    showToast(errorMessage(error), "err");
  } finally {
    refreshing.value = false;
  }
}

async function runAction(action: DemoAction, key: string): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = key;
  try {
    const response = await demoApi.action(action);
    state.value = response.state;
    showToast(response.message, response.tone === "ok" ? "ok" : "info");
  } catch (error) {
    showToast(errorMessage(error), "err");
  } finally {
    busyKey.value = null;
  }
}

async function resetDemo(): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = "demo.reset";
  try {
    const response = await demoApi.action({ type: "demo.reset" });
    state.value = response.state;
    selectedStack.value = null;
    showToast("Demo reset to its seed data.", "ok");
  } catch (error) {
    showToast(errorMessage(error), "err");
  } finally {
    busyKey.value = null;
  }
}

async function executeMcp(request: McpRequest): Promise<McpResponse | null> {
  if (busyKey.value) return null;
  busyKey.value = "mcp";
  try {
    const response = await demoApi.mcp(request);
    state.value = response.state;
    return response;
  } catch (error) {
    showToast(errorMessage(error), "err");
    return null;
  } finally {
    busyKey.value = null;
  }
}

onMounted(async () => {
  tab.value = tabFromLocation();
  clockTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 15000);
  await loadState();
});

onBeforeUnmount(() => {
  window.clearInterval(clockTimer);
  window.clearTimeout(toastTimer);
});
</script>

<template>
  <div class="demo-console" :aria-busy="loading || undefined">
    <aside class="console-side">
      <div class="console-side__brand">
        <a class="brand" href="/" aria-label="impila home">
          <img src="/brand/mark.svg" width="30" height="30" alt="" />
          <span class="brand__word">impil<span class="brand__a">a</span></span>
        </a>
        <span class="demo-badge">demo</span>
      </div>
      <nav class="console-nav" aria-label="Demo sections">
        <button
          v-for="item in tabs"
          :key="item.id"
          class="console-nav__item"
          :class="{ 'is-active': tab === item.id }"
          type="button"
          :aria-current="tab === item.id ? 'page' : undefined"
          @click="changeTab(item.id)"
        >
          <DemoIcon :name="item.icon" />
          <span>{{ item.label }}</span>
          <span v-if="item.id === 'stacks' && state" class="console-nav__count">{{ state.stacks.length }}</span>
          <span v-else-if="item.id === 'nodes' && state" class="console-nav__count">{{ state.peers.length + 1 }}</span>
        </button>
      </nav>
      <div class="console-side__foot">
        <div v-if="state" class="side-node">
          <span class="d-dot d-dot--ok"></span>
          <div>
            <strong>{{ state.node.name }}</strong>
            <span>this node · {{ state.node.dockerMode }}</span>
          </div>
        </div>
        <p class="side-note">Sandboxed demo. No real containers were harmed.</p>
      </div>
    </aside>

    <div class="console-main">
      <header class="console-top">
        <div class="console-top__crumb">
          <span>Home lab</span>
          <DemoIcon name="chevron-right" />
          <strong>{{ activeLabel }}</strong>
        </div>
        <div class="console-top__actions">
          <span class="console-top__status"><span class="d-dot d-dot--ok"></span> Fake backend</span>
          <button
            class="d-btn d-btn--ghost"
            type="button"
            :disabled="busyKey !== null || loading"
            @click="resetDemo"
          >
            <span v-if="busyKey === 'demo.reset'" class="d-spinner" aria-hidden="true"></span>
            <DemoIcon v-else name="rotate" />
            <span>Reset demo</span>
          </button>
        </div>
      </header>

      <div v-if="loadError" class="demo-error" role="alert">
        <span class="demo-error__icon"><DemoIcon name="x" /></span>
        <div>
          <strong>Demo backend unavailable</strong>
          <p>{{ loadError }}</p>
        </div>
        <button class="d-btn d-btn--ghost" type="button" @click="loadState">Try again</button>
      </div>

      <div v-else-if="loading && !state" class="demo-loading" aria-live="polite">
        <div class="demo-loading__head"><span class="d-spinner"></span> Booting the demo sandbox…</div>
        <div class="demo-loading__grid">
          <div v-for="index in 4" :key="index" class="skeleton skeleton--stat"></div>
        </div>
        <div class="demo-loading__grid demo-loading__grid--split">
          <div class="skeleton skeleton--panel"></div>
          <div class="skeleton skeleton--panel"></div>
        </div>
      </div>

      <template v-else-if="state">
        <DashboardPanel
          v-if="tab === 'dashboard'"
          :state="state"
          :busy-key="busyKey"
          :now="now"
          :refreshing="refreshing"
          @refresh="refresh"
          @action="runAction"
          @open-stack="openStack"
        />
        <StacksPanel
          v-else-if="tab === 'stacks'"
          :state="state"
          :selected="selectedStack"
          :busy-key="busyKey"
          :now="now"
          @action="runAction"
          @select="selectedStack = $event"
          @back="selectedStack = null"
        />
        <NodesPanel
          v-else-if="tab === 'nodes'"
          :state="state"
          :busy-key="busyKey"
          :now="now"
          @action="runAction"
        />
        <McpPanel
          v-else
          :state="state"
          :busy="busyKey !== null"
          :now="now"
          :run-mcp="executeMcp"
        />
      </template>

      <Transition name="toast">
        <div v-if="toast" class="demo-toast" :class="`demo-toast--${toast.tone}`" role="status" aria-live="polite">
          <DemoIcon :name="toast.tone === 'err' ? 'x' : 'check'" />
          <span>{{ toast.message }}</span>
        </div>
      </Transition>
    </div>
  </div>
</template>
