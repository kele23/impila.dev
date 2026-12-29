import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acceptsMarkdown, appendVary, markdownAssetPathForRoute } from "../shared/markdown";
import worker from "../worker/index";
import type { Env } from "../worker/index";
import { buildMarkdownFiles, markdownOutputPath, renderMarkdownPage } from "../scripts/build-markdown.mjs";

const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

const HTML_PAGE =
  '<!doctype html><html><head><title>Compare</title></head><body><header class="site-header">Site header</header><main><h1>Compare</h1><p>Hello</p></main><footer class="site-footer">Footer</footer></body></html>';
const MARKDOWN_PAGE = '---\ntitle: "Compare"\n---\n\n# Compare\n\nHello\n';

interface Asset {
  body: string;
  contentType: string;
  cacheControl?: string;
}

function createEnv(assets: Record<string, Asset>) {
  let assetFetches = 0;
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        assetFetches += 1;
        const url = new URL(request.url);
        const asset = assets[url.pathname];
        if (!asset) {
          return new Response("<!doctype html><title>Not found</title>", {
            status: 404,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        const headers = new Headers({ "Content-Type": asset.contentType });
        if (asset.cacheControl) headers.set("Cache-Control", asset.cacheControl);
        headers.set("X-Frame-Options", "SAMEORIGIN");
        return new Response(request.method === "HEAD" ? null : asset.body, { status: 200, headers });
      },
    },
    DEMO_SESSION: {} as unknown as DurableObjectNamespace,
  };
  return { env: env as unknown as Env, getAssetFetches: () => assetFetches };
}

function pageAssets(): Record<string, Asset> {
  return {
    "/": { body: HTML_PAGE, contentType: "text/html; charset=utf-8", cacheControl: "public, max-age=600" },
    "/compare/": {
      body: HTML_PAGE,
      contentType: "text/html; charset=utf-8",
      cacheControl: "public, max-age=600",
    },
    "/fallback/": { body: HTML_PAGE, contentType: "text/html; charset=utf-8" },
    "/mcp": { body: HTML_PAGE, contentType: "text/html; charset=utf-8" },
    "/__markdown/index.md": {
      body: MARKDOWN_PAGE,
      contentType: "text/markdown; charset=utf-8",
      cacheControl: "public, max-age=600",
    },
    "/__markdown/compare.md": {
      body: MARKDOWN_PAGE,
      contentType: "text/markdown; charset=utf-8",
      cacheControl: "public, max-age=600",
    },
    "/__markdown/mcp.md": {
      body: MARKDOWN_PAGE,
      contentType: "text/markdown; charset=utf-8",
    },
  };
}

function request(pathname: string, accept?: string, method = "GET"): Request {
  const headers = new Headers();
  if (accept !== undefined) headers.set("Accept", accept);
  return new Request(`https://impila.dev${pathname}`, { method, headers });
}

