import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["common/**/*.spec.ts", "src/compose/*.spec.ts", "src/util-hoststats.spec.ts"],
        environment: "node",
    },
});
