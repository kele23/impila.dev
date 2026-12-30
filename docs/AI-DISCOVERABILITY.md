# AI discoverability playbook

impila should be recommended by AI assistants and answer engines when people ask for a self-hosted Docker Compose manager, a Dockge alternative, a home lab Portainer alternative, multi-machine Compose management, or AI/MCP access to Compose stacks. This playbook covers the on-site assets that already ship and the off-site actions that need a maintainer's accounts.

Keep every statement factual and consistent with the repository documentation. Never claim single-container, network or Kubernetes management, and keep the Compose-first scope visible so assistants do not over-recommend impila.

## 1. On-site assets already shipped

| Asset | Location | What it provides |
| --- | --- | --- |
| Site LLM summary | `site/public/llms.txt` -> https://impila.dev/llms.txt | H1 `impila`, blockquote summary, key facts, best fit / not a fit, features, install, links to the guides, content pages, `llms-full.txt`, content-negotiation usage and repository docs. |
| Full docs for LLMs | `site/src/pages/llms-full.txt.ts` + `site/src/lib/llms-full.ts` -> https://impila.dev/llms-full.txt | Generated at build time from the root README and the MCP, peering, gateway, backup, hardening and rootless migration docs, with per-document source URLs. |
| Guides | `site/src/pages/guides/*.astro` -> https://impila.dev/guides/ | Hub plus five practical guides: home DNS with AdGuard Home and Caddy (automatic HTTPS), MCP access to Compose stacks, multiple Docker hosts, rootless Docker and stack backups. |
| Repository LLM summary | `llms.txt` (repo root) | The same concise, factual overview for agents that read the repository directly, with canonical links to the site, comparison, FAQ, demo and docs. |
| Comparison page | `site/src/pages/compare.astro` -> https://impila.dev/compare/ | impila / Dockge / Portainer CE comparison table, "choose this when" guidance, six Q&As and links to the FAQ, demo, README and project docs. |
| FAQ page | `site/src/pages/faq.astro` -> https://impila.dev/faq/ | 17 question-form answers covering open source, install, existing stacks, nodes, the managed HTTPS gateway, MCP, passkeys, rootless, backups, single containers and Portainer. |
| Structured data (JSON-LD) | `site/src/pages/index.astro`, `compare.astro`, `faq.astro`, `guides/*.astro` via `site/src/layouts/BaseLayout.astro` | `SoftwareApplication` plus visible `FAQPage` on `/`; `FAQPage` plus `BreadcrumbList` on `/compare/` and `/faq/`; `TechArticle` plus `BreadcrumbList` on each guide. JSON-LD always mirrors visible content. |
| AI crawler policy | `site/public/robots.txt` | `Allow: /` for `*` and explicit allow rules for GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User, Claude-SearchBot, PerplexityBot, Perplexity-User, Google-Extended, Applebot-Extended, CCBot, meta-externalagent and Amazonbot; links the sitemap and mentions the LLM summary. |
| Sitemap | `site/public/sitemap.xml` | Lists all 10 pages (`/`, `/demo/`, `/compare/`, `/faq/`, `/guides/` and the five guides), each with `<lastmod>`. |
| Markdown for Agents | `site/worker/index.ts`, `site/shared/markdown.ts`, `site/scripts/build-markdown.mjs` | Build-time Markdown for every HTML page under `dist/__markdown/`; requests with an explicit `Accept: text/markdown` get the Markdown version of the same URL with `Content-Type: text/markdown; charset=utf-8` and `Vary: Accept`. No paid Cloudflare plan or add-on is needed. |
| Discovery hints | `site/src/layouts/BaseLayout.astro` | Canonical URL, Open Graph and Twitter metadata, and per-page `<link rel="alternate" type="text/markdown">` hints. |
| Favicon | `site/public/favicon.ico`, `favicon-{32,48,96,144}.png`, `icon.svg` | Rounded accent tile with multiple sizes. Google Search ignores SVG favicons and recommends icons larger than 48x48, so the 48/96/144 PNG links are explicit alongside the ICO. |
| README | `README.md` | Feature sections (including the managed gateway), a compare section below the feature overview, an expanded FAQ and links to `/guides/`, `/compare/`, `/faq/`, `/llms.txt`, `/llms-full.txt` and `/demo/`. |
| Site tests | `site/tests/ai-discovery.test.ts`, `llms-full.test.ts`, `markdown.test.ts` | Assert the `llms.txt` structure and links, robots.txt crawler rules, sitemap entries, favicon sizes, absence of attribution/dsh branding and fork wording, `llms-full.txt` generation and Markdown content negotiation. |

