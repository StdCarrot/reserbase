import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmCalendarRepository,
  createTypeOrmMaintenanceJobRepository,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture(throughCalendarSyncMigration = false) {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "cal_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const calendarSyncMigration = configuration.migrations.findIndex(({ name }) => name === "CalendarSyncState0000000000025");
  if (calendarSyncMigration < 0) throw new Error("Calendar sync migration is missing from the configuration.");
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: throughCalendarSyncMigration
      ? configuration.migrations.slice(0, calendarSyncMigration + 1)
      : [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
  await dataSource.initialize();
  openDataSources.add(dataSource);
  await dataSource.runMigrations();
  await dataSource.getRepository("ReserbaseOrganization").insert([
    {
      organizationId: "organization-1",
      displayName: "Organization One",
      state: "ACTIVE",
    },
    {
      organizationId: "organization-2",
      displayName: "Organization Two",
      state: "ACTIVE",
    },
  ]);
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "principal-1", kind: "principal" },
    { principalId: "principal-2", kind: "principal" },
  ]);
  return {
    dataSource,
    repository: createTypeOrmCalendarRepository(dataSource),
  };
}

function object(overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    bookingId: "booking-1",
    content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
    etag: "\"etag-1\"",
    href: "/reserbase/dav/calendars/principal-1/bookings/object-1.ics",
    organizationId: "organization-1",
    principalId: "principal-1",
    sequence: 0,
    uid: "booking-1@reserbase.test",
    updatedAt: new Date("2026-07-23T00:00:00.000Z"),
    ...overrides,
  };
}

