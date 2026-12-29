const EXCLUDED_PREFIXES = ["/api", "/mcp", "/oauth", "/.well-known", "/__markdown"];

function isExcludedPath(pathname: string): boolean {
  return EXCLUDED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** True when the Accept header explicitly lists text/markdown with a positive q value. */
export function acceptsMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  return accept.split(",").some((part) => {
    const [rawType, ...rawParams] = part.trim().split(";");
    if (rawType?.trim().toLowerCase() !== "text/markdown") return false;
    const qParam = rawParams.map((param) => param.trim()).find((param) => param.toLowerCase().startsWith("q="));
    if (!qParam) return true;
    const q = Number.parseFloat(qParam.slice(2));
    return Number.isFinite(q) && q > 0;
  });
}

/** Map an HTML route to its generated Markdown asset path, or null for assets and excluded routes. */
export function markdownAssetPathForRoute(pathname: string): string | null {
  let path = pathname.startsWith("/") ? pathname : `/${pathname}`;
  if (path.endsWith("/index.html")) {
    path = path.slice(0, -"index.html".length);
  } else if (path === "/index.html") {
    path = "/";
  } else if (path.endsWith(".html")) {
    path = path.slice(0, -".html".length);
  }
  if (isExcludedPath(path)) return null;
  const segments = path.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".." || segment.includes("."))) return null;
  if (segments.some((segment) => segment === "__markdown")) return null;
  return `/__markdown/${segments.length > 0 ? segments.join("/") : "index"}.md`;
}

export function appendVary(headers: Headers, value: string): void {
  const current = headers.get("Vary");
  if (!current) {
    headers.set("Vary", value);
    return;
  }
  const values = current.split(",").map((item) => item.trim()).filter(Boolean);
  if (values.some((item) => item === "*" || item.toLowerCase() === value.toLowerCase())) return;
  headers.set("Vary", [...values, value].join(", "));
}
