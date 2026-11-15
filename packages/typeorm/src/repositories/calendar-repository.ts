import { createHash } from "node:crypto";

import {
  In,
  MoreThan,
  type DataSource,
  type EntityManager,
} from "typeorm";

import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import {
  bookingOccurrenceOverrideEntityName,
  type BookingOccurrenceOverrideRecord,
} from "../entities/booking-occurrence-override.js";
import { principalEntityName } from "../entities/principal.js";
import {
  calendarObjectEntityName,
  type CalendarObjectRecord,
} from "../entities/calendar-object.js";
import {
  calendarSyncChangeEntityName,
  type CalendarSyncChangeRecord,
} from "../entities/calendar-sync-change.js";
import {
  isTransientInventoryError,
} from "./inventory-retry.js";
import {
  requireActiveTransactionManager,
  runInTransaction,
  runSqliteImmediateTransaction,
} from "./transaction.js";

export interface CalendarRepositoryObject extends CalendarObjectRecord {}

export interface CalendarRepositorySyncChange {
  readonly deleted: boolean;
  readonly etag: string | null;
  readonly href: string;
  readonly sequence: number;
}

const syncToken = /^urn:reserbase:sync:(0|[1-9]\d*)$/u;
const sqliteCalendarLockTails = new WeakMap<
  DataSource,
  Map<string, Promise<void>>
>();

function identifier(value: string, label: string) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > 64
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function href(value: string) {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || value.includes("\\")
    || Array.from(value).length > 512
  ) {
    throw new TypeError("Calendar href is invalid.");
  }
  return value;
}

function etag(value: string): string;
function etag(value: null, allowNull: true): null;
function etag(value: string | null, allowNull: true): string | null;
function etag(value: string | null, allowNull = false) {
  if (value === null && allowNull) return value;
  if (
    typeof value !== "string"
    || !/^"[A-Za-z0-9_-]{1,62}"$/u.test(value)
  ) {
    throw new TypeError("Calendar ETag is invalid.");
  }
  return value;
}

function storedObject(value: CalendarObjectRecord): CalendarObjectRecord {
  if (
    typeof value !== "object"
    || value === null
    || typeof value.content !== "string"
    || value.content.length === 0
    || new TextEncoder().encode(value.content).byteLength > 1_048_576
    || typeof value.uid !== "string"
    || value.uid.length === 0
    || Array.from(value.uid).length > 255
    || !Number.isSafeInteger(value.sequence)
    || value.sequence < 0
    || !(value.updatedAt instanceof Date)
    || Number.isNaN(value.updatedAt.getTime())
  ) {
    throw new TypeError("Calendar object is invalid.");
  }
  return Object.freeze({
    bookingId: identifier(value.bookingId, "Booking identifier"),
    content: value.content,
    etag: etag(value.etag),
    href: href(value.href),
    organizationId: identifier(
      value.organizationId,
      "Organization identifier",
    ),
    principalId: identifier(value.principalId, "Principal identifier"),
    sequence: value.sequence,
    uid: value.uid,
    updatedAt: new Date(value.updatedAt),
  });
}

function objectCopy(value: CalendarObjectRecord | null) {
  return value === null
    ? undefined
    : Object.freeze({ ...value, updatedAt: new Date(value.updatedAt) });
}

function parseSyncToken(value: string | undefined) {
  if (value === undefined || value.length === 0) return 0;
  const match = syncToken.exec(value);
  const parsed = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError("CalDAV sync token is invalid.");
  }
  return parsed;
}

function token(value: number) {
  return `urn:reserbase:sync:${value}`;
}

function objectLockKey(input: Readonly<{
  href: string;
  organizationId: string;
  principalId: string;
}>) {
  return [
    input.organizationId,
    input.principalId,
    input.href,
  ].join("\0");
}

async function withLocalObjectLock<T>(
  dataSource: DataSource,
  key: string,
  operation: () => Promise<T>,
) {
  const tails = sqliteCalendarLockTails.get(dataSource) ?? new Map();
  sqliteCalendarLockTails.set(dataSource, tails);
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
    if (tails.size === 0) sqliteCalendarLockTails.delete(dataSource);
  }
}

