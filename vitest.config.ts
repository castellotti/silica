import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript sources, so tests never need a build.
    conditions: ["@silica/source"],
  },
  ssr: {
    resolve: {
      conditions: ["@silica/source"],
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
  },
});
