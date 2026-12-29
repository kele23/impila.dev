import { fileURLToPath } from "node:url";
import type { APIRoute } from "astro";
import { buildLlmsFull, resolveRepoRoot } from "../lib/llms-full";

export const prerender = true;

export const GET: APIRoute = () => {
  const repoRoot = resolveRepoRoot([fileURLToPath(new URL("../../../", import.meta.url))]);
  return new Response(buildLlmsFull(repoRoot), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
};
