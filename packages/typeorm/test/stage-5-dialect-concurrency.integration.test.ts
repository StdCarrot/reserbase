import * as core from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOccurrenceTemplateRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "../src/index.js";
import { tenancySchemaObjectName } from "../src/entities/tenancy-schema.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../src/namespace.js";

type LiveDialect = "postgres" | "mysql";

async function settlementWithin(
  promise: Promise<unknown>,
  milliseconds: number,
) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => "SETTLED" as const),
      new Promise<"BLOCKED">((resolve) => {
        timeout = setTimeout(() => resolve("BLOCKED"), milliseconds);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

const selectedDialect = process.env.RESERBASE_STAGE5_CONCURRENCY_DIALECT;
if (
  selectedDialect !== undefined
  && selectedDialect !== "postgres"
  && selectedDialect !== "mysql"
) {
  throw new TypeError(
    "RESERBASE_STAGE5_CONCURRENCY_DIALECT must be postgres or mysql.",
  );
}

function context(organizationId: string) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "stage-five-admin" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: "stage-five-concurrency",
  });
}

function appendInput(eventId: string, jobId: string) {
  return {
    schemaVersion: 1,
    eventId,
    eventType: "concurrency.checked",
    scope: {
      kind: "ORGANIZATION" as const,
      organizationId: "stage-five-organization",
    },
    aggregate: { type: "concurrency", id: eventId },
    payload: {},
    jobId,
    attemptLimit: 3,
  };
}

function qualifiedTableName(
  namespace: DatabaseNamespace,
  baseTableName: string,
) {
  const delimiter = namespace.dialect === "mysql" ? "`" : "\"";
  const quote = (value: string) => `${delimiter}${value}${delimiter}`;
  const physicalName = quote(namespaceTableName(namespace, baseTableName));
  return namespace.strategy === "schema"
    ? `${quote(namespace.schema)}.${physicalName}`
    : namespace.strategy === "database"
      ? `${quote(namespace.database)}.${physicalName}`
      : physicalName;
}

async function assertAvailableClaimPlan(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
  now: Date,
) {
  const table = qualifiedTableName(namespace, "outbox_record");
  const indexName = tenancySchemaObjectName(namespace, "ix_outbox_claim");
  await dataSource.query(
    namespace.dialect === "postgres"
      ? `ANALYZE ${table}`
      : `ANALYZE TABLE ${table}`,
  );
  const rows = namespace.dialect === "postgres"
    ? await dataSource.query(
        `EXPLAIN (FORMAT JSON) SELECT event_id FROM ${table} `
          + `WHERE job_id = $1 AND state = $2 AND available_at <= $3 `
          + `ORDER BY available_at, created_at, event_id LIMIT 2`,
        ["concurrent-claim", "AVAILABLE", now],
      )
    : await dataSource.query(
        `EXPLAIN FORMAT=JSON SELECT event_id FROM ${table} `
          + `WHERE job_id = ? AND state = ? AND available_at <= ? `
          + `ORDER BY available_at, created_at, event_id LIMIT 2`,
        ["concurrent-claim", "AVAILABLE", now],
      );
  const plan = namespace.dialect === "mysql"
    ? (() => {
        const explain = Object.values(
          rows[0] as Record<string, unknown>,
        ).find((value) => typeof value === "string");
        if (typeof explain !== "string") {
          throw new TypeError("MySQL did not return a JSON execution plan.");
        }
        return JSON.stringify(JSON.parse(explain) as unknown);
      })()
    : JSON.stringify(rows);
  expect(plan).toContain(indexName);
  expect(plan).toContain("job_id");
  expect(plan).toContain("state");
  expect(plan).toContain("available_at");
  if (namespace.dialect === "mysql") {
    expect(plan).not.toContain('"using_filesort":true');
  }
}

const liveDescribe = selectedDialect === undefined ? describe.skip : describe;

