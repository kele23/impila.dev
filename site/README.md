# impila.dev

Public marketing site and interactive demo for impila, built with Astro, Vue and a Cloudflare Worker.

## What is in this directory

- **Landing page** (`src/pages/index.astro`, `src/styles/landing.css`) - product story, feature sections, peer mesh diagram, security, MCP and install instructions.
- **Live demo** (`src/pages/demo.astro`, `src/components/demo/`, `src/styles/demo.css`) - a console with Dashboard, Stacks, Nodes and MCP tabs. Its topbar, tab strip, stat strip, stack rows, quick-action grid and node key/value panel follow the real app components and tokens; the `Recent activity` panel is a clearly marked demo preview of a possible future impila feature.
- **Fake backend** (`worker/`, `shared/demo.ts`) - Cloudflare Worker + Durable Object with a seeded home lab. No Docker, no real hosts and no credentials are involved.
- **Home lab guides** (`src/pages/guides/`, `src/components/GuideCode.astro`, guide styles in `src/styles/content.css`) - a guides hub and five step-by-step guides: AdGuard Home and Caddy DNS, MCP access, multiple Docker hosts, rootless Docker and stack backups. Each guide uses TechArticle and BreadcrumbList JSON-LD.
- **AI discovery** (`src/pages/compare.astro`, `src/pages/faq.astro`, `src/styles/content.css`, `public/llms.txt`, `public/robots.txt`, `public/sitemap.xml`) - comparison table, FAQ with JSON-LD, and the llms.txt summary for AI assistants. `src/pages/llms-full.txt.ts` and `src/lib/llms-full.ts` build the full documentation dump from the root README and docs at build time. Keep the facts aligned with the root README and root `llms.txt`; `tests/ai-discovery.test.ts` guards the public files.
- **Markdown for Agents** (`scripts/build-markdown.mjs`, `worker/index.ts`, `shared/markdown.ts`) - `build` writes `dist/__markdown/<route>.md` for every built HTML page except `404.html`, and the Worker negotiates GET/HEAD requests with an explicit `Accept: text/markdown` to those files with `Vary: Accept`. Example: `curl -H 'Accept: text/markdown' https://impila.dev/guides/`.
- **Brand assets** (`public/`) - Offset Panes mark, favicons, JetBrains Mono and product screenshots copied from `docs/brand/impila` and `docs/screenshots`.
- **Social image** (`public/og.png`) - 1200 x 630 Open Graph card.

The site has its own lockfile and is intentionally not part of the root pnpm workspace. The root repository and its tooling ignore `site/**`.

## Requirements

- Node.js 24
- pnpm 11
- A browser for manual checks; no Docker is needed.

## Local development

```bash
pnpm --dir site install
pnpm --dir site dev
```

`dev` starts Astro on <http://localhost:4321> and the Worker on <http://127.0.0.1:8787>; Vite proxies `/api` to the Worker. Opening the Astro URL is enough for the landing page, and the demo needs the Worker running.

For a production-like preview that serves both static assets and the API from the Worker:

```bash
pnpm --dir site build
pnpm --dir site preview
```

`preview` builds again and runs `wrangler dev` on <http://127.0.0.1:8787>. If `wrangler dev` is left running while `dist/` is rebuilt by another process, restart it when it starts returning 404; `preview` always starts a fresh server.

## Checks

```bash
pnpm --dir site check          # astro check, vue-tsc, worker tsc
pnpm --dir site test           # Vitest: demo engine, HTTP, AI discovery, Markdown and llms-full tests
pnpm --dir site build          # static assets into dist/
pnpm --dir site deploy:dry-run # build + bundle Worker without deploying
```

The site also has a dedicated GitHub Actions workflow in `.github/workflows/site-ci.yml`. The root CI ignores `site/**` on purpose so the app pipeline does not install the website toolchain.

## Fake backend

One Durable Object (`DemoSession`) is created per browser session id and stores the whole demo state. The id is a random UUID kept in `localStorage`, is validated by the Worker and is scoped to that browser only. State is deleted after 24 hours of inactivity through a Durable Object alarm.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/health` | Health probe |
| `GET` | `/api/demo/:sid` | Seed on first access and return the current state |
| `POST` | `/api/demo/:sid/actions` | Apply a stack or node action, or reset the demo |
| `POST` | `/api/demo/:sid/mcp` | Run one simulated MCP tool call |

Actions: `stack.start`, `stack.stop`, `stack.restart`, `peer.ping`, `demo.reset`. MCP tools: `nodes_list`, `stack_list`, `stack_logs`, `stack_restart`. Requests and responses are typed in `shared/demo.ts` and implemented in `worker/demo-engine.ts`.

The fake backend enforces read/admin token scopes and peer permissions (for example, `edge-node` only grants read access and rejects write tools). Tool-level denials still return HTTP 200 with `ok: false` and are written to `mcpAudit`; malformed requests return 4xx errors. Seed data lives in `worker/seed.ts`.

This is a public, unauthenticated demo. Keep it seed-only: do not add real credentials, real stack data or real Docker operations to this API.

## Deploying to Cloudflare Workers

`wrangler.jsonc` defines the Worker (`impila-site`), the static assets binding, the SQLite-backed `DemoSession` Durable Object and the asset routing. Deploy with:

```bash
pnpm --dir site exec wrangler login
pnpm --dir site deploy
```

Alternatively set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the environment and run `pnpm --dir site deploy` from the repository root. The Worker is served on the custom domains declared in `wrangler.jsonc`; `workers.dev` and preview URLs are disabled.

`.github/workflows/site-deploy.yml` deploys automatically on pushes to `main` once the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are configured. Without those secrets the workflow succeeds with a notice and skips the deploy step, so forks and fresh clones are not blocked.

### Custom domains (`impila.dev` and `www.impila.dev`)

`wrangler.jsonc` declares both `impila.dev` and `www.impila.dev` as custom-domain routes. The zone `impila.dev` must be active in the Cloudflare account that owns the Worker, with the registrar pointing at Cloudflare's nameservers; a deploy then attaches the domains and creates their DNS records.

Requests to `www.impila.dev` answer with a `301` redirect to the same path and query on `https://impila.dev`; the apex serves the site. The Worker handles the redirect, so it also applies to API and asset paths.

No application secrets or runtime environment variables are required. The custom-domain step must happen in the Cloudflare account that holds the `impila.dev` zone; it cannot be done from this repository alone.

## Editing content

- Landing copy and sections: `src/pages/index.astro` and `src/styles/landing.css`.
- Guides and shared content styles: `src/pages/guides/`, `src/components/GuideCode.astro` and `src/styles/content.css`.
- Demo seed stacks, nodes and activity: `worker/seed.ts`; action and MCP semantics: `worker/demo-engine.ts` and its tests in `tests/`.
- Shared API contract: `shared/demo.ts`.
- Brand tokens and shared chrome: `src/styles/global.css`; demo console styles: `src/styles/demo.css`.

Brand rules stay as documented in `docs/brand/impila/README.md`: lowercase `impila`, Offset Panes mark, the outlined `impila` wordmark (`src/components/Wordmark.vue`), Direction A Console palette and JetBrains Mono for machine text.
