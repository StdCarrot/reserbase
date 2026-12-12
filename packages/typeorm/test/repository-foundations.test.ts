import {
  createOrganizationOperationScope,
  createPublicCursorQuery,
  requireOrganizationContext,
  type IdempotencyStoreClaimInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";
import { describe, expect, test, vi } from "vitest";
import { readDatabaseTime } from "../src/repositories/database-time.js";
import { createTypeOrmTenancyRepositories } from "../src/repositories/create-tenancy-repositories.js";
import { createTypeOrmIdempotencyRepository } from "../src/repositories/idempotency-repository.js";
import { createTypeOrmPublicCatalogRepository } from "../src/repositories/public-catalog-repository.js";
import { createTypeOrmPublicTenancyRepositories } from "../src/repositories/public-tenancy-repository.js";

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

function repositoryContext() {
  return requireOrganizationContext({
    principal: { kind: "principal", principalId: "principal-one" },
    organizationId: "organization-one",
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-one",
  });
}

function claimContext() {
  return createOrganizationOperationScope(repositoryContext());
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
  test("caches selected tenancy adapters and opens the service repository on its first read", async () => {
    const findOneBy = vi.fn(async () => null);
    const getRepository = vi.fn((_target: unknown) => Object.freeze({ findOneBy }));
    const dataSource = {
      getRepository,
      manager: { getRepository },
      isInitialized: true,
      options: { type: "better-sqlite3" },
    } as unknown as DataSource;

    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const publicTenancy = createTypeOrmPublicTenancyRepositories(dataSource);

    expect(getRepository).not.toHaveBeenCalled();
    expect(tenancy.services).toBe(tenancy.services);
    expect(getRepository).not.toHaveBeenCalled();
    expect(publicTenancy.scopes).toBe(publicTenancy.scopes);
    expect(getRepository).toHaveBeenCalledExactlyOnceWith("ReserbaseScopeNode");
    await expect(tenancy.services.findById(repositoryContext(), "service-one")).resolves.toBeNull();
    expect(getRepository.mock.calls.map(([target]) => target)).toEqual([
      "ReserbaseScopeNode",
      "ReserbaseService",
    ]);
    expect(findOneBy).toHaveBeenCalledExactlyOnceWith({ organizationId: "organization-one", serviceId: "service-one" });
  });

  test("loads the selected public catalog page and its assignments in one read snapshot", async () => {
    const connection = { options: { type: "postgres" } };
    const resource = {
      organizationId: "organization-one", resourceId: "resource-one", primaryScopeNodeId: "scope-one",
      displayName: "Resource one", ownerKind: "ORGANIZATION", capacityState: "UNLIMITED", state: "ACTIVE",
    };
    const pageQuery = {
      connection,
      getMany: vi.fn(async () => [resource]),
      orderBy: vi.fn().mockReturnThis(),
      take: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
    };
    const resourceQuery = {
      connection,
      select: vi.fn().mockReturnThis(),
      addSelect: vi.fn().mockReturnThis(),
      from: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      getRawAndEntities: vi.fn(async () => ({
        entities: [resource], raw: [{ assignment_scope_node_id: "scope-two" }],
      })),
    };
    const getTransactionalRepository = vi.fn((_target: string) => ({
      createQueryBuilder: vi.fn(() => pageQuery),
    }));
    const manager = {
      connection,
      getRepository: getTransactionalRepository,
      createQueryBuilder: vi.fn(() => resourceQuery),
    } as unknown as EntityManager;
    const transaction = vi.fn(async (_isolation: string, action: (manager: EntityManager) => Promise<unknown>) => action(manager));
    const getRepository = vi.fn();
    const dataSource = {
      getRepository,
      isInitialized: true,
      options: connection.options,
      transaction,
    } as unknown as DataSource;
    const catalog = createTypeOrmPublicCatalogRepository(dataSource);

    expect(getRepository).not.toHaveBeenCalled();
    await expect(catalog.listResources(
      claimContext(),
      createPublicCursorQuery({}),
    )).resolves.toMatchObject({
      items: [{ resourceId: "resource-one", additionalScopeNodeIds: ["scope-two"] }], nextCursor: null,
    });
    expect(transaction).toHaveBeenCalledExactlyOnceWith("REPEATABLE READ", expect.any(Function));
    expect(getTransactionalRepository).toHaveBeenCalledExactlyOnceWith("ReserbaseResource");
    expect(getRepository).not.toHaveBeenCalled();
    expect(pageQuery.where).toHaveBeenCalledExactlyOnceWith("resource.organizationId = :organizationId", { organizationId: "organization-one" });
    expect(resourceQuery.where).toHaveBeenCalledExactlyOnceWith("resource.organizationId = :organizationId", { organizationId: "organization-one" });
    expect(resourceQuery.andWhere).toHaveBeenCalledExactlyOnceWith("resource.resourceId = :resourceId", { resourceId: "resource-one" });
  });

  test("reads PostgreSQL wall time independently of the transaction start", async () => {
    const current = new Date("2026-07-15T18:00:00.123Z");
    const query = vi.fn().mockResolvedValue([{ current_time: current }]);
    const manager = {
      connection: { options: { type: "postgres" } },
      query,
    } as unknown as EntityManager;

    await expect(readDatabaseTime(manager, { wallClock: true })).resolves.toEqual(current);
    expect(query).toHaveBeenCalledWith('SELECT clock_timestamp() AS "current_time"');
  });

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
