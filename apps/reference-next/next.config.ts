import { resolve } from "node:path";

import type { NextConfig } from "next";

const workspaceRoot = resolve(import.meta.dirname, "../..");

const nextConfig: NextConfig = {
  env: {
    RESERBASE_REFERENCE_FIXTURE_BUILD: process.env.RESERBASE_REFERENCE_FIXTURE_BUILD === "1" ? "1" : "0",
  },
  outputFileTracingIncludes: {
    "/*": ["./node_modules/better-sqlite3/**/*"],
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
