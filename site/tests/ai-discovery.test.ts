import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
      "https://github.com/kele23/impila.dev",
      "https://github.com/kele23/impila.dev/blob/main/docs/MCP.md",
      "https://github.com/kele23/impila.dev/blob/main/docs/PEERING.md",
      "https://github.com/kele23/impila.dev/blob/main/docs/BACKUP.md",
    ]) {
      expect(llms).toContain(url);
    }

    expect(llms).toContain("mkdir -p /opt/stacks /opt/impila");
    expect(llms).toContain("docker compose up -d");
    expect(llms).toContain("https://impila.dev/llms.txt");
    expect(llms).not.toMatch(/\bImpila\b/);
    expect(llms.trimEnd().endsWith("Written by an AI agent on behalf of @kele23.")).toBe(true);
    expect(llms.trimEnd().split("\n").length).toBeLessThanOrEqual(150);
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

  it("lists the new content pages in sitemap.xml", () => {
    const sitemap = readPublic("sitemap.xml");

    for (const loc of [
      "https://impila.dev/",
      "https://impila.dev/demo/",
      "https://impila.dev/compare/",
      "https://impila.dev/faq/",
    ]) {
      expect(sitemap).toContain(`<loc>${loc}</loc>`);
    }
  });
});