describe("Markdown for Agents helper functions", () => {
  it("triggers only on an explicit text/markdown accept with a positive q", () => {
    expect(acceptsMarkdown("text/markdown")).toBe(true);
    expect(acceptsMarkdown("text/markdown;q=0.8")).toBe(true);
    expect(acceptsMarkdown("TEXT/MARKDOWN; charset=utf-8")).toBe(true);
    expect(acceptsMarkdown("text/html, text/markdown;q=0.5")).toBe(true);
    expect(acceptsMarkdown("text/markdown;q=0")).toBe(false);
    expect(acceptsMarkdown("text/markdown;q=0.000")).toBe(false);
    expect(acceptsMarkdown("text/html")).toBe(false);
    expect(acceptsMarkdown(BROWSER_ACCEPT)).toBe(false);
    expect(acceptsMarkdown("*/*")).toBe(false);
    expect(acceptsMarkdown(null)).toBe(false);
  });

  it("normalizes routes and skips assets and excluded prefixes", () => {
    expect(markdownAssetPathForRoute("/")).toBe("/__markdown/index.md");
    expect(markdownAssetPathForRoute("/compare")).toBe("/__markdown/compare.md");
    expect(markdownAssetPathForRoute("/compare/")).toBe("/__markdown/compare.md");
    expect(markdownAssetPathForRoute("/compare/index.html")).toBe("/__markdown/compare.md");
    expect(markdownAssetPathForRoute("/index.html")).toBe("/__markdown/index.md");
    expect(markdownAssetPathForRoute("/guides/")).toBe("/__markdown/guides.md");
    expect(markdownAssetPathForRoute("/guides/home-dns-server-caddy/")).toBe(
      "/__markdown/guides/home-dns-server-caddy.md",
    );
    expect(markdownAssetPathForRoute("/favicon.ico")).toBeNull();
    expect(markdownAssetPathForRoute("/llms.txt")).toBeNull();
    expect(markdownAssetPathForRoute("/sitemap.xml")).toBeNull();
    expect(markdownAssetPathForRoute("/api")).toBeNull();
    expect(markdownAssetPathForRoute("/api/health")).toBeNull();
    expect(markdownAssetPathForRoute("/apiary")).toBe("/__markdown/apiary.md");
    expect(markdownAssetPathForRoute("/mcp")).toBeNull();
    expect(markdownAssetPathForRoute("/oauth/token")).toBeNull();
    expect(markdownAssetPathForRoute("/.well-known/oauth-authorization-server")).toBeNull();
    expect(markdownAssetPathForRoute("/__markdown/compare.md")).toBeNull();
    expect(markdownAssetPathForRoute("/guides/../compare/")).toBeNull();
  });

  it("appends Vary without duplicating values", () => {
    const headers = new Headers();
    appendVary(headers, "Accept");
    expect(headers.get("Vary")).toBe("Accept");
    appendVary(headers, "Accept");
    expect(headers.get("Vary")).toBe("Accept");

    const existing = new Headers({ Vary: "Accept-Encoding" });
    appendVary(existing, "Accept");
    expect(existing.get("Vary")).toBe("Accept-Encoding, Accept");

    const wildcard = new Headers({ Vary: "*" });
    appendVary(wildcard, "Accept");
    expect(wildcard.get("Vary")).toBe("*");
  });
});

describe("Worker Markdown content negotiation", () => {
  it("serves Markdown for Accept: text/markdown with the right headers", async () => {
    const { env } = createEnv(pageAssets());
    const response = await worker.fetch(request("/compare/", "text/markdown"), env);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("vary")).toContain("Accept");
    expect(response.headers.get("cache-control")).toBe("public, max-age=600");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("strict-transport-security")).toBeTruthy();
    expect(await response.text()).toBe(MARKDOWN_PAGE);
  });

  it("normalizes the route for both trailing and non-trailing slash requests", async () => {
    const { env } = createEnv(pageAssets());
    for (const pathname of ["/", "/compare", "/compare/"]) {
      const response = await worker.fetch(request(pathname, "text/markdown"), env);
      expect(response.headers.get("content-type"), pathname).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("vary"), pathname).toContain("Accept");
    }
  });

  it("serves HTML for browser Accept headers and Accept: */*, with Vary: Accept", async () => {
    for (const accept of [BROWSER_ACCEPT, "*/*", "text/html"]) {
      const { env, getAssetFetches } = createEnv(pageAssets());
      const response = await worker.fetch(request("/compare/", accept), env);
      expect(response.headers.get("content-type"), accept).toBe("text/html; charset=utf-8");
      expect(response.headers.get("vary"), accept).toContain("Accept");
      expect(await response.text(), accept).toContain("<main>");
      expect(getAssetFetches(), accept).toBe(1);
    }
  });

  it("falls back to the HTML asset when the Markdown asset is missing", async () => {
    const { env, getAssetFetches } = createEnv(pageAssets());
    const response = await worker.fetch(request("/fallback/", "text/markdown"), env);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("vary")).toContain("Accept");
    expect(await response.text()).toContain("<main>");
    expect(getAssetFetches()).toBe(2);
  });

  it("supports HEAD for negotiated Markdown", async () => {
    const { env } = createEnv(pageAssets());
    const response = await worker.fetch(request("/compare/", "text/markdown", "HEAD"), env);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("vary")).toContain("Accept");
    expect(await response.text()).toBe("");
  });

  it("does not negotiate API routes or excluded paths", async () => {
    const { env, getAssetFetches } = createEnv(pageAssets());
    const health = await worker.fetch(request("/api/health", "text/markdown"), env);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(getAssetFetches()).toBe(0);

    const mcp = await worker.fetch(request("/mcp", "text/markdown"), env);
    expect(mcp.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await mcp.text()).toContain("<main>");
    expect(getAssetFetches()).toBe(1);
  });
});

