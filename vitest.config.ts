import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: [ "frontend/src/**/*.spec.ts", "common/**/*.spec.ts" ],
        environment: "node",
    },
});