async function withDatabaseObjectLock<T>(
  dataSource: DataSource,
  key: string,
  operation: () => Promise<T>,
) {
  if (dataSource.options.type === "better-sqlite3") {
    return withLocalObjectLock(dataSource, key, operation);
  }
  const digest = createHash("sha256").update(key, "utf8").digest();
  const queryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  const postgres = dataSource.options.type === "postgres";
  const mysqlKey = `rbcal_${digest.toString("hex").slice(0, 58)}`;
  const postgresKey = BigInt.asIntN(64, digest.readBigUInt64BE()).toString();
  let acquired = false;
  try {
    if (postgres) {
      await queryRunner.query("SET lock_timeout TO '10s'");
      await queryRunner.query("SELECT pg_advisory_lock($1::bigint)", [
        postgresKey,
      ]);
      acquired = true;
    } else {
      const rows = await queryRunner.query(
        "SELECT GET_LOCK(?, 10) AS acquired",
        [mysqlKey],
      ) as Array<{ acquired: number | string | null }>;
      acquired = Number(rows[0]?.acquired) === 1;
      if (!acquired) {
        throw Object.assign(new Error("CalDAV object lock timed out."), {
          code: "INVENTORY_CONTENTION",
        });
      }
    }
    return await operation();
  } catch (error) {
    if (isTransientInventoryError(error)) {
      throw Object.assign(new Error("CalDAV object lock timed out."), {
        cause: error,
        code: "INVENTORY_CONTENTION",
      });
    }
    throw error;
  } finally {
    if (acquired) {
      if (postgres) {
        await queryRunner.query("SELECT pg_advisory_unlock($1::bigint)", [
          postgresKey,
        ]);
      } else {
        await queryRunner.query("SELECT RELEASE_LOCK(?)", [mysqlKey]);
      }
    }
    if (postgres) {
      try {
        await queryRunner.query("RESET lock_timeout");
      } catch {
        // Releasing the query runner remains required after connection loss.
      }
    }
    await queryRunner.release();
  }
}

function transaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, "SERIALIZABLE");
}

function errorCode(error: unknown) {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    code?: unknown;
    driverError?: { code?: unknown };
  };
  return candidate.code ?? candidate.driverError?.code;
}

function isUniqueFailure(error: unknown) {
  const code = errorCode(error);
  return code === "23505"
    || code === "ER_DUP_ENTRY"
    || (
      typeof code === "string"
      && code.startsWith("SQLITE_CONSTRAINT")
    );
}

