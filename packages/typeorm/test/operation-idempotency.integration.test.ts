import { createHash } from "node:crypto";

import {
  createOrganizationOperationScope,
  createStoredIdempotencyFailure,
  createSystemOperationScope,
  requireOrganizationContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmIdempotencyRepository,
  createTypeOrmSystemIdempotencyRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

describe("operation-scoped idempotency persistence", () => {
  test("replays legacy organization outcomes and isolates system operations", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "operation_idempotency_",
    });
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...createReserbaseDataSourceConfiguration(namespace),
    });
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
      const tenancy = createTypeOrmTenancyRepositories(dataSource);
      await tenancy.systemOrganizations.insert({
        organizationId: "organization-a",
        displayName: "Organization A",
        state: "ACTIVE",
      });
      await dataSource.getRepository("ReserbasePrincipal").insert({
        principalId: "principal-a",
        kind: "principal",
      });
      const context = requireOrganizationContext({
        principal: { kind: "principal", principalId: "principal-a" },
        organizationId: "organization-a",
        locale: "en",
        timeZone: "UTC",
        permissions: [],
        requestId: "request-organization-a",
      });
      const organizationScope = createOrganizationOperationScope(context);
      const systemScope = createSystemOperationScope({
        principal: { kind: "principal", principalId: "principal-a" },
        requestId: "request-system",
      });
      const keyDigest = digest("shared-key");
      const requestFingerprint = digest("same-request");
      await dataSource.getRepository("ReserbaseIdempotencyRecord").insert({
        claimId: "legacy-claim",
        organizationId: "organization-a",
        principalId: "principal-a",
        operation: "booking.create",
        route: "/api/reserbase/v1/bookings",
        keyDigest,
        requestFingerprint,
        status: "COMPLETED",
        createdAt: new Date("2026-07-21T00:00:00.000Z"),
        expiresAt: new Date("2100-01-01T00:00:00.000Z"),
        outcome: JSON.stringify({
          status: 201,
          headers: { location: "/api/reserbase/v1/bookings/booking-a" },
          body: { bookingId: "booking-a" },
        }),
      });

      const organization = createTypeOrmIdempotencyRepository(dataSource);
      await expect(organization.claim(organizationScope, {
        claimId: "new-claim-is-not-stored",
        operationId: "booking.create",
        keyDigest,
        requestFingerprint,
        retentionSeconds: 86_400,
      })).resolves.toEqual({
        state: "REPLAY",
        outcome: {
          category: "CREATED",
          payload: { bookingId: "booking-a" },
        },
      });
      expect(await dataSource.getRepository("ReserbaseIdempotencyRecord").count())
        .toBe(1);

      const failure = createStoredIdempotencyFailure({
        code: "TENANT_RECORD_NOT_FOUND",
        message: "The tenant record was not found.",
        details: { recordKind: "booking" },
      });
      const failureInput = {
        claimId: "organization-failure",
        operationId: "booking.cancel",
        keyDigest: digest("organization-failure-key"),
        requestFingerprint,
        retentionSeconds: 86_400,
      } as const;
      await expect(organization.claim(organizationScope, failureInput))
        .resolves.toEqual({
          state: "STARTED",
          claimId: "organization-failure",
        });
      await expect(organization.fail(organizationScope, {
        claimId: "organization-failure",
        failure,
      })).resolves.toEqual(failure);
      await expect(organization.claim(organizationScope, {
        ...failureInput,
        claimId: "organization-failure-replay",
      })).rejects.toMatchObject({
        code: "TENANT_RECORD_NOT_FOUND",
        message: "The tenant record was not found.",
        details: { recordKind: "booking" },
      });

      const system = createTypeOrmSystemIdempotencyRepository(dataSource);
      for (const [claimId, operationId] of [
        ["system-create", "systemOrganization.create"],
        ["system-update", "systemOrganization.update"],
        ["system-deactivate", "systemOrganization.deactivate"],
      ] as const) {
        await expect(system.claim(systemScope, {
          claimId,
          operationId,
          keyDigest,
          requestFingerprint,
          retentionSeconds: 86_400,
        })).resolves.toEqual({ state: "STARTED", claimId });
      }
      expect(await dataSource.getRepository(
        "ReserbaseSystemIdempotencyRecord",
      ).count()).toBe(3);
    } finally {
      await dataSource.destroy();
    }
  });
});
