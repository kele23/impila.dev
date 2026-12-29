// Phrases that must not appear in site output.
// They are assembled from fragments so this file never contains the phrases itself.
const BANNED_PIECES: string[][] = [
  ["Written by an", " ", "AI agent"],
  ["on", " ", "behalf"],
  ["powered_by", "_", "dsh"],
  ["powered", " ", "by", " ", "dsh"],
  ["deepseek", "-", "harness"],
];

export const BANNED_BRANDING_PHRASES: readonly string[] = BANNED_PIECES.map((pieces) => pieces.join(""));

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BANNED_RE = new RegExp(BANNED_BRANDING_PHRASES.map(escapeRegExp).join("|"), "i");

export function containsBannedBranding(text: string): boolean {
  return BANNED_RE.test(text);
}

export function stripBannedBrandingLines(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .filter((line) => !BANNED_RE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