liveDescribe("Stage 5 live dialect concurrency", () => {
  test(`fences concurrent work on ${selectedDialect ?? "disabled"}`, async () => {
    const dialect = selectedDialect as LiveDialect;
    const fixture = await createDatabaseFixture(dialect);
    const namespace = dialect === "postgres"
      ? createDatabaseNamespace({ dialect, schema: "stage_five_concurrency" })
      : createDatabaseNamespace({ dialect, tablePrefix: "s5c_" });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let first: DataSource | undefined;
    let second: DataSource | undefined;
    try {
      first = fixture.createDataSource(configuration);
      second = fixture.createDataSource(configuration);
      await first.initialize();
      await first.runMigrations();
      await second.initialize();
      const tenancy = createTypeOrmTenancyRepositories(first);
      await tenancy.systemOrganizations.insert({
        organizationId: "stage-five-organization",
        displayName: "Stage five organization",
        state: "ACTIVE",
      });
      await first.getRepository("ReserbasePrincipal").insert({
        principalId: "stage-five-admin",
        kind: "principal",
      });
      const organizationContext = context("stage-five-organization");
      await tenancy.scopeHierarchy.createScope(organizationContext, {
        scopeNodeId: "location",
        kind: "LOCATION",
        displayName: "Location",
        parentScopeNodeId: null,
        state: "ACTIVE",
      });
      await tenancy.services.insert(organizationContext, {
        serviceId: "service",
        displayName: "Service",
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(organizationContext, {
        serviceOfferingId: "offering",
        serviceId: "service",
        scopeNodeId: "location",
        displayName: "Offering",
        inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
        state: "ACTIVE",
      });

      const firstOutbox = createTypeOrmOutboxRepository(first);
      const secondOutbox = createTypeOrmOutboxRepository(second);
      const historyTime = new Date("2020-01-01T00:00:00.000Z");
      await first.getRepository("ReserbaseOutboxRecord").insert(
        Array.from({ length: 1_000 }, (_, index) => {
          const completed = index % 2 === 0;
          const eventId = `history-${String(index).padStart(4, "0")}`;
          return {
            eventId,
            schemaVersion: 1,
            eventType: "concurrency.history",
            scopeKind: "ORGANIZATION",
            organizationId: "stage-five-organization",
            aggregateType: "concurrency",
            aggregateId: eventId,
            payload: "{}",
            jobId: "concurrent-claim",
            occurredAt: historyTime,
            availableAt: historyTime,
            createdAt: historyTime,
            state: completed ? "COMPLETED" : "DEAD_LETTER",
            attemptLimit: 3,
            attemptCount: 0,
            cycleAttemptCount: 0,
            leaseOwner: null,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: completed ? historyTime : null,
          };
        }),
      );
      for (const eventId of ["claim-a", "claim-b", "claim-c", "claim-d"]) {
        await firstOutbox.append(appendInput(eventId, "concurrent-claim"));
      }
      await assertAvailableClaimPlan(
        first,
        namespace,
        await readDatabaseTime(first.manager),
      );
      const [firstClaim, secondClaim] = await Promise.all([
        firstOutbox.claim({
          batchSize: 2,
          attemptLimit: 3,
          jobId: "concurrent-claim",
          leaseOwner: "worker-a",
          leaseDurationSeconds: 30,
        }),
        secondOutbox.claim({
          batchSize: 2,
          attemptLimit: 3,
          jobId: "concurrent-claim",
          leaseOwner: "worker-b",
          leaseDurationSeconds: 30,
        }),
      ]);
      const firstIds = new Set(firstClaim.map(({ eventId }) => eventId));
      const secondIds = new Set(secondClaim.map(({ eventId }) => eventId));
      expect(firstClaim).toHaveLength(2);
      expect(secondClaim).toHaveLength(2);
      expect([...firstIds].filter((eventId) => secondIds.has(eventId)))
        .toEqual([]);
      expect(new Set([...firstIds, ...secondIds])).toEqual(new Set([
        "claim-a",
        "claim-b",
        "claim-c",
        "claim-d",
      ]));

      await firstOutbox.append(appendInput("lease-recovery", "lease-recovery"));
      const [staleLease] = await firstOutbox.claim({
        batchSize: 1,
        attemptLimit: 3,
        jobId: "lease-recovery",
        leaseOwner: "stale-worker",
        leaseDurationSeconds: 30,
      });
      await first.getRepository("ReserbaseOutboxRecord").update(
        { eventId: "lease-recovery" },
        { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") },
      );
      const [recoveredLease] = await secondOutbox.claim({
        batchSize: 1,
        attemptLimit: 3,
        jobId: "lease-recovery",
        leaseOwner: "recovery-worker",
        leaseDurationSeconds: 30,
      });
      expect(recoveredLease?.attemptNumber).toBe(2);
      await expect(firstOutbox.complete({
        eventId: staleLease!.eventId,
        leaseOwner: staleLease!.leaseOwner,
        leaseToken: staleLease!.leaseToken,
      })).rejects.toMatchObject({ code: "OUTBOX_LEASE_LOST" });
      await expect(secondOutbox.complete({
        eventId: recoveredLease!.eventId,
        leaseOwner: recoveredLease!.leaseOwner,
        leaseToken: recoveredLease!.leaseToken,
      })).resolves.toMatchObject({ state: "COMPLETED" });

      const databaseTime = await readDatabaseTime(first.manager);
      const firstLocalDate = new Date(databaseTime.getTime() + 86_400_000)
        .toISOString().slice(0, 10);
      const template = core.createOccurrenceTemplateRevision({
        organizationId: "stage-five-organization",
        occurrenceTemplateId: "concurrent-template",
        revision: 1,
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        timeZone: "UTC",
        firstLocalDate,
        effectiveLocalDate: firstLocalDate,
        localStartTime: "12:00",
        durationMinutes: 60,
        intervalWeeks: 1,
        weekdays: [core.localDateIsoWeekday(firstLocalDate)],
        capacity: { state: "FINITE", value: 2 },
        lifecycleState: "PUBLISHED",
      });
      await createTypeOrmOccurrenceTemplateRepository(first)
        .createRevision(organizationContext, template);
      await expect(Promise.all([
        createTypeOrmOccurrenceTemplateRepository(first).materialize({
          batchSize: 1,
          forwardWindowSeconds: 3 * 86_400,
        }),
        createTypeOrmOccurrenceTemplateRepository(second).materialize({
          batchSize: 1,
          forwardWindowSeconds: 3 * 86_400,
        }),
      ])).resolves.toBeDefined();
      const occurrences = await first.getRepository("ReserbaseOccurrence").find();
      const provenance = await first.getRepository(
        "ReserbaseOccurrenceTemplateMaterialization",
      ).find();
      expect(occurrences).toHaveLength(1);
      expect(provenance).toHaveLength(1);
      expect(new Set(occurrences.map(({ occurrenceId }) => occurrenceId)).size)
        .toBe(occurrences.length);
      expect(new Set(provenance.map(({ recurrenceIdentity }) => (
        recurrenceIdentity
      ))).size).toBe(provenance.length);
      expect(provenance[0]?.occurrenceId).toBe(occurrences[0]?.occurrenceId);

      const raceLocalDate = new Date(
        databaseTime.getTime() + 2 * 86_400_000,
      ).toISOString().slice(0, 10);
      const createRaceTemplate = async (occurrenceTemplateId: string) => {
        await createTypeOrmOccurrenceTemplateRepository(first!).createRevision(
          organizationContext,
          core.createOccurrenceTemplateRevision({
            ...template,
            occurrenceTemplateId,
            firstLocalDate: raceLocalDate,
            effectiveLocalDate: raceLocalDate,
            weekdays: [core.localDateIsoWeekday(raceLocalDate)],
          }),
        );
      };
      const targets = [
        {
          label: "offering",
          entityName: "ReserbaseServiceOffering",
          criteria: {
            organizationId: "stage-five-organization",
            serviceOfferingId: "offering",
          },
        },
        {
          label: "scope",
          entityName: "ReserbaseScopeNode",
          criteria: {
            organizationId: "stage-five-organization",
            scopeNodeId: "location",
          },
        },
      ] as const;

      for (const target of targets) {
        const occurrenceTemplateId = `lock-first-${target.label}`;
        await createRaceTemplate(occurrenceTemplateId);
        const insertionBarrier = second.createQueryRunner();
        await insertionBarrier.connect();
        await insertionBarrier.startTransaction("READ COMMITTED");
        try {
          await insertionBarrier.manager.getRepository(
            "ReserbaseOrganization",
          ).createQueryBuilder("organization").where({
            organizationId: "stage-five-organization",
          }).setLock("pessimistic_write").getOneOrFail();
          const materialization = createTypeOrmOccurrenceTemplateRepository(
            first,
          ).materialize({
            batchSize: 1,
            forwardWindowSeconds: 4 * 86_400,
          });
          const materializationAtInsert = await settlementWithin(
            materialization,
            75,
          );
          const deactivation = second.transaction(async (manager) => {
            const updated = await manager.getRepository(
              target.entityName,
            ).update(target.criteria, { state: "INACTIVE" });
            expect(updated.affected).toBe(1);
          });
          const deactivationBeforeMaterialization = await settlementWithin(
            deactivation,
            75,
          );
          await insertionBarrier.rollbackTransaction();
          const materialized = await materialization;
          await deactivation;

          expect(materializationAtInsert).toBe("BLOCKED");
          expect(deactivationBeforeMaterialization).toBe("BLOCKED");
          expect(materialized.affected).toBe(1);
          await expect(first.getRepository(
            "ReserbaseOccurrenceTemplateMaterialization",
          ).countBy({ occurrenceTemplateId })).resolves.toBe(1);
        } finally {
          if (insertionBarrier.isTransactionActive) {
            await insertionBarrier.rollbackTransaction();
          }
          await insertionBarrier.release();
          await first.getRepository(target.entityName).update(
            target.criteria,
            { state: "ACTIVE" },
          );
        }
      }

      for (const target of targets) {
        const occurrenceTemplateId = `deactivate-first-${target.label}`;
        await createRaceTemplate(occurrenceTemplateId);
        const deactivation = second.createQueryRunner();
        await deactivation.connect();
        await deactivation.startTransaction("READ COMMITTED");
        try {
          await deactivation.manager.getRepository(target.entityName).update(
            target.criteria,
            { state: "INACTIVE" },
          );
          const materialization = createTypeOrmOccurrenceTemplateRepository(
            first,
          ).materialize({
            batchSize: 1,
            forwardWindowSeconds: 4 * 86_400,
          });
          const materializationBeforeCommit = await settlementWithin(
            materialization,
            75,
          );
          await deactivation.commitTransaction();
          const materialized = await materialization;

          expect(materializationBeforeCommit).toBe("BLOCKED");
          expect(materialized.affected).toBe(0);
          await expect(first.getRepository(
            "ReserbaseOccurrenceTemplateMaterialization",
          ).countBy({ occurrenceTemplateId })).resolves.toBe(0);
          await expect(first.getRepository(
            "ReserbaseOccurrenceTemplate",
          ).findOneByOrFail({
            organizationId: "stage-five-organization",
            occurrenceTemplateId,
            revision: 1,
          })).resolves.toMatchObject({ lifecycleState: "RETIRED" });
        } finally {
          if (deactivation.isTransactionActive) {
            await deactivation.rollbackTransaction();
          }
          await deactivation.release();
          await first.getRepository(target.entityName).update(
            target.criteria,
            { state: "ACTIVE" },
          );
        }
      }
    } finally {
      try {
        if (second?.isInitialized) await second.destroy();
        if (first?.isInitialized) await first.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);
});
