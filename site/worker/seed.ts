import {
  DEMO_MAX_ACTIVITY,
  DEMO_MAX_AUDIT,
  DEMO_MEMORY_TOTAL_MIB,
} from "../shared/demo";
import type {
  DemoActivity,
  DemoNode,
  DemoPeer,
  DemoService,
  DemoStack,
  DemoState,
  DemoSummary,
  McpAuditEntry,
} from "../shared/demo";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const HOME_ASSISTANT_COMPOSE = [
  "services:",
  "  home-assistant:",
  "    image: ghcr.io/home-assistant/home-assistant:stable",
  "    container_name: home-assistant",
  "    restart: unless-stopped",
  "    ports:",
  '      - "8123:8123"',
  "    volumes:",
  "      - ./config:/config",
  "    environment:",
  "      - TZ=Europe/Rome",
].join("\n");

const IMMICH_COMPOSE = [
  "services:",
  "  immich-server:",
  "    image: ghcr.io/immich-app/immich-server:v1.119.0",
  "    container_name: immich-server",
  "    restart: unless-stopped",
  "    ports:",
  '      - "2283:2283"',
  "    volumes:",
  "      - ./upload:/usr/src/app/upload",
  "    depends_on:",
  "      - postgres",
  "    environment:",
  "      - DB_HOSTNAME=postgres",
  "      - DB_USERNAME=postgres",
  "      - DB_PASSWORD=postgres",
  "      - DB_DATABASE_NAME=immich",
  "  postgres:",
  "    image: docker.io/tensorchord/pgvecto-rs:pg14-v0.2.0",
  "    container_name: immich-postgres",
  "    restart: unless-stopped",
  "    environment:",
  "      - POSTGRES_PASSWORD=postgres",
  "      - POSTGRES_USER=postgres",
  "      - POSTGRES_DB=immich",
  "    volumes:",
  "      - ./pgdata:/var/lib/postgresql/data",
].join("\n");

const MEDIA_COMPOSE = [
  "services:",
  "  jellyfin:",
  "    image: lscr.io/linuxserver/jellyfin:latest",
  "    container_name: jellyfin",
  "    restart: unless-stopped",
  "    ports:",
  '      - "8096:8096"',
  "    volumes:",
  "      - ./jellyfin/config:/config",
  "      - ./media:/data",
  "    environment:",
  "      - PUID=1000",
  "      - PGID=1000",
  "  radarr:",
  "    image: lscr.io/linuxserver/radarr:latest",
  "    container_name: radarr",
  "    restart: unless-stopped",
  "    ports:",
  '      - "7878:7878"',
  "    volumes:",
  "      - ./radarr/config:/config",
  "      - ./media:/data",
  "    environment:",
  "      - PUID=1000",
  "      - PGID=1000",
].join("\n");

const MONITORING_COMPOSE = [
  "services:",
  "  prometheus:",
  "    image: prom/prometheus:latest",
  "    container_name: prometheus",
  "    restart: unless-stopped",
  "    ports:",
  '      - "9090:9090"',
  "    volumes:",
  "      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro",
  "      - prometheus-data:/prometheus",
  "  grafana:",
  "    image: grafana/grafana:latest",
  "    container_name: grafana",
  "    restart: unless-stopped",
  "    ports:",
  '      - "3000:3000"',
  "    volumes:",
  "      - grafana-data:/var/lib/grafana",
  "    environment:",
  "      - GF_SECURITY_ADMIN_USER=admin",
  "volumes:",
  "  prometheus-data:",
  "  grafana-data:",
].join("\n");

interface ServiceSeed {
  name: string;
  image: string;
  port: string | null;
  cpuPercent: number;
  memoryMiB: number;
}

interface StackSeed {
  name: string;
  description: string;
  status: DemoStack["status"];
  tags: string[];
  updatedAt: string;
  composeYaml: string;
  services: ServiceSeed[];
}

