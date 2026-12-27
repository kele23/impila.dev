import vue from "@astrojs/vue";
import { defineConfig } from "astro/config";

// https://astro.build/config
export default defineConfig({
  site: "https://implia.dev",
  output: "static",
  trailingSlash: "ignore",
  integrations: [vue()],
  vite: {
    server: {
      proxy: {
        // The Cloudflare Worker API runs next to Astro in development.
        "/api": { target: "http://127.0.0.1:8787", changeOrigin: true },
      },
    },
  },
});
