import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { compileOpenNextConfigNode } from "@opennextjs/aws/build/compileConfig";
import { describe, expect, test } from "vitest";

type LambdaProofResult = {
  readonly cacheOverrides: {
    readonly cdnInvalidation?: string;
    readonly incrementalCache?: string;
    readonly queue?: string;
    readonly tagCache?: string;
  };
  readonly anonymousHealth: {
    readonly cacheControl: string;
    readonly statusCode: number;
  };
  readonly firstHealth: {
    readonly body: string;
    readonly cacheControl: string;
    readonly composition: string;
    readonly contentType: string;
    readonly legacyComposition: string | null;
    readonly statusCode: number;
  };
  readonly page: {
    readonly body: string;
    readonly statusCode: number;
  };
  readonly runtime: {
    readonly cwd: string;
    readonly modules: string;
    readonly node: string;
    readonly sqliteVersion: string;
    readonly sqlitePackage: string;
    readonly sqliteBinding: string;
  };
  readonly secondHealth: {
    readonly body: string;
    readonly cacheControl: string;
    readonly composition: string;
    readonly contentType: string;
    readonly legacyComposition: string | null;
    readonly statusCode: number;
  };
};

const execFileAsync = promisify(execFile);
const appRoot = resolve(import.meta.dirname, "..");
const artifactRoot = process.env.RESERBASE_LAMBDA_ARTIFACT;
const generatedFunctionRoot = resolve(artifactRoot ?? appRoot, "server-functions/default");
const generatedHandlerPath = resolve(
  generatedFunctionRoot,
  "index.mjs",
);
const generatedConfigPath = resolve(
  generatedFunctionRoot,
  "apps/reference-next/open-next.config.mjs",
);
const nativeLambdaProof = String.raw`
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const handlerUrl = new URL(process.argv[1]);
const require = createRequire(new URL("apps/reference-next/package.json", handlerUrl));
const functionRoot = realpathSync(fileURLToPath(new URL(".", handlerUrl)));
const Database = require("better-sqlite3");
const database = new Database(":memory:");
const sqliteVersion = database.prepare("SELECT sqlite_version() AS version").get().version;
database.close();
const sqlitePackage = relative(functionRoot, dirname(require.resolve("better-sqlite3/package.json")));
const sqliteBinding = Object.keys(require.cache).map((file) => relative(functionRoot, file))
  .find((file) => file.startsWith(sqlitePackage + "/prebuilds/") && file.endsWith(".node"));

const generated = await import(process.argv[1]);
const generatedConfig = await import(process.argv[2]);

const apiGatewayV2Event = (path, requestId, authorized = false) => ({
  version: "2.0",
  routeKey: "$default",
  rawPath: path,
  rawQueryString: "",
  headers: {
    host: "reference.execute-api.us-east-1.amazonaws.com",
    "user-agent": "reserbase-lambda-proof",
    "x-forwarded-proto": "https",
    ...(authorized ? { authorization: "Bearer " + process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN } : {}),
  },
  requestContext: {
    accountId: "000000000000",
    apiId: "reference",
    domainName: "reference.execute-api.us-east-1.amazonaws.com",
    domainPrefix: "reference",
    http: {
      method: "GET",
      path,
      protocol: "HTTP/1.1",
      sourceIp: "127.0.0.1",
      userAgent: "reserbase-lambda-proof",
    },
    requestId,
    routeKey: "$default",
    stage: "$default",
    time: "15/Jul/2026:00:00:00 +0000",
    timeEpoch: 1_773_705_600_000,
  },
  isBase64Encoded: false,
});

const responseBody = (response) => response.isBase64Encoded
  ? Buffer.from(response.body, "base64").toString("utf8")
  : response.body;

const healthProof = (response) => ({
  body: responseBody(response),
  cacheControl: response.headers["cache-control"],
  composition: response.headers["x-reserbase-reference-composition"],
  contentType: response.headers["content-type"],
  legacyComposition: response.headers["x-reserbase-composition"] ?? null,
  statusCode: response.statusCode,
});

const [firstHealth, secondHealth, anonymousHealth, page] = await Promise.all([
  generated.handler(apiGatewayV2Event("/api/reserbase/health", "health-1", true)),
  generated.handler(apiGatewayV2Event("/api/reserbase/health", "health-2", true)),
  generated.handler(apiGatewayV2Event("/api/reserbase/health", "health-anonymous")),
  generated.handler(apiGatewayV2Event("/", "page-1")),
]);

process.stdout.write(JSON.stringify({
  anonymousHealth: {
    cacheControl: anonymousHealth.headers["cache-control"],
    statusCode: anonymousHealth.statusCode,
  },
  cacheOverrides: generatedConfig.default.default.override,
  firstHealth: healthProof(firstHealth),
  page: {
    body: responseBody(page),
    statusCode: page.statusCode,
  },
  runtime: {
    cwd: process.cwd(),
    modules: process.versions.modules,
    node: process.version,
    sqliteVersion,
    sqlitePackage,
    sqliteBinding,
  },
  secondHealth: healthProof(secondHealth),
}));
`;