function buildService(seed: ServiceSeed, running: boolean): DemoService {
  return {
    name: seed.name,
    image: seed.image,
    status: running ? "running" : "exited",
    port: seed.port,
    cpuPercent: running ? seed.cpuPercent : 0,
    memoryMiB: running ? seed.memoryMiB : 0,
    nominalCpuPercent: seed.cpuPercent,
    nominalMemoryMiB: seed.memoryMiB,
  };
}

function buildStack(seed: StackSeed): DemoStack {
  const running = seed.status === "active";
  return {
    name: seed.name,
    description: seed.description,
    status: seed.status,
    tags: [...seed.tags],
    services: seed.services.map((service) => buildService(service, running)),
    updatedAt: seed.updatedAt,
    composeYaml: seed.composeYaml,
  };
}

export function computeSummary(stacks: DemoStack[], peers: DemoPeer[]): DemoSummary {
  let cpuPercent = 0;
  let memoryUsedMiB = 0;
  let containersRunning = 0;
  let containersExited = 0;
  let stacksActive = 0;
  let stacksExited = 0;

  for (const stack of stacks) {
    if (stack.status === "active") stacksActive += 1;
    else stacksExited += 1;
    for (const service of stack.services) {
      if (service.status === "running") {
        containersRunning += 1;
        cpuPercent += service.cpuPercent;
        memoryUsedMiB += service.memoryMiB;
      } else {
        containersExited += 1;
      }
    }
  }

  return {
    cpuPercent: Math.round(cpuPercent * 10) / 10,
    memoryUsedMiB,
    memoryTotalMiB: DEMO_MEMORY_TOTAL_MIB,
    containersRunning,
    containersExited,
    stacksActive,
    stacksExited,
    peersOnline: peers.filter((peer) => peer.status === "online").length,
    peersTotal: peers.length,
  };
}

