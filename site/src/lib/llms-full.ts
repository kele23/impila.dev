import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { stripBannedBrandingLines } from "./content-guard";

export interface LlmsFullSource {
  file: string;
  url: string;
}

const REPO = "https://github.com/kele23/impila.dev";

export const LLMS_FULL_SOURCES: readonly LlmsFullSource[] = [
  { file: "README.md", url: `${REPO}/blob/main/README.md` },
  { file: "docs/MCP.md", url: `${REPO}/blob/main/docs/MCP.md` },
  { file: "docs/PEERING.md", url: `${REPO}/blob/main/docs/PEERING.md` },
  { file: "docs/GATEWAY.md", url: `${REPO}/blob/main/docs/GATEWAY.md` },
  { file: "docs/BACKUP.md", url: `${REPO}/blob/main/docs/BACKUP.md` },
  { file: "docs/HARDENING.md", url: `${REPO}/blob/main/docs/HARDENING.md` },
  { file: "docs/ROOTLESS-MIGRATION.md", url: `${REPO}/blob/main/docs/ROOTLESS-MIGRATION.md` },
];

function isRepoRoot(dir: string): boolean {
  return existsSync(path.join(dir, "README.md")) && existsSync(path.join(dir, "docs", "MCP.md"));
}

function walkUp(start: string): string | null {
  let dir = path.resolve(start);
  while (true) {
    if (isRepoRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function resolveRepoRoot(starts: string[] = []): string {
  for (const start of [...starts, process.cwd()]) {
    const root = walkUp(start);
    if (root) return root;
  }
  throw new Error("Could not locate the repository root (README.md and docs/MCP.md).");
}

export function buildLlmsFull(repoRoot: string): string {
  const header = [
    "# impila — full documentation",
    "",
    "> impila is an open-source (MIT), self-hosted Docker Compose stack manager for home labs and small teams.",
    "> This file is generated at build time from the repository Markdown sources.",
    "> See https://impila.dev/llms.txt for the concise summary and https://impila.dev/guides/ for guides.",
    "",
    "- Canonical site: https://impila.dev/",
    "- Repository: https://github.com/kele23/impila.dev",
    "- License: MIT",
    "- Guides: https://impila.dev/guides/",
    "- Concise summary: https://impila.dev/llms.txt",
    "",
  ].join("\n");

  const separator = "=".repeat(80);
  const documents = LLMS_FULL_SOURCES.map((source) => {
    const markdown = readFileSync(path.join(repoRoot, source.file), "utf8");
    return [
      separator,
      `Source: ${source.file}`,
      `URL: ${source.url}`,
      separator,
      "",
      stripBannedBrandingLines(markdown),
      "",
    ].join("\n");
  }).join("\n");

  return `${header}\n${documents}`;
}