describe("OpenNext AWS Lambda artifact", () => {
  test("loads the compiled configuration outside the reference application", async () => {
    const temporaryRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-open-next-config-",
    ));

    try {
      const compiledConfigPath = compileOpenNextConfigNode(
        resolve(appRoot, "open-next.config.ts"),
        temporaryRoot,
        [],
      );
      const configModule = await import(pathToFileURL(compiledConfigPath).href) as {
        default: {
          default: {
            runtime?: string;
          };
        };
      };

      expect(configModule.default.default.runtime).toBe("node");
    } finally {
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  test("invokes a self-contained function bundle outside the workspace", async () => {
    expect(artifactRoot, "Set RESERBASE_LAMBDA_ARTIFACT to the audited build output").toBeTruthy();
    expect(existsSync(generatedHandlerPath)).toBe(true);
    expect(existsSync(generatedConfigPath)).toBe(true);

    const temporaryRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-lambda-proof-",
    ));
    const isolatedFunctionRoot = join(temporaryRoot, "default");
    await cp(generatedFunctionRoot, isolatedFunctionRoot, {
      recursive: true,
      verbatimSymlinks: true,
    });
    const isolatedHandlerPath = resolve(isolatedFunctionRoot, "index.mjs");
    const isolatedConfigPath = resolve(
      isolatedFunctionRoot,
      "apps/reference-next/open-next.config.mjs",
    );
    try {
      const isolatedArtifacts = (await readdir(isolatedFunctionRoot, {
        recursive: true,
      })).map((path) => path.replaceAll("\\", "/"));
      const { stderr, stdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          nativeLambdaProof,
          pathToFileURL(isolatedHandlerPath).href,
          pathToFileURL(isolatedConfigPath).href,
        ],
        {
          cwd: isolatedFunctionRoot,
          encoding: "utf8",
          env: {
            HOME: temporaryRoot,
            TMPDIR: temporaryRoot,
            NODE_ENV: "production",
            AWS_EC2_METADATA_DISABLED: "true",
            NEXT_TELEMETRY_DISABLED: "1",
            RESERBASE_DATABASE_PATH: ":memory:",
            RESERBASE_OPERATIONAL_PROBE_TOKEN: randomBytes(32).toString("base64url"),
          },
          killSignal: "SIGKILL",
          maxBuffer: 2 * 1024 * 1024,
          timeout: 45_000,
        },
      );

      const result = JSON.parse(stdout) as LambdaProofResult;
      const expectedRuntimeDiagnostic = process.release.lts === undefined
        ? "oidc-provider WARNING: Unsupported runtime. Use Node.js v22.x LTS, or a later LTS release.\n"
        : "";

      expect({ firstHealth: result.firstHealth, stderr }).toEqual({
        firstHealth: expect.objectContaining({ statusCode: 200 }),
        stderr: expectedRuntimeDiagnostic,
      });
      expect(result.anonymousHealth.statusCode).toBe(404);
      expect(result.anonymousHealth.cacheControl.split(/,\s*/u)).toContain("no-store");
      expect(result.cacheOverrides).toMatchObject({
        cdnInvalidation: "dummy",
        incrementalCache: "dummy",
        queue: "dummy",
        tagCache: "dummy",
      });
      expect(JSON.parse(result.firstHealth.body)).toEqual({
        components: [{ name: "reference-database", status: "available" }],
      });
      expect(result.firstHealth.cacheControl).toBe("no-store");
      expect(result.firstHealth.contentType).toBe(
        "application/json; charset=utf-8",
      );
      expect(result.firstHealth.legacyComposition).toBeNull();
      expect(result.firstHealth.composition).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      expect(result.secondHealth).toEqual({
        ...result.firstHealth,
        composition: result.firstHealth.composition,
      });
      const expectedModuleAbi = process.version.startsWith("v22.")
        ? "127"
        : process.version.startsWith("v24.")
          ? "137"
          : process.versions.modules;
      const platform = process.platform === "linux" ? "linux(?:musl)?" : process.platform;
      expect(result.runtime).toMatchObject({
        cwd: await realpath(resolve(isolatedFunctionRoot, "apps/reference-next")),
        modules: expectedModuleAbi,
        node: process.version,
        sqliteVersion: "3.54.1",
        sqliteBinding: expect.stringMatching(new RegExp(
          `/better-sqlite3/prebuilds/${platform}-${process.arch}\\.node$`,
        )),
      });
      const nativeArtifacts = [
        `${result.runtime.sqlitePackage}/package.json`,
        `${result.runtime.sqlitePackage}/lib/index.js`,
        result.runtime.sqliteBinding,
      ];
      expect(isolatedArtifacts).toEqual(expect.arrayContaining(nativeArtifacts));
      for (const path of nativeArtifacts) {
        expect((await lstat(resolve(isolatedFunctionRoot, path))).isFile()).toBe(true);
      }

      expect(result.page.statusCode).toBe(200);
      expect(result.page.body).toContain("Reserbase reference host");
    } finally {
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  }, 60_000);
});