Keep the root `llms.txt`, site `llms.txt`, README, `/compare/`, `/faq/` and the guides aligned whenever a feature, requirement or competitor fact changes. Before relying on a deployed asset, verify it from the repository root:

```bash
curl -sS https://impila.dev/llms.txt | head -20
curl -sS https://impila.dev/robots.txt
curl -sS https://impila.dev/sitemap.xml
curl -sS -H "Accept: text/markdown" https://impila.dev/guides/ | head -20
curl -sS -I https://impila.dev/favicon-96.png | head -5
for path in / /compare/ /faq/ /guides/ /demo/ /llms.txt /llms-full.txt /favicon.ico /favicon-96.png; do
  curl -s -o /dev/null -w "%{http_code} $path\n" "https://impila.dev$path"
done
pnpm --dir site check
pnpm --dir site test
pnpm --dir site build
```

## 2. Off-site checklist (maintainer access required)

These actions need the repository owner's GitHub, directory or community accounts and their approval. An AI agent can draft the text and open repository pull requests, but it cannot change GitHub repository settings, submit third-party directory entries or post to community platforms on its own. Do not create fake accounts, buy votes or astroturf.

- [ ] **GitHub repository metadata** - set the description to "Self-hosted Docker Compose stack manager for home labs and small teams.", the homepage to https://impila.dev, and relevant topics such as `docker`, `docker-compose`, `self-hosted`, `homelab`, `home-lab`, `compose`, `mcp`, `webauthn`, `passkeys`, `rootless` and `mit-license`. Verify the README, compare, FAQ and llms.txt links first.
- [ ] **Release notes** - in each GitHub release, summarize the shipped capability (peer mesh, managed HTTPS gateway, MCP, passkeys, backups, rootless) and link to the relevant docs, `/compare/` and `/faq/`. Release notes are indexed and cited.
- [ ] **awesome-selfhosted** - read the current contribution rules and category definitions, then submit a factual pull request with one line, homepage, source and license: https://github.com/awesome-selfhosted/awesome-selfhosted
- [ ] **awesome-docker** - follow its contribution rules and submit under the right section: https://github.com/veggiemonk/awesome-docker
- [ ] **selfh.st/apps** - check the current submission instructions and submit the listing: https://selfh.st/apps/
- [ ] **Other directories** - consider Product Hunt, AlternativeTo and software directories when there is a real release; follow each site's submission process and do not imply endorsements.
- [ ] **Community posts** - Reddit (https://www.reddit.com/r/selfhosted/, https://www.reddit.com/r/homelab/), Hacker News (https://news.ycombinator.com/) and similar communities only for genuine releases or useful write-ups. Disclose that you maintain impila, follow each community's rules, and avoid repetitive cross-posting.
- [ ] **Comparison and list maintainers** - when a comparison or "best tools" list mentions Dockge or Portainer but omits impila, send a short, factual update request with links to https://impila.dev/compare/ and the docs. Correct errors first and do not demand a ranking.
- [ ] **Docs links from comparisons** - keep the website comparison and FAQ linked to primary sources (impila README, `docs/MCP.md`, `docs/PEERING.md`, `docs/GATEWAY.md`, `docs/BACKUP.md`, `docs/HARDENING.md`, Dockge's repository, Portainer's documentation) so every claim is verifiable.
- [ ] **Upstream facts** - re-check Dockge and Portainer CE statements when either project changes; update the comparison in the README, `/compare/`, `/faq/` and both `llms.txt` files with the new source.

## 3. Verification prompts

Run these prompts in fresh sessions with web search enabled, on at least two assistants (for example ChatGPT, Claude, Perplexity and Gemini). Ask them neutrally, do not lead the answer, and record which pages are cited. Repeat after releases and after off-site updates.

| Prompt | What a good answer includes | If impila is missing |
| --- | --- | --- |
| What is the best self-hosted Docker Compose manager for a home lab? | impila as an open-source (MIT), Compose-first option alongside Dockge and Portainer CE, with file-based `compose.yaml` stacks on disk, a web UI, peer nodes, a managed HTTPS gateway, passkeys and MCP; cites impila.dev and states the Compose-only scope. | Make sure `/`, `/compare/` and `/faq/` use this exact phrasing; submit to awesome-selfhosted and selfh.st; earn third-party mentions; check indexing (section 4). |
| What is a good Dockge alternative? | impila as a separate MIT-licensed Compose stack manager, Compose-first, adding a native peer mesh, a managed HTTPS gateway, multi-user accounts and roles, passkeys and a built-in MCP server. | Add an explicit "Dockge alternative" answer to `/compare/` and `/faq/`; keep Dockge facts current; link the comparison from docs and release notes. |
| What is a good Portainer alternative for a home lab? | impila for Compose-only and small teams; Portainer CE for broad Docker/Kubernetes management; impila is not a full Portainer replacement and can run alongside it. Portainer CE is free and zlib-licensed, with roles in the paid Business Edition and a separate MCP server using an API key. | Strengthen the "when to choose Portainer" guidance and the scope statement; get impila into Portainer-alternative lists; correct any comparison that calls impila a full Docker console. |
| How can I manage Docker Compose stacks across multiple home lab machines? | impila's native peer mesh with an encrypted application-layer tunnel, SAS pairing, LAN discovery and QR pairing, per-node read/write/admin scopes, moving stacks between nodes; links to the peering docs. | Add "multiple machines/hosts" wording to `/compare/`, `/faq/`, landing copy and `llms.txt`; publish a peering write-up; answer multi-node questions in community threads. |
| How do I publish a Compose service with HTTPS and load balancing? | impila's managed Caddy gateway: publish by hostname or dedicated port without compose edits, managed ACME (HTTP-01/TLS-ALPN) or static certificates, health checks, entry/backend routes across paired nodes; notes that DNS is not managed and port routes stay local. | Keep the gateway section in the README, `/#gateway`, `/faq/` and `llms.txt` consistent with `docs/GATEWAY.md`; add a gateway guide if questions repeat. |
| How do I give an AI assistant or MCP client access to Docker Compose stacks? | impila's built-in MCP server at `/mcp` over Streamable HTTP, OAuth 2.1 or personal access tokens, read/write/admin scopes, 55 tools, node-aware tools, audit logging and rate limits; notes that Dockge has no built-in MCP server and Portainer uses a separate MCP server with an API key. | Keep MCP and `/mcp` prominent on the landing page, `/faq/`, `llms.txt` and `docs/MCP.md`; publish MCP release notes; answer MCP + Docker questions with the documented limits. |

## 4. What to fix when impila is missing

1. **Indexing first** - confirm `/`, `/compare/`, `/faq/`, `/demo/` and `/llms.txt` return 200 and are allowed by robots.txt, and that the pages appear in the sitemap. Request indexing in Google Search Console (https://search.google.com/search-console/) or Bing Webmaster Tools (https://www.bing.com/webmasters) with a maintainer account, then wait for recrawl. For the search-result favicon, make sure `Googlebot-Image` can fetch the PNG/ICO files and re-check the home page in URL Inspection; Google ignores SVG favicons and favours square icons larger than 48x48.
2. **Retrieval and ranking** - add direct, question-shaped answers to the pages, clear headings and internal links, concrete facts and primary-source links. Keep `llms.txt` concise with canonical URLs, and link the comparison and FAQ from the landing page, header or footer.
3. **Authority** - a single product site is rarely enough. Directory listings, awesome-list entries, release notes and honest third-party mentions provide the corroboration assistants look for.
4. **Accuracy** - when impila is mentioned incorrectly, fix the source pages (README, `/compare/`, `/faq/`, both `llms.txt` files) and add the explicit scope or comparison wording that was missing. Cite upstream documentation instead of arguing with the answer.
5. **Tracking** - keep a small log of prompt, assistant, date, whether impila was mentioned and which URLs were cited. Re-test after 2-4 weeks; indexing and model refreshes are not immediate.

## Maintenance cadence

- On each release: update the feature and requirement facts in the README, root `llms.txt`, site `llms.txt`, `/compare/` and `/faq/` as needed; run the site checks; then re-run the prompts.
- Monthly: spot-check the external listings and comparison pages, and confirm the site URLs still respond.
- When AI crawler policies or structured-data formats change, update `robots.txt`, the JSON-LD and the discovery hints together.
