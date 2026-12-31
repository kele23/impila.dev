import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const siteRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(siteRoot, "..");
const dataSource = readFileSync(path.join(repoRoot, "docs/brand/impila/src/wordmark-data.mjs"), "utf8");
const partPaths = [...dataSource.matchAll(/"d": "([^"]+)"/g)].map((m) => m[1]);

function readSite(file: string): string {
  return readFileSync(path.join(siteRoot, file), "utf8");
}

describe("site brand wordmark", () => {
  it("uses the outlined impila paths with no live text", () => {
    const wordmark = readSite("src/components/Wordmark.vue");
    expect(partPaths).toHaveLength(2);
    expect(wordmark).not.toMatch(/<text\b|<tspan\b|font-family/);
    expect(wordmark).toContain('viewBox="0 0 4918.92 2048"');
    expect(wordmark).toContain('aria-hidden="true"');
    expect(wordmark.match(/<path\b/g)).toHaveLength(2);
    for (const d of partPaths) expect(wordmark).toContain(d);
  });

  it("renders the outlined wordmark in the header and demo console", () => {
    const brand = readSite("src/components/Brand.astro");
    expect(brand).toContain('import Wordmark from "./Wordmark.vue"');
    expect(brand).toContain("<Wordmark class=\"brand__word\" />");
    expect(brand).not.toMatch(/impil<span|brand__a/);
    const demo = readSite("src/components/demo/DemoConsole.vue");
    expect(demo).toContain('import Wordmark from "../Wordmark.vue"');
    expect(demo).toContain("<Wordmark class=\"brand__word\" />");
    expect(demo).not.toMatch(/impil<span|brand__a/);
    expect(demo).not.toMatch(/<text\b/);
  });

  it("keeps no live-text wordmark styling", () => {
    const css = readSite("src/styles/global.css");
    expect(css).not.toContain(".brand__a");
    expect(css).not.toMatch(/\.brand__word\s*\{[^}]*font-weight/);
    const demoCss = readSite("src/styles/demo.css");
    expect(demoCss).not.toMatch(/\.console-brand \.brand__word\s*\{[^}]*letter-spacing/);
  });

  it("keeps the mark asset as vector paths", () => {
    const mark = readFileSync(path.join(siteRoot, "public/brand/mark.svg"), "utf8");
    expect(mark).toContain('viewBox="0 0 48 48"');
    expect(mark).toContain('width="48" height="48"');
    expect(mark).not.toMatch(/<text\b/);
  });
});
