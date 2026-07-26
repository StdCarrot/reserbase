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
            "tests/**/*.test.ts",
          ],
          exclude: [
            "**/node_modules/**",
            "**/*.integration.test.ts",
          ],
        },
      },
      {
        test: {
          exclude: ["**/node_modules/**"],
          name: "integration",
          include: ["**/*.integration.test.ts"],
        },
      },
    ],
  },
});