describe("TypeORM calendar repository", () => {
  test("serializes object locks across repository instances", async () => {
    const { dataSource, repository } = await fixture();
    const second = createTypeOrmCalendarRepository(dataSource);
    const identity = {
      href: object().href,
      organizationId: "organization-1",
      principalId: "principal-1",
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const first = repository.withObjectLock(identity, async () => {
      order.push("first-enter");
      await held;
      order.push("first-exit");
    });
    await Promise.resolve();
    const competing = second.withObjectLock(identity, async () => {
      order.push("second-enter");
    });
    await Promise.resolve();

    expect(order).toEqual(["first-enter"]);
    release();
    await Promise.all([first, competing]);
    expect(order).toEqual([
      "first-enter",
      "first-exit",
      "second-enter",
    ]);
  });

  test("persists tenant-scoped objects with ETag compare-and-swap", async () => {
    const { repository } = await fixture();
    const created = await repository.put({
      expectedEtag: null,
      object: object(),
    });

    expect(created).toMatchObject({
      bookingId: "booking-1",
      etag: "\"etag-1\"",
      sequence: 0,
    });
    await expect(repository.put({
      expectedEtag: null,
      object: object({ etag: "\"duplicate\"" }),
    })).resolves.toBeUndefined();
    await expect(repository.put({
      expectedEtag: "\"stale\"",
      object: object({ etag: "\"etag-2\"", sequence: 1 }),
    })).resolves.toBeUndefined();

    const updated = await repository.put({
      expectedEtag: "\"etag-1\"",
      object: object({
        content: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
        etag: "\"etag-2\"",
        sequence: 1,
        updatedAt: new Date("2026-07-23T01:00:00.000Z"),
      }),
    });
    expect(updated).toMatchObject({ etag: "\"etag-2\"", sequence: 1 });
    await expect(repository.get({
      href: object().href,
      organizationId: "organization-2",
      principalId: "principal-2",
    })).resolves.toBeUndefined();
    await expect(repository.list({
      organizationId: "organization-1",
      principalId: "principal-1",
    })).resolves.toHaveLength(1);
  });

  test("issues monotonic sync tokens and retains deletion tombstones", async () => {
    const { dataSource, repository } = await fixture();
    await repository.put({ expectedEtag: null, object: object() });
    const initial = await repository.changes({
      organizationId: "organization-1",
      principalId: "principal-1",
    });

    expect(initial.token).toBe("urn:reserbase:sync:1");
    expect(initial.changes).toEqual([{
      deleted: false,
      etag: "\"etag-1\"",
      href: object().href,
      sequence: 1,
    }]);
    await expect(createTypeOrmCalendarRepository(dataSource).delete({
      expectedEtag: "\"etag-1\"",
      href: object().href,
      organizationId: "organization-1",
      principalId: "principal-1",
    })).resolves.toBe(true);

    const delta = await repository.changes({
      organizationId: "organization-1",
      principalId: "principal-1",
      since: initial.token,
    });
    expect(delta).toEqual({
      changes: [{
        deleted: true,
        etag: null,
        href: object().href,
        sequence: 2,
      }],
      token: "urn:reserbase:sync:2",
    });
    await expect(repository.changes({
      organizationId: "organization-1",
      principalId: "principal-1",
      initial: true,
    })).resolves.toEqual({ changes: [], token: delta.token });
    await expect(repository.get({
      href: object().href,
      organizationId: "organization-1",
      principalId: "principal-1",
    })).resolves.toBeUndefined();
    await expect(repository.changes({
      organizationId: "organization-1",
      principalId: "principal-1",
      since: "urn:reserbase:sync:3",
    })).rejects.toThrow("ahead of the collection");
  });
  test("keeps the collection head and rejects a stale token after cleanup", async () => {
    const { dataSource, repository } = await fixture();
    const projected = object();
    const context = { organizationId: projected.organizationId, principalId: projected.principalId };
    await repository.put({ expectedEtag: null, object: projected });
    const initial = await repository.changes(context);
    await repository.delete({ ...context, href: projected.href, expectedEtag: projected.etag });
    const beforeCleanup = await repository.changes({ ...context, since: initial.token });
    const changes = dataSource.getRepository("ReserbaseCalendarSyncChange");
    await changes.update({ ...context, sequence: 2 }, { changedAt: new Date("2000-01-01T00:00:00Z") });
    const maintenance = createTypeOrmMaintenanceJobRepository(dataSource, { actorPrincipalId: projected.principalId });
    await maintenance.deleteCalendarTombstones({ batchSize: 10, retentionSeconds: 86_400 });
    await expect(repository.changes({ ...context, since: initial.token })).rejects.toThrow(/expired/i);
    await expect(repository.changes({ ...context, since: beforeCleanup.token }))
      .resolves.toEqual({ changes: [], token: beforeCleanup.token });
    await expect(repository.changes(context)).resolves.toEqual({ changes: [], token: beforeCleanup.token });
    await repository.put({ expectedEtag: null, object: projected });
    const afterCleanup = await repository.changes({ ...context, since: beforeCleanup.token });
    expect(afterCleanup.changes[0]?.sequence).toBe(3);
  });

  test("migrates legacy sync history and restores the file representation on down", async () => {
    const { dataSource, repository } = await fixture(true);
    await dataSource.undoLastMigration();
    const projected = object({
      href: `/reserbase/dav/calendars/principal-1/bookings/reserbase-series-${"a".repeat(43)}.ics`,
      content: "BEGIN:VCALENDAR\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\nX-WR-CALNAME:Bookings\r\nEND:VCALENDAR\r\n",
    });
    const context = { organizationId: projected.organizationId, principalId: projected.principalId };
    const identity = { ...context, href: projected.href };
    const changes = dataSource.getRepository("ReserbaseCalendarSyncChange");
    await dataSource.getRepository("ReserbaseCalendarObject").insert(projected);
    await changes.insert({ ...identity, sequence: 4, etag: projected.etag, deleted: false, changedAt: projected.updatedAt });

    await dataSource.runMigrations();
    const stored = await repository.get(identity);
    expect(stored?.content).not.toContain("METHOD:");
    expect(stored?.etag).not.toBe(projected.etag);
    await expect(repository.changes({ ...context, since: "urn:reserbase:sync:4" })).rejects.toThrow(/expired/i);
    await expect(repository.changes(context)).resolves.toEqual({
      token: "urn:reserbase:sync:v2:4",
      changes: [{ href: projected.href, deleted: false, etag: stored?.etag, sequence: 4 }],
    });
    await dataSource.undoLastMigration();
    const revertedObject = await dataSource.getRepository("ReserbaseCalendarObject").findOneByOrFail(identity);
    expect(revertedObject.content).toBe(projected.content);
    expect(await changes.findOneByOrFail({ ...context, sequence: 4 })).toMatchObject({ etag: revertedObject.etag });
  });

});
