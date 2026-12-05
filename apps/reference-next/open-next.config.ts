import type { OpenNextConfig } from "@opennextjs/aws/types/open-next";

if (process.arch !== "arm64" && process.arch !== "x64") {
  throw new Error(`Unsupported Lambda build architecture: ${process.arch}`);
}

const openNextConfig = {
  default: {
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
