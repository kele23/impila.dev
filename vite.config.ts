import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

// https://vite.dev/config/
export default defineConfig({
    server: {
        port: 5000,
    },
    define: {
        "FRONTEND_VERSION": JSON.stringify(process.env.npm_package_version),
        "IMPILA_RELEASE_VERSION": JSON.stringify(process.env.IMPILA_RELEASE_VERSION ?? ""),
    },
    plugins: [vue(), tailwindcss(), nitro()],
});