async function retryWrite<T>(
  operation: () => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientInventoryError(error) && !isUniqueFailure(error)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

async function nextSequence(
  manager: EntityManager,
  context: Readonly<{ organizationId: string; principalId: string }>,
) {
  const latest = await manager.getRepository<CalendarSyncChangeRecord>(
    calendarSyncChangeEntityName,
  ).findOne({
    where: context,
    order: { sequence: "DESC" },
    ...(manager.dataSource.options.type === "better-sqlite3"
      ? {}
      : { lock: { mode: "pessimistic_write" as const } }),
  });
  const sequence = (latest?.sequence ?? 0) + 1;
  if (!Number.isSafeInteger(sequence)) {
    throw new RangeError("CalDAV sync sequence is exhausted.");
  }
  return sequence;
}

async function appendChange(
  manager: EntityManager,
  input: Omit<CalendarSyncChangeRecord, "changedAt" | "sequence">,
) {
  if (manager.dataSource.options.type !== "better-sqlite3") {
    // Lock one existing row even when this calendar has no sync history.
    // The sync sequence belongs to the collection, not its individual object.
    await manager.getRepository(principalEntityName)
      .createQueryBuilder("principal")
      .where({ principalId: input.principalId })
      .setLock("pessimistic_write")
      .getOne();
  }
  await manager.getRepository<CalendarSyncChangeRecord>(
    calendarSyncChangeEntityName,
  ).insert({
    ...input,
    changedAt: new Date(),
    sequence: await nextSequence(manager, {
      organizationId: input.organizationId,
      principalId: input.principalId,
    }),
  });
}

export async function readTypeOrmCalendarSeriesProjection(
  dataSource: DataSource,
  manager: EntityManager,
  input: Readonly<{ organizationId: string; bookingSeriesId: string }>,
) {
  const active = requireActiveTransactionManager(dataSource, manager);
  const identity = {
    organizationId: identifier(input.organizationId, "Organization identifier"),
    bookingSeriesId: identifier(input.bookingSeriesId, "Booking series identifier"),
  };
  const series = await active.getRepository<BookingSeriesRecord>(bookingSeriesEntityName)
    .findOneBy(identity);
  if (series === null) return null;
  const members = await active.getRepository<BookingRecord>(bookingEntityName).find({
    where: { ...identity, status: In(["HOLD", "PENDING", "CONFIRMED", "COMPLETED", "NO_SHOW"]) },
    order: { recurrenceId: "ASC", bookingId: "ASC" },
  });
  const overrides = await active.getRepository<BookingOccurrenceOverrideRecord>(
    bookingOccurrenceOverrideEntityName,
  ).findBy(identity);
  const inactive = await active.getRepository<BookingRecord>(bookingEntityName).find({
    where: { ...identity, status: In(["CANCELLED", "REJECTED", "EXPIRED"]) },
    select: { recurrenceId: true, updatedAt: true },
  });
  const memberRecurrences = new Set(members.map(({ recurrenceId }) => recurrenceId));
  const excludedMembers = inactive.filter(({ recurrenceId }) => (
    recurrenceId !== null && !memberRecurrences.has(recurrenceId)
  ));
  return { series, members, overrides, excludedMembers };
}

export function createTypeOrmCalendarRepository(
  dataSource: DataSource,
  activeManager?: EntityManager,
) {
  if (
    typeof dataSource !== "object"
    || dataSource === null
    || typeof dataSource.initialize !== "function"
  ) {
    throw new TypeError("The supplied DataSource is invalid.");
  }

  const readManager = activeManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, activeManager);
  const write = <T>(operation: (manager: EntityManager) => Promise<T>) => (
    activeManager === undefined
      ? retryWrite(() => transaction(dataSource, operation))
      : operation(readManager)
  );

  return Object.freeze({
    async withObjectLock<T>(
      input: Readonly<{
        href: string;
        organizationId: string;
        principalId: string;
      }>,
      operation: () => Promise<T>,
    ) {
      const identity = {
        href: href(input.href),
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
        principalId: identifier(input.principalId, "Principal identifier"),
      };
      if (typeof operation !== "function") {
        throw new TypeError("Calendar object lock operation is invalid.");
      }
      return withDatabaseObjectLock(
        dataSource,
        objectLockKey(identity),
        operation,
      );
    },

    async get(input: Readonly<{
      href: string;
      organizationId: string;
      principalId: string;
    }>) {
      const identity = {
        href: href(input.href),
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
        principalId: identifier(input.principalId, "Principal identifier"),
      };
      return objectCopy(await readManager.getRepository<CalendarObjectRecord>(
        calendarObjectEntityName,
      ).findOneBy(identity));
    },

    async list(input: Readonly<{
      organizationId: string;
      principalId: string;
    }>) {
      const values = await readManager.getRepository<CalendarObjectRecord>(
        calendarObjectEntityName,
      ).find({
        where: {
          organizationId: identifier(
            input.organizationId,
            "Organization identifier",
          ),
          principalId: identifier(
            input.principalId,
            "Principal identifier",
          ),
        },
        order: { href: "ASC" },
      });
      return Object.freeze(values.map((value) => objectCopy(value)!));
    },

    async put(input: Readonly<{
      expectedEtag: string | null;
      object: CalendarObjectRecord;
    }>) {
      const expectedEtag = etag(input.expectedEtag, true);
      const object = storedObject(input.object);
      return write(async (manager) => {
        const repository = manager.getRepository<CalendarObjectRecord>(
          calendarObjectEntityName,
        );
        const identity = {
          href: object.href,
          organizationId: object.organizationId,
          principalId: object.principalId,
        };
        if (expectedEtag === null) {
          if (await repository.existsBy(identity)) return undefined;
          await repository.insert(object);
        } else {
          const result = await repository.update(
            { ...identity, etag: expectedEtag },
            object,
          );
          if (result.affected !== 1) return undefined;
        }
        await appendChange(manager, {
          deleted: false,
          etag: object.etag,
          href: object.href,
          organizationId: object.organizationId,
          principalId: object.principalId,
        });
        return object;
      });
    },

    async delete(input: Readonly<{
      expectedEtag: string;
      href: string;
      organizationId: string;
      principalId: string;
    }>) {
      const identity = {
        etag: etag(input.expectedEtag),
        href: href(input.href),
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
        principalId: identifier(input.principalId, "Principal identifier"),
      };
      return write(async (manager) => {
        const result = await manager.getRepository<CalendarObjectRecord>(
          calendarObjectEntityName,
        ).delete(identity);
        if (result.affected !== 1) return false;
        await appendChange(manager, {
          deleted: true,
          etag: null,
          href: identity.href,
          organizationId: identity.organizationId,
          principalId: identity.principalId,
        });
        return true;
      });
    },

    async changes(input: Readonly<{
      organizationId: string;
      principalId: string;
      since?: string;
    }>) {
      const context = {
        organizationId: identifier(
          input.organizationId,
          "Organization identifier",
        ),
        principalId: identifier(input.principalId, "Principal identifier"),
      };
      const since = parseSyncToken(input.since);
      const repository = readManager.getRepository<CalendarSyncChangeRecord>(
        calendarSyncChangeEntityName,
      );
      const latest = await repository.findOne({
        where: context,
        order: { sequence: "DESC" },
      });
      const current = latest?.sequence ?? 0;
      if (since > current) {
        throw new TypeError("CalDAV sync token is ahead of the collection.");
      }
      const rows = await repository.find({
        where: { ...context, sequence: MoreThan(since) },
        order: { sequence: "ASC" },
      });
      const changes = new Map<string, CalendarRepositorySyncChange>();
      for (const row of rows) {
        changes.set(row.href, Object.freeze({
          deleted: row.deleted,
          etag: row.etag,
          href: row.href,
          sequence: row.sequence,
        }));
      }
      return Object.freeze({
        changes: Object.freeze([...changes.values()]),
        token: token(current),
      });
    },
  });
}
