import { lstat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  requireOrganizationContext,
} from "@reserbase/core";
import type {
  AuthInteractionRenderer,
  DefaultIdentityService,
} from "@reserbase/auth";
import {
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

export type Stage41BrowserFixture = Readonly<{
  organizationId: string;
  password: string;
  principalId: string;
  renderer: "default" | "host";
}>;

const fixtureSeeds = new WeakMap<DataSource, Promise<void>>();
const fixtureOwners = new WeakMap<DataSource, Stage41BrowserFixture>();

async function assertFixtureStorage(dataSource: DataSource) {
  const options = dataSource.options;
  if (options.type === "better-sqlite3" && options.database === ":memory:") return;
  const scenario = process.env.RESERBASE_HOST_SCENARIO;
  if (options.type !== "better-sqlite3"
    || (scenario !== "stage-4-identity" && scenario !== "stage-4-identity-host-renderer")) {
    throw new Error("Stage 4.1 fixture requires isolated test storage.");
  }
  const file = options.database;
  const directory = dirname(file);
  const parent = await realpath(dirname(directory));
  const [database, folder] = await Promise.all([lstat(file), lstat(directory)]);
  if (parent !== await realpath(tmpdir()) || !basename(directory).startsWith(`reserbase-${scenario}-`)
    || file !== join(directory, `${scenario}.sqlite`) || !folder.isDirectory() || !database.isFile()
    || (folder.mode & 0o077) !== 0 || (database.mode & 0o077) !== 0 || database.nlink !== 1
    || (process.getuid !== undefined && (folder.uid !== process.getuid() || database.uid !== process.getuid()))) {
    throw new Error("Stage 4.1 fixture requires isolated test storage.");
  }
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  maximum: number,
) {
  const value = environment[name];
  if (
    typeof value !== "string"
    || value.trim() !== value
    || value.length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`STAGE_4_1_BROWSER_FIXTURE_INVALID: ${name} is invalid.`);
  }
  return value;
}

export function resolveStage41BrowserFixture(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Stage41BrowserFixture | undefined {
  if (environment.RESERBASE_STAGE_4_1_BROWSER_FIXTURE === undefined) {
    return undefined;
  }
  if (environment.RESERBASE_STAGE_4_1_BROWSER_FIXTURE !== "1") {
    throw new TypeError(
      "STAGE_4_1_BROWSER_FIXTURE_INVALID: fixture mode is invalid.",
    );
  }
  const renderer = environment.RESERBASE_STAGE_4_1_RENDERER ?? "default";
  if (renderer !== "default" && renderer !== "host") {
    throw new TypeError(
      "STAGE_4_1_BROWSER_FIXTURE_INVALID: renderer mode is invalid.",
    );
  }
  return Object.freeze({
    organizationId: environmentValue(
      environment,
      "RESERBASE_STAGE_4_1_ORGANIZATION_ID",
      64,
    ),
    password: environmentValue(
      environment,
      "RESERBASE_STAGE_4_1_PASSWORD",
      1_024,
    ),
    principalId: environmentValue(
      environment,
      "RESERBASE_STAGE_4_1_PRINCIPAL_ID",
      64,
    ),
    renderer,
  });
}

export function seedStage41BrowserFixture(input: Readonly<{
  dataSource: DataSource;
  fixture: Stage41BrowserFixture | undefined;
  identity: DefaultIdentityService;
}>): Promise<void> {
  const fixture = input.fixture;
  if (fixture === undefined) return Promise.resolve();
  const existing = fixtureSeeds.get(input.dataSource);
  if (existing !== undefined) return existing;

  const pending = (async () => {
    await assertFixtureStorage(input.dataSource);
    const repositories = createTypeOrmTenancyRepositories(input.dataSource);
    const users = await input.identity.listUsers();
    const owner = fixtureOwners.get(input.dataSource);
    if ((owner === undefined && users.length > 0)
      || (owner !== undefined && (owner.principalId !== fixture.principalId || owner.organizationId !== fixture.organizationId))
      || users.some(({ principalId }) => principalId !== fixture.principalId)) {
      throw new Error("Stage 4.1 fixture requires an unused test identity store.");
    }
    fixtureOwners.set(input.dataSource, fixture);
    if (!users.some(({ principalId }) => principalId === fixture.principalId)) {
      await input.identity.createUser({ principalId: fixture.principalId });
    }
    if (
      await repositories.systemOrganizations.findById(fixture.organizationId)
        === null
    ) {
      await repositories.systemOrganizations.insert({
        displayName: "Stage 4.1 browser organization",
        organizationId: fixture.organizationId,
        state: "ACTIVE",
      });
    }
    const context = requireOrganizationContext({
      locale: "en",
      organizationId: fixture.organizationId,
      permissions: [],
      principal: {
        kind: "principal",
        principalId: fixture.principalId,
      },
      requestId: "stage-4-1-browser-fixture",
      timeZone: "UTC",
    });
    if (
      await repositories.memberships.findById(
        context,
        "stage-4-1-browser-membership",
      ) === null
    ) {
      await repositories.memberships.insert(context, {
        assignedScopeNodeIds: [],
        membershipId: "stage-4-1-browser-membership",
        permissionIds: [],
        principalId: fixture.principalId,
        roles: ["CUSTOMER"],
        state: "ACTIVE",
      });
    }
    await input.identity.setPassword({
      password: fixture.password,
      principalId: fixture.principalId,
    });
    const seededSessions = (await input.identity.listSessions()).filter(
      ({ principalId, source }) => (
        principalId === fixture.principalId && source === "PASSWORD"
      ),
    ).length;
    for (let index = seededSessions; index < 2; index += 1) {
      await input.identity.issueSession({
        expiresInSeconds: 3_600,
        organizationId: fixture.organizationId,
        permissionVersion: 0,
        principalId: fixture.principalId,
        source: "PASSWORD",
      });
    }
    await input.identity.enrollTotp({
      accountLabel: fixture.principalId,
      issuer: "stage-4-1-browser",
      principalId: fixture.principalId,
    });
    await input.identity.issueRecoveryCodes({
      count: 2,
      principalId: fixture.principalId,
    });
  })();
  fixtureSeeds.set(input.dataSource, pending);
  void pending.catch(() => {
    if (fixtureSeeds.get(input.dataSource) === pending) {
      fixtureSeeds.delete(input.dataSource);
    }
  });
  return pending;
}

export function stage41BrowserRenderer(
  defaultRenderer: AuthInteractionRenderer,
  fixture: Stage41BrowserFixture | undefined,
): AuthInteractionRenderer {
  if (fixture?.renderer !== "host") return defaultRenderer;
  return Object.freeze({
    async render(view: Parameters<AuthInteractionRenderer["render"]>[0]) {
      const response = await defaultRenderer.render(view);
      const markup = await response.text();
      const marker = '<p data-stage-4-1-host-renderer="true">Host identity surface</p>';
      return new Response(markup.replace("<h1", `${marker}<h1`), {
        headers: response.headers,
        status: response.status,
      });
    },
  });
}
