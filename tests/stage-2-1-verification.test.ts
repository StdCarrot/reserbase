import { existsSync } from "node:fs";
import { rm, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import {
  CORE_PUBLIC_PERMISSION_IDS,
} from "../packages/core/src/authorization/public-permission.js";
import {
  createOrganizationOperationScope,
  createSystemOperationScope,
} from "../packages/core/src/ports/operation-scope.js";
import { requireOrganizationContext } from "../packages/core/src/ports/organization-context.js";
import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS,
  CORE_OPERATION_IDS,
} from "../packages/server/src/operations/core-operation-catalog.js";
import {
  defineReserbaseExtension,
} from "../packages/server/src/extensions/extension-definition.js";
import { composeExtensionOpenApi } from "../packages/server/src/extensions/extension-openapi.js";
import { createPublicMountPaths } from "../packages/server/src/public-mount-paths.js";
import {
  STAGE_2_1_FIXTURE_SCENARIOS,
  STAGE_2_1_PRODUCTION_HOSTS,
  STAGE_2_1_READINESS_IDS,
  assertStage21Readiness,
  type Stage21HostObservation,
  type Stage21ReadinessObservation,
} from "../packages/testing/src/stage-2-1/readiness-matrix.js";
import {
  MINIMUM_RUNTIME_PUBLIC_PATHS,
  minimumRuntimeDockerCommand,
  prepareMinimumRuntimeSource,
} from "../scripts/verify-stage-2-1-minimum-runtime.mjs";
import {
  Stage21VerificationError,
  compareRepositoryStates,
  runStage21Verification,
} from "../scripts/verify-stage-2-1.mjs";
import { describe, expect, test } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "..");

