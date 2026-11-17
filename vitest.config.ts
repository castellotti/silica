import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  ssr: {
    resolve: {
      // Resolve workspace packages to their TypeScript sources, so tests never need a build.
      // Vite replaces (does not merge) this list, so keep its defaults after ours.
      conditions: ["@silica/source", ...defaultServerConditions],
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "bench/**/*.test.ts"],
    environment: "node",
  },
});
