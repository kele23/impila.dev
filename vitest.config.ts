import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: [
            "common/**/*.spec.ts",
            "server/**/*.spec.ts",
            "src/app/lib/*.spec.ts",
            "src/compose/*.spec.ts",
            "src/util-hoststats.spec.ts",
        ],
        environment: "node",
    },
});
