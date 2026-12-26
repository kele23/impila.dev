import { defineConfig } from "nitro";

export default defineConfig({
    preset: "node-server",
    serverDir: "server",
    features: { websocket: true },
    compressPublicAssets: true,
    traceDeps: ["@homebridge/node-pty-prebuilt-multiarch", "@louislam/sqlite3", "knex", "redbean-node"],
});
