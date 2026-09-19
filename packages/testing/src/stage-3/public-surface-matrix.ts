export const STAGE_3_PUBLIC_SURFACE_IDS = Object.freeze([
  "rest-api",
  "authorization",
  "openapi-sdk",
  "next-host",
  "administration",
  "extensions",
  "locales",
  "headless-scenarios",
  "browser-salon",
  "browser-museum",
  "browser-academy",
  "migration-12",
  "compatibility-hygiene",
] as const);

export type Stage3PublicSurfaceId = (typeof STAGE_3_PUBLIC_SURFACE_IDS)[number];

export const STAGE_3_HEADLESS_SCENARIO_IDS = Object.freeze([
  "MR-01", "MR-02", "MR-03", "MR-04", "MR-05",
  "VS-01", "VS-02", "VS-03", "VS-04", "VS-06",
  "SA-03",
  "CL-01", "CL-02", "CL-03", "CL-04", "CL-05", "CL-06",
  "MU-05",
  "AC-02", "AC-03",
] as const);

export const STAGE_3_BROWSER_SCENARIO_IDS = Object.freeze([
  "SA-01", "SA-02", "SA-03", "SA-04",
  "MU-01", "MU-02", "MU-03", "MU-04", "MU-06",
  "AC-01", "AC-02", "AC-03", "AC-05",
] as const);

export const STAGE_3_DATABASE_TARGETS = Object.freeze([
  "postgres-schema",
  "mysql-database",
  "mysql-prefix",
  "sqlite-prefix",
] as const);

export type Stage3DatabaseTarget = (typeof STAGE_3_DATABASE_TARGETS)[number];

export interface Stage3PublicSurfaceRow {
  readonly id: Stage3PublicSurfaceId;
  readonly requirements: readonly string[];
  readonly verificationCommands: readonly string[];
  readonly scenarioIds?: readonly string[];
  readonly databaseTargets?: readonly Stage3DatabaseTarget[];
}

function row(input: Stage3PublicSurfaceRow): Stage3PublicSurfaceRow {
  return Object.freeze({
    id: input.id,
    requirements: Object.freeze([...input.requirements]),
    verificationCommands: Object.freeze([...input.verificationCommands]),
    ...(input.scenarioIds === undefined
      ? {}
      : { scenarioIds: Object.freeze([...input.scenarioIds]) }),
    ...(input.databaseTargets === undefined
      ? {}
      : { databaseTargets: Object.freeze([...input.databaseTargets]) }),
  });
}

