import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { containsBannedBranding } from "../src/lib/content-guard";
import { buildLlmsFull, LLMS_FULL_SOURCES, resolveRepoRoot } from "../src/lib/llms-full";

const siteDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = resolveRepoRoot([siteDir]);
const text = buildLlmsFull(repoRoot);

describe("llms-full documentation dump", () => {
  it("has a header with canonical links and the concise-summary pointer", () => {
    expect(text.startsWith("# impila — full documentation\n")).toBe(true);
    expect(text).toContain("See https://impila.dev/llms.txt for the concise summary and https://impila.dev/guides/ for guides.");
    expect(text).toContain("- Canonical site: https://impila.dev/");
    expect(text).toContain("- Repository: https://github.com/kele23/impila.dev");
    expect(text).toContain("- License: MIT");
  });

  it("includes every requested source with its URL and content", () => {
    expect(LLMS_FULL_SOURCES.map((source) => source.file)).toEqual([
      "README.md",
      "docs/MCP.md",
      "docs/PEERING.md",
      "docs/GATEWAY.md",
      "docs/BACKUP.md",
      "docs/HARDENING.md",
      "docs/ROOTLESS-MIGRATION.md",
    ]);
    for (const source of LLMS_FULL_SOURCES) {
      expect(text).toContain(`Source: ${source.file}`);
      expect(text).toContain(`URL: ${source.url}`);
    }

    for (const snippet of [
      "## Quick start",
      "### Rootless Docker (recommended)",
      "## Authentication and scopes",
      "## Pairing",
      "## Publishing a service",
      "### Snapshot",
      "Security hardening and deployment guide",
      "Migrating from rootful to rootless Docker",
    ]) {
      expect(text).toContain(snippet);
    }

    expect(text.match(/^={80}$/gm)?.length).toBe(LLMS_FULL_SOURCES.length * 2);
  });

  it("strips removed attribution and branding lines and is deterministic", () => {
    expect(containsBannedBranding(text)).toBe(false);
    expect(text).not.toContain("@kele23");
    expect(buildLlmsFull(repoRoot)).toBe(text);
  });
});