export function createSeedState(sessionId: string, now: Date = new Date()): DemoState {
  const nowMs = now.getTime();
  const createdAt = new Date(nowMs).toISOString();
  const at = (deltaMs: number): string => new Date(nowMs - deltaMs).toISOString();

  const node: DemoNode = {
    id: "6b2998a6-4d2a-4b10-88fc-94e8a912281f",
    name: "home-hub",
    url: "http://127.0.0.1:5010",
    fingerprint: "D781-1345-0C15-286A-FBE7-85FC-CEC8-5304",
    version: "v1.5.0",
    dockerMode: "rootless",
    peerProtocol: "v1",
  };

  const peers: DemoPeer[] = [
    {
      id: "09d64912-3efc-4011-a520-21fa6297dd06",
      name: "media-node",
      url: "http://127.0.0.1:5011",
      fingerprint: "0E41-00D6-764B-4C62-C5C0-1EA4-24A7-0D48",
      version: "v1.5.0",
      status: "online",
      latencyMs: 14,
      permissions: ["read", "write", "admin"],
      lastSeen: at(9 * SECOND),
    },
    {
      id: "2a62f0b1-1df0-4f6a-a4df-32f2c5ec11aa",
      name: "edge-node",
      url: "http://10.0.20.4:5001",
      fingerprint: "5F7C-2D0E-9A41-B8B0-7C2E-03C9-4E77-4A61",
      version: "v1.5.0",
      status: "online",
      latencyMs: 31,
      permissions: ["read"],
      lastSeen: at(21 * SECOND),
    },
  ];

  const stacks: DemoStack[] = [
    buildStack({
      name: "home-assistant",
      description: "Home automation hub for lights, climate and sensors.",
      status: "active",
      tags: ["home", "automation"],
      updatedAt: at(12 * MINUTE),
      composeYaml: HOME_ASSISTANT_COMPOSE,
      services: [
        {
          name: "home-assistant",
          image: "ghcr.io/home-assistant/home-assistant:stable",
          port: "8123",
          cpuPercent: 1.8,
          memoryMiB: 410,
        },
      ],
    }),
    buildStack({
      name: "immich",
      description: "Self-hosted photo and video library backed by Postgres with pgvecto-rs.",
      status: "exited",
      tags: ["media", "photos"],
      updatedAt: at(34 * MINUTE),
      composeYaml: IMMICH_COMPOSE,
      services: [
        {
          name: "immich-server",
          image: "ghcr.io/immich-app/immich-server:v1.119.0",
          port: "2283",
          cpuPercent: 3.4,
          memoryMiB: 980,
        },
        {
          name: "postgres",
          image: "docker.io/tensorchord/pgvecto-rs:pg14-v0.2.0",
          port: null,
          cpuPercent: 0.8,
          memoryMiB: 220,
        },
      ],
    }),
    buildStack({
      name: "media",
      description: "Movie and TV streaming with Jellyfin and Radarr.",
      status: "active",
      tags: ["media"],
      updatedAt: at(2 * HOUR),
      composeYaml: MEDIA_COMPOSE,
      services: [
        {
          name: "jellyfin",
          image: "lscr.io/linuxserver/jellyfin:latest",
          port: "8096",
          cpuPercent: 3.1,
          memoryMiB: 520,
        },
        {
          name: "radarr",
          image: "lscr.io/linuxserver/radarr:latest",
          port: "7878",
          cpuPercent: 0.6,
          memoryMiB: 160,
        },
      ],
    }),
    buildStack({
      name: "monitoring",
      description: "Metrics collection and dashboards for the home lab.",
      status: "active",
      tags: ["ops"],
      updatedAt: at(4 * HOUR),
      composeYaml: MONITORING_COMPOSE,
      services: [
        {
          name: "prometheus",
          image: "prom/prometheus:latest",
          port: "9090",
          cpuPercent: 1.1,
          memoryMiB: 140,
        },
        {
          name: "grafana",
          image: "grafana/grafana:latest",
          port: "3000",
          cpuPercent: 1.1,
          memoryMiB: 101,
        },
      ],
    }),
  ];

  const allActivity: DemoActivity[] = [
    {
      id: "seed-activity-1",
      at: at(5 * MINUTE),
      kind: "node",
      message: "Ping media-node · 14 ms over encrypted tunnel",
      tone: "ok",
    },
    {
      id: "seed-activity-2",
      at: at(12 * MINUTE),
      kind: "stack",
      message: "Started stack home-assistant",
      tone: "ok",
    },
    {
      id: "seed-activity-3",
      at: at(34 * MINUTE),
      kind: "stack",
      message: "Stopped stack immich",
      tone: "warn",
    },
    {
      id: "seed-activity-4",
      at: at(55 * MINUTE),
      kind: "node",
      message: "Paired edge-node · read access",
      tone: "ok",
    },
    {
      id: "seed-activity-5",
      at: at(70 * MINUTE),
      kind: "node",
      message: "Paired media-node · read, write, admin",
      tone: "ok",
    },
  ];
  const activity: DemoActivity[] = allActivity.slice(0, DEMO_MAX_ACTIVITY);

  const allAudit: McpAuditEntry[] = [
    {
      id: "seed-audit-1",
      at: at(9 * MINUTE),
      tool: "stack_list",
      node: "media-node",
      scope: "read",
      status: "ok",
      durationMs: 24,
    },
    {
      id: "seed-audit-2",
      at: at(26 * MINUTE),
      tool: "stack_restart",
      node: "edge-node",
      scope: "admin",
      status: "denied",
      durationMs: 18,
    },
  ];
  const mcpAudit: McpAuditEntry[] = allAudit.slice(0, DEMO_MAX_AUDIT);

  return {
    demo: {
      sessionId,
      simulated: true,
      resets: 0,
      createdAt,
    },
    node,
    peers,
    stacks,
    summary: computeSummary(stacks, peers),
    activity,
    mcpAudit,
  };
}