export const STAGE_3_PUBLIC_SURFACE_ROWS = Object.freeze([
  row({
    id: "rest-api",
    requirements: [
      "the Stage 3 baseline operations have one versioned route and authorized service",
      "validation, stable errors, idempotency, CORS, and rate limits are enforced",
    ],
    verificationCommands: ["pnpm verify"],
  }),
  row({
    id: "authorization",
    requirements: [
      "organization, role, scope, resource, ownership, and permission checks pass",
      "cross-organization identifiers remain non-disclosing",
    ],
    verificationCommands: ["pnpm verify"],
  }),
  row({
    id: "openapi-sdk",
    requirements: [
      "the deterministic OpenAPI snapshot and generated SDK contain no drift",
      "breaking-change classification preserves the version 1 contract",
    ],
    verificationCommands: ["pnpm generate:sdk", "pnpm verify"],
  }),
  row({
    id: "next-host",
    requirements: [
      "one optimized Next.js host serves API, administration, and ordinary pages",
      "request context, CSRF, session serialization, and mount paths stay shared",
    ],
    verificationCommands: ["pnpm test:stage-3:reference"],
  }),
  row({
    id: "administration",
    requirements: [
      "navigation and forms are filtered by public client capabilities",
      "browser administration covers the delivered manager flows",
    ],
    verificationCommands: ["pnpm verify", "pnpm test:browser"],
    scenarioIds: ["MR-04", "SA-04", "AC-03"],
  }),
  row({
    id: "extensions",
    requirements: [
      "extension routes, entities, validation, permissions, navigation, and pages register once",
      "collisions and tenant, authorization, or inventory bypass attempts fail",
    ],
    verificationCommands: ["pnpm verify"],
    scenarioIds: ["VS-01", "VS-02", "VS-03", "CX-10", "CX-13"],
  }),
  row({
    id: "locales",
    requirements: [
      "English, Korean, Japanese, German, and French catalogs have identical keys",
      "user, organization, language, and English fallback preserve stable error codes",
    ],
    verificationCommands: ["pnpm verify", "pnpm test:stage-3:reference"],
    scenarioIds: ["CX-07"],
  }),
  row({
    id: "headless-scenarios",
    requirements: [
      "every delivered Headless API scenario uses the shared reservation engine",
      "committed or preserved state follows every public result",
    ],
    verificationCommands: ["pnpm verify:stage-3:examples"],
    scenarioIds: STAGE_3_HEADLESS_SCENARIO_IDS,
  }),
  row({
    id: "browser-salon",
    requirements: ["SA-01 through SA-04 pass in an optimized production host"],
    verificationCommands: ["pnpm --filter @reserbase/example-salon test:browser"],
    scenarioIds: ["SA-01", "SA-02", "SA-03", "SA-04"],
  }),
  row({
    id: "browser-museum",
    requirements: ["MU-01 through MU-04 and MU-06 pass in an optimized production host"],
    verificationCommands: ["pnpm --filter @reserbase/example-museum test:browser"],
    scenarioIds: ["MU-01", "MU-02", "MU-03", "MU-04", "MU-06"],
  }),
  row({
    id: "browser-academy",
    requirements: ["AC-01 through AC-03 and AC-05 pass in an optimized production host"],
    verificationCommands: ["pnpm --filter @reserbase/example-academy test:browser"],
    scenarioIds: ["AC-01", "AC-02", "AC-03", "AC-05"],
  }),
  row({
    id: "migration-12",
    requirements: [
      "an empty database reaches the exact migration 12 history and object set",
      "reversing migration 12 preserves the complete migration 11 and host state",
    ],
    verificationCommands: ["pnpm verify"],
    databaseTargets: STAGE_3_DATABASE_TARGETS,
  }),
  row({
    id: "compatibility-hygiene",
    requirements: [
      "current and minimum Node.js runtimes pass from public source",
      "generated output, tracked bytes, untracked paths, and external resources remain controlled",
    ],
    verificationCommands: [
      "pnpm verify:stage-3",
      "pnpm verify:stage-3:minimum",
    ],
  }),
] satisfies readonly Stage3PublicSurfaceRow[]);

function sameValues(left: readonly string[], right: readonly string[]) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function invalid(detail: string): never {
  throw new Error(`Stage 3 public surface matrix is invalid: ${detail}`);
}

export function assertStage3PublicSurfaceMatrix(
  rows: readonly Stage3PublicSurfaceRow[],
) {
  if (
    !Array.isArray(rows)
    || !sameValues(rows.map(({ id }) => id), STAGE_3_PUBLIC_SURFACE_IDS)
    || new Set(rows.map(({ id }) => id)).size !== rows.length
  ) {
    return invalid("surface identifiers are incomplete");
  }
  for (const entry of rows) {
    if (
      entry.requirements.length === 0
      || entry.verificationCommands.length === 0
      || entry.requirements.some((value: string) => value.trim().length === 0)
      || entry.verificationCommands.some((value: string) => value.trim().length === 0)
      || (
        entry.scenarioIds !== undefined
        && new Set(entry.scenarioIds).size !== entry.scenarioIds.length
      )
    ) {
      return invalid(`surface ${entry.id} is incomplete`);
    }
  }
  const headless = rows.find(({ id }) => id === "headless-scenarios")?.scenarioIds;
  const browser = rows
    .filter(({ id }) => id.startsWith("browser-"))
    .flatMap(({ scenarioIds }) => scenarioIds ?? []);
  const databaseTargets = rows.find(({ id }) => id === "migration-12")
    ?.databaseTargets;
  if (!sameValues(headless ?? [], STAGE_3_HEADLESS_SCENARIO_IDS)) {
    return invalid("headless scenario coverage is incomplete");
  }
  if (!sameValues(browser, STAGE_3_BROWSER_SCENARIO_IDS)) {
    return invalid("browser scenario coverage is incomplete");
  }
  if (!sameValues(databaseTargets ?? [], STAGE_3_DATABASE_TARGETS)) {
    return invalid("database target coverage is incomplete");
  }
  return rows;
}

assertStage3PublicSurfaceMatrix(STAGE_3_PUBLIC_SURFACE_ROWS);