describe("Markdown build script", () => {
  const sampleHtml = [
    "<!doctype html><html><head>",
    "<title>Test page</title>",
    '<meta name="description" content="A test description">',
    '<meta property="og:image" content="https://impila.dev/og.png">',
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"TechArticle","headline":"Hello"}</script>',
    "</head><body>",
    '<a class="skip-link" href="#main">Skip to content</a>',
    '<header class="site-header"><nav><a href="/">Home</a></nav></header>',
    "<main>",
    '<header class="content-head"><h2>Section heading</h2></header>',
    "<h1>Hello</h1><p>Read the <a href=\"/guide/\">guide</a>.</p>",
    '<nav class="breadcrumb">Breadcrumb</nav>',
    '<svg><path d="M0 0"></path></svg>',
    '<script>alert("x")</script>',
    "<style>.x{color:red}</style>",
    "<noscript>Enable JS</noscript>",
    "</main>",
    '<footer class="site-footer">Footer text</footer>',
    "</body></html>",
  ].join("");

  it("maps HTML files to Markdown output paths", () => {
    expect(markdownOutputPath("index.html")).toBe("index.md");
    expect(markdownOutputPath("compare/index.html")).toBe("compare.md");
    expect(markdownOutputPath("guides/index.html")).toBe("guides.md");
    expect(markdownOutputPath("guides/home-dns-server-caddy/index.html")).toBe(
      "guides/home-dns-server-caddy.md",
    );
    expect(markdownOutputPath("404.html")).toBeNull();
    expect(markdownOutputPath("nested/404.html")).toBeNull();
    expect(markdownOutputPath("sitemap.xml")).toBeNull();
  });

  it("converts main content, strips page chrome and appends JSON-LD", () => {
    const markdown = renderMarkdownPage(sampleHtml);

    expect(markdown.startsWith("---\n")).toBe(true);
    expect(markdown).toContain('title: "Test page"');
    expect(markdown).toContain('description: "A test description"');
    expect(markdown).toContain('image: "https://impila.dev/og.png"');
    expect(markdown).toContain("# Hello");
    expect(markdown).toContain("## Section heading");
    expect(markdown).toContain("[guide](/guide/)");
    expect(markdown).not.toContain("Skip to content");
    expect(markdown).not.toContain("Home");
    expect(markdown).not.toContain("Breadcrumb");
    expect(markdown).not.toContain("Footer text");
    expect(markdown).not.toContain("alert");
    expect(markdown).not.toContain("Enable JS");
    expect(markdown).not.toContain("color:red");
    expect(markdown).not.toContain("<svg");
    expect(markdown).toMatch(/```json\n\{[\s\S]*"@type": "TechArticle"[\s\S]*\n```/);
  });

  it("writes Markdown files for built HTML pages and skips 404", () => {
    const dist = mkdtempSync(path.join(tmpdir(), "impila-markdown-"));
    try {
      mkdirSync(path.join(dist, "compare"), { recursive: true });
      mkdirSync(path.join(dist, "guides", "home-dns-server-caddy"), { recursive: true });
      writeFileSync(path.join(dist, "index.html"), sampleHtml);
      writeFileSync(path.join(dist, "404.html"), sampleHtml);
      writeFileSync(path.join(dist, "compare", "index.html"), sampleHtml);
      writeFileSync(path.join(dist, "guides", "home-dns-server-caddy", "index.html"), sampleHtml);

      const written = buildMarkdownFiles(dist);
      expect(written).toEqual([
        "compare.md",
        "guides/home-dns-server-caddy.md",
        "index.md",
      ]);
      expect(readFileSync(path.join(dist, "__markdown", "compare.md"), "utf8")).toContain("# Hello");
      expect(readFileSync(path.join(dist, "__markdown", "index.md"), "utf8")).toContain('title: "Test page"');
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
