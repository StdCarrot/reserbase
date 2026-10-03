import { resolve } from "node:path";

import type { NextConfig } from "next";

const workspaceRoot = resolve(import.meta.dirname, "../..");

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/*": [
      "./node_modules/better-sqlite3/**/*",
      "./node_modules/bindings/**/*",
      "./node_modules/file-uri-to-path/**/*",
    ],
  },
  outputFileTracingRoot: workspaceRoot,
  reactStrictMode: true,
  serverExternalPackages: ["oidc-provider", "typeorm"],
  skipTrailingSlashRedirect: true,
  turbopack: {
    root: workspaceRoot,
  },
};

export default nextConfig;
