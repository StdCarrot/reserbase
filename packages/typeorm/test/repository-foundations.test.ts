import {
  createOrganizationOperationScope,
  requireOrganizationContext,
  type IdempotencyStoreClaimInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";
import { describe, expect, test, vi } from "vitest";
import { readDatabaseTime } from "../src/repositories/database-time.js";
import { createTypeOrmIdempotencyRepository } from "../src/repositories/idempotency-repository.js";

type ClaimTestDialect = "postgres" | "mysql" | "better-sqlite3";

function claimPersistenceInput(): IdempotencyStoreClaimInput {
  return Object.freeze({
    claimId: "claim-one",
    operationId: "booking.create",
    keyDigest: "a".repeat(64),
    requestFingerprint: "b".repeat(64),
    retentionSeconds: 86_400,
  });
}

function claimContext() {
  return createOrganizationOperationScope(requireOrganizationContext({
    principal: { kind: "principal", principalId: "principal-one" },
    organizationId: "organization-one",
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-one",
  }));
}

function uniqueCollision(dialect: ClaimTestDialect): Error {
  if (dialect === "postgres") {
    return Object.assign(new Error("postgres unique collision"), {
      code: "23505",
    });
  }
  if (dialect === "mysql") {
    return Object.assign(new Error("mysql unique collision"), { errno: 1062 });
  }
  return Object.assign(new Error("sqlite unique collision"), {
    code: "SQLITE_CONSTRAINT_UNIQUE",
  });
}

function createClaimReadFixture(
  dialect: ClaimTestDialect,
  insertError = uniqueCollision(dialect),
) {
  const input = claimPersistenceInput();
  const now = new Date("2026-07-15T10:00:00.000Z");
  const winner = {
    claimId: "claim-winner",
    organizationId: "organization-one",
    principalId: "principal-one",
    operation: input.operationId,
    route: input.operationId,
    keyDigest: input.keyDigest,
    requestFingerprint: input.requestFingerprint,
    status: "PENDING",
    createdAt: now,
    expiresAt: new Date("2100-01-01T00:00:00.000Z"),
    outcome: null,
  } as const;
  let insertAttempted = false;
  const getMany = vi.fn(async () => insertAttempted ? [winner] : []);
  const queryBuilder = {
    addOrderBy: vi.fn(),
    getMany,
    orderBy: vi.fn(),
    setLock: vi.fn(),
    take: vi.fn(),
    where: vi.fn(),
  };
  queryBuilder.addOrderBy.mockReturnValue(queryBuilder);
  queryBuilder.orderBy.mockReturnValue(queryBuilder);
  queryBuilder.setLock.mockReturnValue(queryBuilder);
  queryBuilder.take.mockReturnValue(queryBuilder);
  queryBuilder.where.mockReturnValue(queryBuilder);
  const createQueryBuilder = vi.fn(() => queryBuilder);
  const insert = vi.fn(async () => {
    insertAttempted = true;
    throw insertError;
  });
  const repository = {
    createQueryBuilder,
    insert,
  };
  const dataSource = {
    isInitialized: true,
    options: { type: dialect },
  } as unknown as DataSource;
  const queryRunner: {
    manager?: EntityManager;
    isReleased: boolean;
    isTransactionActive: boolean;
  } = {
    isReleased: false,
    isTransactionActive: true,
  };
  let manager: EntityManager;
  const transaction = vi.fn(async (...arguments_: unknown[]) => {
    const operation = arguments_.at(-1) as (
      activeManager: EntityManager,
    ) => Promise<unknown>;
    return operation(manager);
  });
  const query = vi.fn(async () => dialect === "mysql"
    ? [{ current_time_ms: now.getTime() }]
    : [{ current_time: dialect === "postgres" ? now : now.toISOString() }]);
  manager = {
    connection: dataSource,
    queryRunner,
    getRepository: vi.fn(() => repository),
    transaction,
    query,
  } as unknown as EntityManager;
  queryRunner.manager = manager;

  return {
    createQueryBuilder,
    dataSource,
    getMany,
    insert,
    manager,
    queryBuilder,
    transaction,
  };
}

describe("repository persistence foundations", () => {
  test("reads MySQL database time as epoch milliseconds", async () => {
    const query = vi.fn().mockResolvedValue([{
      current_time: "2026-07-15 18:00:00.123",
      current_time_ms: "1784102400123",
    }]);
    const manager = {
      connection: { options: { type: "mysql" } },
      query,
    } as unknown as EntityManager;

    const timestamp = await readDatabaseTime(manager);

    expect(timestamp.getTime()).toBe(1_784_102_400_123);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("UNIX_TIMESTAMP");
    expect(query.mock.calls[0]?.[0]).not.toContain("UTC_TIMESTAMP");
  });

  test.each([
    ["PostgreSQL", "postgres", true],
    ["MySQL", "mysql", true],
    ["SQLite", "better-sqlite3", false],
  ] as const)(
    "locks only the %s unique-collision recovery read when supported",
    async (_label, dialect, supportsLockingRead) => {
      const fixture = createClaimReadFixture(dialect);
      const repository = createTypeOrmIdempotencyRepository(
        fixture.dataSource,
        fixture.manager,
      );

      await expect(repository.claim(
        claimContext(),
        claimPersistenceInput(),
      )).rejects.toMatchObject({
        name: "StableError",
        code: "IDEMPOTENCY_IN_PROGRESS",
      });

      expect(fixture.insert).toHaveBeenCalledOnce();
      expect(fixture.transaction).toHaveBeenCalledTimes(2);
      expect(fixture.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(fixture.getMany).toHaveBeenCalledTimes(2);
      expect(fixture.queryBuilder.setLock).toHaveBeenCalledTimes(
        supportsLockingRead ? 1 : 0,
      );
      if (supportsLockingRead) {
        expect(fixture.queryBuilder.setLock).toHaveBeenCalledWith(
          "pessimistic_write",
        );
      }
      expect(fixture.getMany.mock.invocationCallOrder[0]).toBeLessThan(
        fixture.insert.mock.invocationCallOrder[0] ?? 0,
      );
    },
  );

  test("does not retry a MySQL deadlock as a unique collision", async () => {
    const deadlock = Object.assign(new Error("mysql deadlock"), { errno: 1213 });
    const fixture = createClaimReadFixture("mysql", deadlock);
    const repository = createTypeOrmIdempotencyRepository(
      fixture.dataSource,
      fixture.manager,
    );

    await expect(repository.claim(
      claimContext(),
      claimPersistenceInput(),
    )).rejects.toBe(deadlock);
    expect(fixture.transaction).toHaveBeenCalledOnce();
    expect(fixture.createQueryBuilder).toHaveBeenCalledOnce();
    expect(fixture.getMany).toHaveBeenCalledOnce();
  });
});
