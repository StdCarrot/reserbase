import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: [
      {
        find: /^@reserbase\/core$/,
        replacement: resolve(import.meta.dirname, "packages/core/src/index.ts"),
      },
    ],
  },
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "packages/**/test/**/*.test.ts",
            "packages/**/test/**/*.test.tsx",
            "tests/**/*.test.ts",
            "benchmarks/reference/test/**/*.test.ts",
          ],
          exclude: [
            "**/node_modules/**",
            "**/.pnpm-store/**",
            "**/*.browser.ts",
            "**/*.integration.test.ts",
          ],
        },
      },
      {
        test: {
          exclude: ["**/node_modules/**", "**/.pnpm-store/**", "**/*.browser.ts"],
          name: "integration",
          include: ["**/*.integration.test.ts"],
        },
      },
    ],
  },
});
