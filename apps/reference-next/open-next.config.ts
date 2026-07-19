import type { OpenNextConfig } from "@opennextjs/aws/types/open-next";

const nativePackages = [
  "better-sqlite3@12.11.1",
  "bindings@1.5.0",
  "file-uri-to-path@1.0.0",
];

if (process.arch !== "arm64" && process.arch !== "x64") {
  throw new Error(`Unsupported Lambda build architecture: ${process.arch}`);
}

const openNextConfig = {
  default: {
    install: {
      arch: process.arch,
      nodeVersion: process.versions.node,
      os: process.platform,
      packages: nativePackages,
    },
    runtime: "node",
    override: {
      cdnInvalidation: "dummy",
      converter: "aws-apigw-v2",
      incrementalCache: "dummy",
      queue: "dummy",
      tagCache: "dummy",
      wrapper: "aws-lambda",
    },
  },
} satisfies OpenNextConfig;

export default openNextConfig;
