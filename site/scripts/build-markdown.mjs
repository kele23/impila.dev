import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "node-html-parser";
import TurndownService from "turndown";

const HTML_SKIP = new Set(["404.html"]);

/** Map an HTML file path relative to dist/ to its Markdown file path. */
export function markdownOutputPath(relativeHtmlPath) {
  const relative = relativeHtmlPath.split(path.sep).join("/");
  if (!relative.endsWith(".html")) return null;
  if (HTML_SKIP.has(path.posix.basename(relative))) return null;
  let output = relative.slice(0, -".html".length);
  if (output === "index") return "index.md";
  if (output.endsWith("/index")) output = output.slice(0, -"/index".length);
  return `${output}.md`;
}

function metaContent(root, selector) {
  return root.querySelector(selector)?.getAttribute("content")?.trim() ?? "";
}

/** Convert one built HTML page into Markdown text with YAML frontmatter. */
export function renderMarkdownPage(html) {
  const root = parse(html, {
    blockTextElements: { script: true, noscript: true, style: true },
  });
  const title = root.querySelector("title")?.text.trim() ?? "";
  const description =
    metaContent(root, 'meta[name="description"]') || metaContent(root, 'meta[property="og:description"]');
  const image = metaContent(root, 'meta[property="og:image"]');
  const jsonLd = root
    .querySelectorAll('script[type="application/ld+json"]')
    .map((element) => element.text.trim())
    .filter(Boolean);

  for (const element of root.querySelectorAll(".site-header, .site-footer, .skip-link")) {
    element.remove();
  }

  let content = root.querySelector("main");
  if (content) {
    for (const element of content.querySelectorAll("nav, script, style, noscript, svg, .skip-link")) {
      element.remove();
    }
  } else {
    content = root.querySelector("body") ?? root;
    for (const element of content.querySelectorAll("header, footer, nav, script, style, noscript, svg, .skip-link")) {
      element.remove();
    }
  }

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
  });
  const markdown = turndown.turndown(content.innerHTML).trim();

  const frontmatter = ["---", `title: ${JSON.stringify(title)}`];
  if (description) frontmatter.push(`description: ${JSON.stringify(description)}`);
  if (image) frontmatter.push(`image: ${JSON.stringify(image)}`);
  frontmatter.push("---");

  const structured = jsonLd
    .map((block) => {
      let value = block;
      try {
        value = JSON.stringify(JSON.parse(block), null, 2);
      } catch {
        // Keep malformed structured data verbatim rather than dropping it.
      }
      return `\`\`\`json\n${value}\n\`\`\``;
    })
    .join("\n\n");

  return [frontmatter.join("\n"), markdown, structured].filter(Boolean).join("\n\n").trimEnd() + "\n";
}

function htmlFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...htmlFiles(full));
    else if (entry.endsWith(".html")) files.push(full);
  }
  return files;
}

/** Write dist/__markdown/<route>.md for every built HTML page except 404 pages. */
export function buildMarkdownFiles(distDir) {
  if (!existsSync(distDir)) throw new Error(`dist directory not found: ${distDir}`);
  const markdownDir = path.join(distDir, "__markdown");
  rmSync(markdownDir, { recursive: true, force: true });
  const written = [];
  for (const file of htmlFiles(distDir).sort()) {
    const relative = path.relative(distDir, file);
    const output = markdownOutputPath(relative);
    if (!output) continue;
    const html = readFileSync(file, "utf8");
    const target = path.join(markdownDir, output);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, renderMarkdownPage(html), "utf8");
    written.push(output);
  }
  return written;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(scriptDir, "../dist");
  const written = buildMarkdownFiles(distDir);
  console.log(`Generated ${written.length} Markdown files in dist/__markdown`);
}
