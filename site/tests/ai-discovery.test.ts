import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { containsBannedBranding } from "../src/lib/content-guard";

const siteRoot = fileURLToPath(new URL("../", import.meta.url));
const publicDir = fileURLToPath(new URL("../public/", import.meta.url));

function readPublic(name: string): string {
  return readFileSync(`${publicDir}${name}`, "utf8");
}

const AI_CRAWLERS = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "PerplexityBot",
  "Perplexity-User",
  "Google-Extended",
  "Applebot-Extended",
  "CCBot",
  "meta-externalagent",
  "Amazonbot",
];

const GUIDE_URLS = [
  "https://impila.dev/guides/",
  "https://impila.dev/guides/home-dns-server-caddy/",
  "https://impila.dev/guides/docker-compose-mcp/",
  "https://impila.dev/guides/manage-multiple-docker-hosts/",
  "https://impila.dev/guides/rootless-docker/",
  "https://impila.dev/guides/backup-docker-compose-stacks/",
];

const LAST_MOD = "2026-12-30";

const TEXT_EXTENSIONS = new Set([
  ".astro",
  ".css",
  ".html",
  ".json",
  ".md",
  ".mjs",
  ".svg",
  ".ts",
  ".txt",
  ".vue",
  ".xml",
  ".yaml",
  ".yml",
]);

const SKIP_DIRS = new Set(["node_modules", ".astro", "dist"]);

function textFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      if (SKIP_DIRS.has(entry)) continue;
      files.push(...textFiles(full));
    } else if (stats.isFile() && TEXT_EXTENSIONS.has(path.extname(entry))) {
      files.push(full);
    }
  }
  return files;
}

describe("AI discovery public files", () => {
  it("serves an llms.txt summary with key facts and links", () => {
    const llms = readPublic("llms.txt");

    expect(llms.split("\n")[0]).toBe("# impila");
    expect(llms).toMatch(/^> \S/m);

    for (const heading of [
      "## Key facts",
      "## Best fit",
      "## Not a fit",
      "## Features",
      "## Install",
      "## Pages",
      "## Documentation",
    ]) {
      expect(llms).toContain(heading);
    }

    for (const url of [
      "https://impila.dev/compare/",
      "https://impila.dev/faq/",
      "https://impila.dev/demo/",
      "https://impila.dev/llms-full.txt",
      "https://github.com/kele23/impila.dev",
      "https://github.com/kele23/impila.dev/blob/main/docs/MCP.md",
      "https://github.com/kele23/impila.dev/blob/main/docs/PEERING.md",
      "https://github.com/kele23/impila.dev/blob/main/docs/GATEWAY.md",
      "https://github.com/kele23/impila.dev/blob/main/docs/BACKUP.md",
      ...GUIDE_URLS,
    ]) {
      expect(llms).toContain(url);
    }

    expect(llms).toContain("managed Caddy reverse proxy and load balancer");
    expect(llms).toContain("mkdir -p /opt/stacks /opt/impila");
    expect(llms).toContain("docker compose up -d");
    expect(llms).toContain("https://impila.dev/llms.txt");
    expect(llms).not.toMatch(/\bImpila\b/);
    expect(containsBannedBranding(llms)).toBe(false);
    expect(llms.trimEnd().split("\n").length).toBeLessThanOrEqual(150);
  });

  it("links larger favicon PNGs for Google Search", () => {
    const layout = readFileSync(path.join(siteRoot, "src", "layouts", "BaseLayout.astro"), "utf8");
    for (const [name, size] of [
      ["favicon-48.png", 48],
      ["favicon-96.png", 96],
      ["favicon-144.png", 144],
    ] as const) {
      const file = path.join(publicDir, name);
      expect(existsSync(file)).toBe(true);
      const bytes = readFileSync(file);
      expect(bytes.readUInt32BE(16)).toBe(size);
      expect(bytes.readUInt32BE(20)).toBe(size);
      expect(layout).toContain(`/${name}`);
    }
    expect(existsSync(path.join(publicDir, "favicon.ico"))).toBe(true);
  });

  it("does not describe impila as a Dockge fork", () => {
    const repoRoot = path.resolve(siteRoot, "..");
    const files = [
      ...textFiles(siteRoot).filter((file) => !file.includes(`${path.sep}tests${path.sep}`)),
      path.join(repoRoot, "README.md"),
      path.join(repoRoot, "llms.txt"),
      path.join(repoRoot, "docs", "AI-DISCOVERABILITY.md"),
      path.join(repoRoot, "docs", "CONTRIBUTING.md"),
      path.join(repoRoot, "docs", "SPRINTS.md"),
      path.join(repoRoot, "docs", "brand", "impila", "README.md"),
    ];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, `${path.relative(repoRoot, file)} mentions a Dockge fork`).not.toMatch(
        /fork of\s+\[?Dockge|Dockge fork|started as a fork|fork maintainer/i,
      );
    }
  });

  it("allows AI and search crawlers in robots.txt and references llms.txt", () => {
    const robots = readPublic("robots.txt");

    expect(robots).toContain("User-agent: *\nAllow: /");
    for (const bot of AI_CRAWLERS) {
      expect(robots).toContain(`User-agent: ${bot}\nAllow: /`);
    }
    expect(robots).toContain("# LLM-friendly summary: https://impila.dev/llms.txt");
    expect(robots).toMatch(/^Sitemap: https:\/\/impila\.dev\/sitemap\.xml$/m);
  });

  it("lists content and guide pages in sitemap.xml with lastmod", () => {
    const sitemap = readPublic("sitemap.xml");

    for (const loc of [
      "https://impila.dev/",
      "https://impila.dev/demo/",
      "https://impila.dev/compare/",
      "https://impila.dev/faq/",
      ...GUIDE_URLS,
    ]) {
      expect(sitemap).toContain(`<loc>${loc}</loc>`);
    }

    const urls = sitemap.match(/<url>[\s\S]*?<\/url>/g) ?? [];
    expect(urls.length).toBeGreaterThanOrEqual(10);
    for (const url of urls) {
      expect(url).toContain(`<lastmod>${LAST_MOD}</lastmod>`);
      expect(url).toMatch(/<changefreq>weekly<\/changefreq>|<changefreq>monthly<\/changefreq>/);
      expect(url).toMatch(/<priority>[01]\.\d<\/priority>/);
    }

    expect(sitemap).not.toContain("llms.txt");
    expect(sitemap).not.toContain("llms-full.txt");
  });

  it("contains no removed attribution or harness branding in site sources", () => {
    const checked = [
      path.join(siteRoot, "src", "components", "SiteFooter.astro"),
      path.join(siteRoot, "README.md"),
      path.join(publicDir, "llms.txt"),
    ];
    for (const file of checked) {
      expect(existsSync(file)).toBe(true);
    }

    const files = textFiles(siteRoot);
    expect(files.some((file) => file.endsWith("SiteFooter.astro"))).toBe(true);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(
        containsBannedBranding(text),
        `${path.relative(siteRoot, file)} contains a removed branding phrase`,
      ).toBe(false);
    }
  });

  it("contains no removed branding in built output when dist exists", () => {
    const dist = path.join(siteRoot, "dist");
    if (!existsSync(dist)) return;

    const files = textFiles(dist).filter((file) => !file.endsWith("pnpm-lock.yaml"));
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(
        containsBannedBranding(text),
        `${path.relative(siteRoot, file)} contains a removed branding phrase`,
      ).toBe(false);
    }
  });
});