async function exists(relativePath: string) {
  try {
    await stat(resolve(repositoryRoot, relativePath));
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

async function source(relativePath: string) {
  return readFile(resolve(repositoryRoot, relativePath), "utf8");
}

async function hostObservation(host: string): Promise<Stage21HostObservation> {
  const manifest = JSON.parse(await source(`examples/${host}/package.json`)) as {
    scripts?: Readonly<Record<string, string>>;
  };
  const browserCommand = manifest.scripts?.["test:browser"] ?? "";
  const browserFile = browserCommand.includes("representative-flows.browser.ts")
    ? "representative-flows.browser.ts"
    : "host-smoke.browser.ts";
  const sharedBrowserCommand = "node ../../scripts/verify-representative-scenarios.mjs"
    + ` --implementation ${host} --target postgres --surface browser`;
  const browserScript = browserCommand === sharedBrowserCommand
    ? await exists("scripts/verify-representative-scenarios.mjs")
      && (await source(`examples/${host}/test/release-scenarios.ts`))
        .includes('surface: "browser"')
    : !browserCommand.includes("agent-browser")
      && browserCommand.includes(browserFile)
      && await exists(`examples/${host}/test/browser/${browserFile}`);
  return Object.freeze({
    apiShim: await exists(`examples/${host}/app/api/reserbase/[[...path]]/route.ts`),
    browserScript,
    buildScript: manifest.scripts?.build === "next build",
    page: await exists(`examples/${host}/app/page.tsx`),
    startScript: manifest.scripts?.start === "next start",
  });
}

function extractApplicationResultCategories(value: string) {
  const declaration = value.match(
    /export type ApplicationResultCategory =([\s\S]*?);/,
  )?.[1] ?? "";
  return [...declaration.matchAll(/"([A-Z]+)"/g)].map((match) => match[1]!);
}

function extractServiceOperationIds(value: string) {
  return [...value.matchAll(/^\s{4}"([^"]+)": f\./gm)].map((match) => match[1]!);
}

function extractStringArray(value: string, declarationName: string) {
  const declaration = value.match(new RegExp(
    `const ${declarationName} = Object\\.freeze\\(\\[([\\s\\S]*?)\\] as const`,
  ))?.[1] ?? "";
  return [...declaration.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
}

function extractServiceContractOperationIds(value: string) {
  return [
    ...extractStringArray(value, "PREVIOUSLY_PROVEN_OPERATION_IDS"),
    ...extractStringArray(value, "CORRECTIVE_OPERATION_IDS"),
  ];
}

async function actualReadinessObservation(): Promise<Stage21ReadinessObservation> {
  const [serviceSource, serviceContractSource, mutationSource,
    idempotencySource, scopeSource,
    autoServiceSource, productionHostSource, agentBrowserSource,
    applicationResultSource] = await Promise.all([
    source("packages/server/src/operations/core-operation-services.ts"),
    source("packages/server/test/public-operation-service-contracts.test.ts"),
    source("packages/server/src/operations/public-mutation-executor.ts"),
    source("packages/core/src/ports/idempotency-store.ts"),
    source("packages/core/src/ports/operation-scope.ts"),
    source("examples/auto-service/src/extension.ts"),
    source("packages/testing/src/browser/production-host.ts"),
    source("packages/testing/src/browser/agent-browser.ts"),
    source("packages/core/src/ports/idempotency-store.ts"),
  ]);
  const transportBoundary = [
    serviceSource,
    mutationSource,
    idempotencySource,
    scopeSource,
  ].join("\n");
  const defaultMountPaths = createPublicMountPaths();
  const customMountPaths = createPublicMountPaths({
    apiPath: "/custom/api",
    administrationPath: "/custom/admin",
    caldavPath: "/custom/dav",
  });
  const extension = defineReserbaseExtension({ name: "readiness" });
  const organizationScope = createOrganizationOperationScope(
    requireOrganizationContext({
      principal: { kind: "anonymous" },
      organizationId: "organization-readiness",
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "readiness",
    }),
  );
  const systemScope = createSystemOperationScope({
    principal: { kind: "principal", principalId: "system-readiness" },
    requestId: "readiness",
  });
  const productionHosts = Object.fromEntries(await Promise.all(
    STAGE_2_1_PRODUCTION_HOSTS.map(async (host) => [
      host,
      await hostObservation(host),
    ]),
  ));
  const fixtureScenarios = [];
  for (const fixture of STAGE_2_1_FIXTURE_SCENARIOS) {
    if (await exists(`examples/${fixture}/test/reservation.test.ts`)) {
      fixtureScenarios.push(fixture);
    }
  }
  const migrationDialects = ["postgres", "mysql", "sqlite"] as const;
  const catalogAuthorizationMigrations = (await Promise.all(
    migrationDialects.map(async (dialect) => ({
      dialect,
      present: await exists(
        `packages/typeorm/src/migrations/${dialect}/0000000000010-catalog-authorization.ts`,
      ),
    })),
  )).filter(({ present }) => present).map(({ dialect }) => `${dialect}:10`);
  const systemOperationMigrations = (await Promise.all(
    migrationDialects.map(async (dialect) => ({
      dialect,
      present: await exists(
        `packages/typeorm/src/migrations/${dialect}/0000000000011-system-operation-records.ts`,
      ),
    })),
  )).filter(({ present }) => present).map(({ dialect }) => `${dialect}:11`);

  return {
    fixtureScenarios,
    catalogAuthorizationMigrations,
    systemOperationMigrations,
    permissionIds: CORE_PUBLIC_PERMISSION_IDS,
    operationCatalogIds: CORE_OPERATION_IDS,
    authorizationOperationIds: CORE_OPERATION_CATALOG
      .filter(({ authorization }) => authorization.alternatives.length > 0)
      .map(({ operationId }) => operationId),
    serviceOperationIds: extractServiceOperationIds(serviceSource),
    serviceContractOperationIds: extractServiceContractOperationIds(
      serviceContractSource,
    ),
    idempotencyRequirements: CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS,
    operationScopeKinds: [organizationScope.kind, systemScope.kind],
    applicationResultCategories: extractApplicationResultCategories(
      applicationResultSource,
    ),
    transportNeutral: !/(?:\bRequest\b|\bResponse\b|\bHeaders\b|https?:|\/api\/)/
      .test(transportBoundary),
    defaultMountPaths,
    customMountPathsShared: createPublicMountPaths(customMountPaths) === customMountPaths,
    extensionCapabilities: Object.keys(extension).filter((key) => key !== "name"),
    composedOpenApiAvailable: typeof composeExtensionOpenApi === "function",
    autoServiceUsesPublicDefinition:
      autoServiceSource.includes("defineReserbaseExtension")
      && autoServiceSource.includes("export const autoServiceExtension"),
    productionHosts,
    browserHarness: {
      accessibilitySnapshot: agentBrowserSource.includes('["snapshot"]'),
      batchBail: agentBrowserSource.includes('"batch", "--bail"'),
      capturedDiagnostics:
        agentBrowserSource.includes('["console"]')
        && agentBrowserSource.includes('["errors"]'),
      closeAlways:
        agentBrowserSource.includes("finally")
        && agentBrowserSource.includes('[...sharedArgs, "close"]'),
      isolatedDatabase:
        productionHostSource.includes("RESERBASE_DATABASE_PATH")
        && productionHostSource.includes("RESERBASE_DATABASE_NAMESPACE"),
      jsonOutput: agentBrowserSource.includes('"--json"'),
      localhostAllowlist: agentBrowserSource.includes('"--allowed-domains"'),
      temporaryPort: productionHostSource.includes("availablePort()"),
      uniqueSession: agentBrowserSource.includes("randomUUID()"),
    },
  };
}

describe("Stage 2.1 delivered readiness", () => {
  test("satisfies every non-browser readiness row from delivered paths", async () => {
    const rows = assertStage21Readiness(await actualReadinessObservation());

    expect(rows.map(({ id }) => id)).toEqual(STAGE_2_1_READINESS_IDS);
  });
});

type RepositoryState = Readonly<{
  trackedObjectIds: Buffer;
  trackedDiff: Buffer;
  untrackedPaths: Buffer;
}>;

function repositoryState(value: string): RepositoryState {
  return Object.freeze({
    trackedObjectIds: Buffer.from(`objects:${value}`),
    trackedDiff: Buffer.from(`diff:${value}`),
    untrackedPaths: Buffer.from(`untracked:${value}`),
  });
}

function verificationDependencies(options: {
  readonly results?: readonly Readonly<{
    exitCode: number;
    signal: NodeJS.Signals | null;
    stderr: string;
    stdout: string;
  }>[];
  readonly states?: readonly RepositoryState[];
  readonly signal?: "SIGINT" | "SIGTERM";
} = {}) {
  const states = [...(options.states ?? [repositoryState("same"), repositoryState("same")])];
  const results = [...(options.results ?? [{
    exitCode: 0,
    signal: null,
    stderr: "",
    stdout: "ok\n",
  }])];
  let signalListener: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
  const requests: unknown[] = [];
  return {
    requests,
    dependencies: {
      async captureState() {
        const state = states.shift();
        if (state === undefined) throw new Error("unexpected capture");
        return state;
      },
      async execute(request: { readonly abortSignal: AbortSignal }) {
        requests.push(request);
        if (options.signal !== undefined) {
          signalListener?.(options.signal);
          expect(request.abortSignal.aborted).toBe(true);
        }
        const result = results.shift();
        if (result === undefined) throw new Error("unexpected command");
        return result;
      },
      signals: {
        subscribe(listener: typeof signalListener) {
          signalListener = listener;
          return () => {
            signalListener = undefined;
          };
        },
      },
      writeStderr() {},
      writeStdout() {},
    },
  };
}

const command = Object.freeze({
  label: "verification command",
  command: "fake-command",
  arguments: ["--check"],
});

describe("Stage 2.1 verification runner", () => {
  test("preserves object IDs, tracked diff bytes, and the untracked manifest", async () => {
    const fake = verificationDependencies();
    const evidence = await runStage21Verification({
      commands: [command],
      dependencies: fake.dependencies,
      environment: {},
      repositoryRoot,
    });

    expect(evidence.hygiene).toEqual({
      trackedObjectIds: true,
      trackedDiff: true,
      untrackedPaths: true,
    });
    expect(evidence.commands).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  });

  test("reports command failures and captured diagnostics", async () => {
    const fake = verificationDependencies({ results: [{
      exitCode: 9,
      signal: null,
      stderr: "expected stderr",
      stdout: "expected stdout",
    }] });

    await expect(runStage21Verification({
      commands: [command],
      dependencies: fake.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(/expected stdout[\s\S]*expected stderr/),
    });
  });

  test("rejects each byte-level repository comparison failure", () => {
    const initial = repositoryState("initial");

    expect(compareRepositoryStates(initial, {
      ...initial,
      trackedObjectIds: Buffer.from("changed"),
    })).toMatchObject({ trackedObjectIds: false });
    expect(compareRepositoryStates(initial, {
      ...initial,
      trackedDiff: Buffer.from("changed"),
    })).toMatchObject({ trackedDiff: false });
    expect(compareRepositoryStates(initial, {
      ...initial,
      untrackedPaths: Buffer.from("changed"),
    })).toMatchObject({ untrackedPaths: false });
  });

  test("reports hygiene changes after command failure", async () => {
    const fake = verificationDependencies({
      states: [repositoryState("before"), repositoryState("after")],
      results: [{ exitCode: 4, signal: null, stderr: "failed", stdout: "" }],
    });

    await expect(runStage21Verification({
      commands: [command],
      dependencies: fake.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/exit code 4[\s\S]*repository state/);
  });

  test("forwards termination and retains the signal exit code", async () => {
    const fake = verificationDependencies({
      signal: "SIGTERM",
      results: [{ exitCode: 143, signal: "SIGTERM", stderr: "", stdout: "" }],
    });

    await expect(runStage21Verification({
      commands: [command],
      dependencies: fake.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 143,
      message: expect.stringContaining("SIGTERM"),
    });
  });
});

describe("minimum-runtime source and container contract", () => {
  test.skipIf(!existsSync(resolve(repositoryRoot, ".git")))(
    "overlays only the public T08 allowlist onto a clean archive",
    async () => {
      const prepared = await prepareMinimumRuntimeSource({
        environment: process.env,
        repositoryRoot,
      });
      try {
        expect(MINIMUM_RUNTIME_PUBLIC_PATHS).not.toContain("ai-docs");
        await expect(stat(resolve(
          prepared.sourceDirectory,
          "packages/testing/src/stage-2-1/readiness-matrix.ts",
        ))).resolves.toBeDefined();
        await expect(stat(resolve(prepared.sourceDirectory, "ai-docs"))).rejects
          .toMatchObject({ code: "ENOENT" });
        await expect(stat(resolve(prepared.sourceDirectory, "AGENTS.md"))).rejects
          .toMatchObject({ code: "ENOENT" });
        await expect(stat(resolve(prepared.sourceDirectory, "node_modules"))).rejects
          .toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(prepared.temporaryDirectory, { force: true, recursive: true });
      }
    },
  );

  test("uses a read-only source mount without a Docker socket", () => {
    const dockerCommand = minimumRuntimeDockerCommand(
      "/temporary/source",
      "minimum-runtime-test",
      {
        RESERBASE_MYSQL_PORT: "13306",
        RESERBASE_POSTGRES_PORT: "15432",
      },
    );
    const rendered = dockerCommand.arguments.join(" ");

    expect(rendered).toContain("node:22.13.0-bookworm");
    expect(rendered).toContain("/temporary/source:/source:ro");
    expect(rendered).toContain("host.docker.internal:host-gateway");
    expect(rendered).toContain("npm install --global pnpm@11.29.1");
    expect(rendered).toContain("pnpm verify:stage-2-1:source");
    expect(rendered).not.toContain("docker.sock");
  });
});
