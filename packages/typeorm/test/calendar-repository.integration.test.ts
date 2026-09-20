import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmCalendarRepository,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "cal_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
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
});
