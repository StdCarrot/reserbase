import * as core from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import * as adapter from "../src/index.js";

const open = new Set<DataSource>();
afterEach(async () => {
  for (const dataSource of open) if (dataSource.isInitialized) await dataSource.destroy();
  open.clear();
});

function useFixedDatabaseTime(dataSource: DataSource, instant: string) {
  let interceptedCalls = 0;
  const original = dataSource.createQueryRunner.bind(dataSource);
  dataSource.createQueryRunner = ((mode) => {
    const runner = original(mode);
    const query = runner.query.bind(runner);
    runner.query = (async (...arguments_: Parameters<typeof query>) => {
      if (arguments_[0] === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time") {
        interceptedCalls += 1;
        return [{ current_time: instant }];
      }
      return query(...arguments_);
    }) as typeof runner.query;
    return runner;
  }) as typeof dataSource.createQueryRunner;
  return Object.freeze({
    expectUsed() { expect(interceptedCalls).toBeGreaterThan(0); },
  });
}

function context(organizationId: string) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "template-admin" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `template-${organizationId}`,
  });
}

async function fixture() {
  const namespace = adapter.createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "template_" });
  const configuration = adapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [...configuration.entities], migrations: [...configuration.migrations] });
  open.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const tenancy = adapter.createTypeOrmTenancyRepositories(dataSource);
  for (const organizationId of ["organization-a", "organization-b"]) {
    await tenancy.systemOrganizations.insert({ organizationId, displayName: organizationId, state: "ACTIVE" });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({ principalId: "template-admin", kind: "principal" });
  for (const organizationId of ["organization-a", "organization-b"]) {
    const active = context(organizationId);
    await tenancy.scopeHierarchy.createScope(active, { scopeNodeId: "location", kind: "LOCATION", displayName: "Location", parentScopeNodeId: null, state: "ACTIVE" });
    await tenancy.services.insert(active, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(active, { serviceOfferingId: "offering", serviceId: "service", scopeNodeId: "location", displayName: "Offering", inventoryMode: "FIXED_OCCURRENCE", ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE" });
  }
  return dataSource;
}

function revision(overrides: Record<string, unknown> = {}) {
  const factory = (core as unknown as Record<string, unknown>).createOccurrenceTemplateRevision as (value: unknown) => unknown;
  if (typeof factory !== "function") throw new TypeError("createOccurrenceTemplateRevision export is missing.");
  return factory({
    organizationId: "organization-a",
    occurrenceTemplateId: "sunday-fold",
    revision: 1,
    serviceOfferingId: "offering",
    scopeNodeId: "location",
    timeZone: "America/New_York",
    firstLocalDate: "2026-11-01",
    effectiveLocalDate: "2026-11-01",
    localStartTime: "01:30",
    durationMinutes: 60,
    intervalWeeks: 1,
    weekdays: [7],
    capacity: { state: "FINITE", value: 5 },
    lifecycleState: "PUBLISHED",
    ...overrides,
  });
}

function repository(dataSource: DataSource) {
  const factory = (adapter as unknown as Record<string, unknown>).createTypeOrmOccurrenceTemplateRepository as (dataSource: DataSource) => {
    createRevision(context: core.TrustedOrganizationContext, value: unknown): Promise<unknown>;
    materialize(input: { batchSize: number; forwardWindowSeconds: number }): Promise<{ affected: number; hasMore: boolean }>;
  };
  if (typeof factory !== "function") throw new TypeError("createTypeOrmOccurrenceTemplateRepository export is missing.");
  return factory(dataSource);
}

describe("occurrence template repository", () => {
  test("uses serializable revision writes and read-committed materialization", async () => {
    const stopped = new Error("transaction intercepted");
    const transaction = vi.fn().mockRejectedValue(stopped);
    const dataSource = {
      isInitialized: true,
      options: { type: "postgres" },
      transaction,
    } as unknown as DataSource;
    const store = repository(dataSource);

    await expect(store.createRevision(
      context("organization-a"),
      revision(),
    )).rejects.toBe(stopped);
    expect(transaction).toHaveBeenLastCalledWith(
      "SERIALIZABLE",
      expect.any(Function),
    );

    await expect(store.materialize({
      batchSize: 1,
      forwardWindowSeconds: 86_400,
    })).rejects.toBe(stopped);
    expect(transaction).toHaveBeenLastCalledWith(
      "READ COMMITTED",
      expect.any(Function),
    );
  });

  test("reads the prior template before target rows for a stable lock order", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(
      dataSource,
      "2026-07-29T00:00:00.000Z",
    );
    const store = repository(dataSource);
    await store.createRevision(context("organization-a"), revision());
    const queries: string[] = [];
    const createQueryRunner = dataSource.createQueryRunner.bind(dataSource);
    dataSource.createQueryRunner = ((mode) => {
      const runner = createQueryRunner(mode);
      const query = runner.query.bind(runner);
      runner.query = (async (...arguments_: Parameters<typeof query>) => {
        queries.push(String(arguments_[0]));
        return query(...arguments_);
      }) as typeof runner.query;
      return runner;
    }) as typeof dataSource.createQueryRunner;

    await store.createRevision(context("organization-a"), revision({
      revision: 2,
      firstLocalDate: "2026-11-08",
      effectiveLocalDate: "2026-11-08",
    }));

    const templateRead = queries.findIndex((query) => (
      query.includes('FROM "template_occurrence_template" "template"')
    ));
    const offeringRead = queries.findIndex((query) => (
      query.includes('FROM "template_service_offering" "offering"')
    ));
    const scopeRead = queries.findIndex((query) => (
      query.includes('FROM "template_scope_node" "scope"')
    ));
    expect(templateRead).toBeGreaterThanOrEqual(0);
    expect(offeringRead).toBeGreaterThan(templateRead);
    expect(scopeRead).toBeGreaterThan(offeringRead);
    databaseTime.expectUsed();
  });

  test("materializes both DST-fold instants with stable provenance in one bounded transaction", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T00:00:00.000Z");
    const store = repository(dataSource);
    await store.createRevision(context("organization-a"), revision());
    await expect(store.materialize({ batchSize: 1, forwardWindowSeconds: 120 * 86_400 })).resolves.toEqual({ affected: 1, hasMore: true });
    await expect(store.materialize({ batchSize: 1, forwardWindowSeconds: 120 * 86_400 })).resolves.toEqual({ affected: 1, hasMore: true });
    const occurrences = await dataSource.getRepository("ReserbaseOccurrence").find({ order: { startAt: "ASC" } });
    expect(occurrences).toHaveLength(2);
    expect(occurrences.map(({ startAt }) => startAt.toISOString())).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
    ]);
    expect(new Set(occurrences.map(({ occurrenceId }) => occurrenceId)).size).toBe(2);
    const links = await dataSource.getRepository("ReserbaseOccurrenceTemplateMaterialization").find();
    expect(links).toHaveLength(2);
    expect(new Set(links.map(({ recurrenceIdentity }) => recurrenceIdentity)).size).toBe(2);
    await store.materialize({ batchSize: 2, forwardWindowSeconds: 120 * 86_400 });
    expect(await dataSource.getRepository("ReserbaseOccurrenceTemplateMaterialization").countBy({ localDate: "2026-11-01" })).toBe(2);
    databaseTime.expectUsed();
  });

  test("enforces one global batch across organizations and reruns without duplicate occurrence IDs", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T00:00:00.000Z");
    const store = repository(dataSource);
    await store.createRevision(context("organization-a"), revision({ occurrenceTemplateId: "template-a", timeZone: "UTC", firstLocalDate: "2026-08-02", effectiveLocalDate: "2026-08-02", localStartTime: "10:00" }));
    await store.createRevision(context("organization-b"), revision({ organizationId: "organization-b", occurrenceTemplateId: "template-b", timeZone: "UTC", firstLocalDate: "2026-08-02", effectiveLocalDate: "2026-08-02", localStartTime: "11:00" }));
    await expect(store.materialize({ batchSize: 1, forwardWindowSeconds: 30 * 86_400 })).resolves.toEqual({ affected: 1, hasMore: true });
    expect(await dataSource.getRepository("ReserbaseOccurrence").count()).toBe(1);
    await Promise.all([
      store.materialize({ batchSize: 1, forwardWindowSeconds: 30 * 86_400 }),
      store.materialize({ batchSize: 1, forwardWindowSeconds: 30 * 86_400 }),
    ]);
    const rows = await dataSource.getRepository("ReserbaseOccurrence").find();
    expect(new Set(rows.map(({ occurrenceId }) => occurrenceId)).size).toBe(rows.length);
    databaseTime.expectUsed();
  });

  test("requires a monotonic revision after the committed cursor and preserves prior occurrences", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T00:00:00.000Z");
    const store = repository(dataSource);
    await store.createRevision(context("organization-a"), revision({ occurrenceTemplateId: "revisioned", timeZone: "UTC", firstLocalDate: "2026-08-02", effectiveLocalDate: "2026-08-02", localStartTime: "10:00" }));
    await store.materialize({ batchSize: 1, forwardWindowSeconds: 30 * 86_400 });
    const before = await dataSource.getRepository("ReserbaseOccurrence").find();
    await expect(store.createRevision(context("organization-a"), revision({ occurrenceTemplateId: "revisioned", revision: 2, timeZone: "UTC", firstLocalDate: "2026-08-02", effectiveLocalDate: "2026-08-02", localStartTime: "12:00" }))).rejects.toMatchObject({ code: "OCCURRENCE_TEMPLATE_REVISION_OVERLAP" });
    await expect(store.createRevision(context("organization-a"), revision({ occurrenceTemplateId: "revisioned", revision: 2, timeZone: "UTC", firstLocalDate: "2026-08-02", effectiveLocalDate: "2026-08-09", localStartTime: "12:00" }))).resolves.toMatchObject({ revision: 2 });
    expect(await dataSource.getRepository("ReserbaseOccurrence").find()).toEqual(before);
    expect(await dataSource.getRepository("ReserbaseOccurrenceTemplate").findOneByOrFail({ organizationId: "organization-a", occurrenceTemplateId: "revisioned", revision: 1 })).toMatchObject({ lifecycleState: "RETIRED" });
    databaseTime.expectUsed();
  });

  test("rejects inactive or non-fixed tenant targets before persisting a template", async () => {
    const dataSource = await fixture();
    const store = repository(dataSource);
    await dataSource.getRepository("ReserbaseServiceOffering").update(
      { organizationId: "organization-a", serviceOfferingId: "offering" },
      { state: "INACTIVE" },
    );
    await expect(store.createRevision(context("organization-a"), revision()))
      .rejects.toMatchObject({ code: "OCCURRENCE_TEMPLATE_TARGET_INVALID" });
    await expect(dataSource.getRepository("ReserbaseOccurrenceTemplate").count()).resolves.toBe(0);
  });

  test.each([
    ["offering", "ReserbaseServiceOffering", {
      organizationId: "organization-a",
      serviceOfferingId: "offering",
    }],
    ["scope", "ReserbaseScopeNode", {
      organizationId: "organization-a",
      scopeNodeId: "location",
    }],
  ] as const)(
    "retires a published template when its %s is deactivated before materialization",
    async (_target, entityName, criteria) => {
      const dataSource = await fixture();
      const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T00:00:00.000Z");
      const store = repository(dataSource);
      await store.createRevision(context("organization-a"), revision({
        occurrenceTemplateId: `deactivated-${_target}`,
        timeZone: "UTC",
        firstLocalDate: "2026-08-02",
        effectiveLocalDate: "2026-08-02",
        localStartTime: "10:00",
      }));
      await dataSource.getRepository(entityName).update(criteria, {
        state: "INACTIVE",
      });

      await expect(store.materialize({
        batchSize: 10,
        forwardWindowSeconds: 30 * 86_400,
      })).resolves.toEqual({ affected: 0, hasMore: false });
      await expect(dataSource.getRepository("ReserbaseOccurrenceTemplate")
        .findOneByOrFail({
          organizationId: "organization-a",
          occurrenceTemplateId: `deactivated-${_target}`,
          revision: 1,
        })).resolves.toMatchObject({ lifecycleState: "RETIRED" });
      await expect(dataSource.getRepository("ReserbaseOccurrence").count())
        .resolves.toBe(0);
      databaseTime.expectUsed();

      await expect(store.materialize({
        batchSize: 10,
        forwardWindowSeconds: 30 * 86_400,
      })).resolves.toEqual({ affected: 0, hasMore: false });
      await expect(dataSource.getRepository("ReserbaseOccurrence").count())
        .resolves.toBe(0);
    },
  );

  test("starts from database-local today and never creates a past occurrence", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T12:00:00.000Z");
    const store = repository(dataSource);
    await store.createRevision(context("organization-a"), revision({
      occurrenceTemplateId: "past-template",
      timeZone: "UTC",
      firstLocalDate: "2026-07-01",
      effectiveLocalDate: "2026-07-01",
      localStartTime: "00:00",
      weekdays: [1, 2, 3, 4, 5, 6, 7],
    }));
    await store.materialize({ batchSize: 2, forwardWindowSeconds: 2 * 86_400 });
    const rows = await dataSource.getRepository("ReserbaseOccurrence").find({ order: { startAt: "ASC" } });
    expect(rows).toHaveLength(2);
    expect(rows.every(({ startAt }) => startAt.getTime() > Date.parse("2026-07-29T12:00:00.000Z"))).toBe(true);
    expect(rows[0]?.startAt.toISOString()).toBe("2026-07-30T00:00:00.000Z");
    databaseTime.expectUsed();
  });

  test("bounds the eligible template query as well as inserted occurrences", async () => {
    const dataSource = await fixture();
    const databaseTime = useFixedDatabaseTime(dataSource, "2026-07-29T00:00:00.000Z");
    const store = repository(dataSource);
    for (const occurrenceTemplateId of ["bounded-a", "bounded-b", "bounded-c"]) {
      await store.createRevision(context("organization-a"), revision({
        occurrenceTemplateId,
        timeZone: "UTC",
        firstLocalDate: "2026-08-02",
        effectiveLocalDate: "2026-08-02",
        localStartTime: "10:00",
      }));
    }
    const queries: string[] = [];
    const original = dataSource.createQueryRunner.bind(dataSource);
    dataSource.createQueryRunner = ((mode) => {
      const runner = original(mode);
      const query = runner.query.bind(runner);
      runner.query = (async (...arguments_: Parameters<typeof query>) => {
        queries.push(String(arguments_[0]));
        return query(...arguments_);
      }) as typeof runner.query;
      return runner;
    }) as typeof dataSource.createQueryRunner;
    await store.materialize({ batchSize: 1, forwardWindowSeconds: 30 * 86_400 });
    expect(await dataSource.getRepository("ReserbaseOccurrence").count()).toBe(1);
    const eligibility = queries.find((query) => query.includes("next_materialize_at") && query.includes("ORDER BY"));
    expect(eligibility).toMatch(/LIMIT 1/u);
    databaseTime.expectUsed();
  });
});
