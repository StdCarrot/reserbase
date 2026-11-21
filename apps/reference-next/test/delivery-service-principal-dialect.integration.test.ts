import {
  createSystemOperationScope,
} from "@reserbase/core";
import {
  createDatabaseFixture,
  type DatabaseFixtureDialect,
} from "../../../packages/testing/src/database-fixture.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmSystemAuditRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  provisionReferenceDeliveryServiceAuthority,
} from "../src/delivery-service-principal.js";
import {
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
} from "../src/delivery-runtime.js";

const selectedDialect = process.env.RESERBASE_STAGE5_REFERENCE_DIALECT;
if (
  selectedDialect !== undefined
  && selectedDialect !== "postgres"
  && selectedDialect !== "mysql"
  && selectedDialect !== "sqlite"
) {
  throw new TypeError(
    "RESERBASE_STAGE5_REFERENCE_DIALECT must be postgres, mysql, or sqlite.",
  );
}

const liveDescribe = selectedDialect === undefined ? describe.skip : describe;

liveDescribe("reference delivery service authority on live dialects", () => {
  test(`serializes concurrent first provisioning on ${selectedDialect ?? "disabled"}`, async () => {
    const dialect = selectedDialect as DatabaseFixtureDialect;
    const fixture = await createDatabaseFixture(dialect);
    const namespace = dialect === "postgres"
      ? createDatabaseNamespace({
          dialect,
          schema: "reference_delivery_concurrency",
        })
      : dialect === "mysql"
        && process.env.RESERBASE_STAGE6_MYSQL_NAMESPACE_STRATEGY === "database"
        ? createDatabaseNamespace({ dialect, database: fixture.namespaceDatabaseName })
        : createDatabaseNamespace({ dialect, tablePrefix: "rdc_" });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let first: DataSource | undefined;
    let second: DataSource | undefined;
    try {
      first = fixture.createDataSource(configuration);
      await first.initialize();
      await first.runMigrations();
      if (dialect === "sqlite") {
        second = first;
      } else {
        second = fixture.createDataSource(configuration);
        await second.initialize();
      }
      const systemAdministratorId = "reference-live-delivery-system-admin";
      const firstOrganizationId = "reference-live-delivery-organization-a";
      const secondOrganizationId = "reference-live-delivery-organization-b";
      const replayOrganizationId = "reference-live-delivery-organization-c";
      await first.getRepository("ReserbasePrincipal").insert({
        kind: "principal",
        principalId: systemAdministratorId,
      });
      const organizations = createTypeOrmTenancyRepositories(first)
        .systemOrganizations;
      for (const organizationId of [
        firstOrganizationId,
        secondOrganizationId,
        replayOrganizationId,
      ]) {
        await organizations.insert({
          displayName: `Reference live delivery ${organizationId}`,
          organizationId,
          state: "ACTIVE",
        });
      }
      await expect(first.getRepository("ReserbasePrincipal").countBy({
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      })).resolves.toBe(0);
      for (const organizationId of [
        firstOrganizationId,
        secondOrganizationId,
        replayOrganizationId,
      ]) {
        await expect(first.getRepository("ReserbaseMembership").countBy({
          organizationId,
          principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
        })).resolves.toBe(0);
      }

      const firstScope = createSystemOperationScope({
        principal: { kind: "principal", principalId: systemAdministratorId },
        requestId: "reference-live-delivery-first",
      });
      const secondScope = createSystemOperationScope({
        principal: { kind: "principal", principalId: systemAdministratorId },
        requestId: "reference-live-delivery-second",
      });
      await Promise.all([
        provisionReferenceDeliveryServiceAuthority(
          first,
          firstOrganizationId,
          firstScope,
        ),
        provisionReferenceDeliveryServiceAuthority(
          second,
          secondOrganizationId,
          secondScope,
        ),
      ]);

      await expect(first.getRepository("ReserbasePrincipal").countBy({
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      })).resolves.toBe(1);
      const membershipIds = new Map<string, string>();
      for (const organizationId of [
        firstOrganizationId,
        secondOrganizationId,
      ]) {
        const memberships = await first.getRepository("ReserbaseMembership")
          .findBy({
            organizationId,
            principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
          });
        expect(memberships).toMatchObject([{
          organizationId,
          permissionIds: [
            "reserbase.payment.manage",
            "reserbase.refund.manage",
          ],
          roles: ["ORG_ADMIN"],
          state: "ACTIVE",
        }]);
        membershipIds.set(organizationId, memberships[0]!.membershipId);
        await expect(first.getRepository(
          "ReserbaseMembershipScopeAssignment",
        ).countBy({
          organizationId,
          membershipId: memberships[0]!.membershipId,
        })).resolves.toBe(0);
      }
      let authorityAudits = (await createTypeOrmSystemAuditRepository(first)
        .list({ limit: 100 })).filter((entry) => (
          entry.action === "membership.created"
        ));
      expect(authorityAudits).toHaveLength(2);
      for (const organizationId of [
        firstOrganizationId,
        secondOrganizationId,
      ]) {
        expect(authorityAudits).toEqual(expect.arrayContaining([
          expect.objectContaining({
            actorPrincipalId: systemAdministratorId,
            action: "membership.created",
            target: {
              type: "membership",
              id: membershipIds.get(organizationId),
            },
            changeSummary: {
              operationId: "systemOrganization.create",
              organizationId,
              principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
              roles: ["ORG_ADMIN"],
              permissionIds: [
                "reserbase.payment.manage",
                "reserbase.refund.manage",
              ],
              assignedScopeNodeIds: [],
            },
          }),
        ]));
      }

      await Promise.all([
        provisionReferenceDeliveryServiceAuthority(
          first,
          replayOrganizationId,
          firstScope,
        ),
        provisionReferenceDeliveryServiceAuthority(
          second,
          replayOrganizationId,
          secondScope,
        ),
      ]);
      const replayMemberships = await first.getRepository(
        "ReserbaseMembership",
      ).findBy({
        organizationId: replayOrganizationId,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      });
      expect(replayMemberships).toHaveLength(1);
      authorityAudits = (await createTypeOrmSystemAuditRepository(first)
        .list({ limit: 100 })).filter((entry) => (
          entry.action === "membership.created"
        ));
      expect(authorityAudits).toHaveLength(3);
      const replayAudit = authorityAudits.filter((entry) => (
        entry.target.id === replayMemberships[0]!.membershipId
      ));
      expect(replayAudit).toHaveLength(1);
      expect([
        "reference-live-delivery-first",
        "reference-live-delivery-second",
      ]).toContain(replayAudit[0]!.requestId);

      await Promise.all([
        provisionReferenceDeliveryServiceAuthority(
          first,
          replayOrganizationId,
          firstScope,
        ),
        provisionReferenceDeliveryServiceAuthority(
          second,
          replayOrganizationId,
          secondScope,
        ),
      ]);
      await expect(first.getRepository("ReserbaseMembership").countBy({
        organizationId: replayOrganizationId,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      })).resolves.toBe(1);
      await expect(createTypeOrmSystemAuditRepository(first).list({ limit: 100 }))
        .resolves.toHaveLength(3);
    } finally {
      if (second !== first && second?.isInitialized) await second.destroy();
      if (first?.isInitialized) await first.destroy();
      await fixture.dispose();
    }
  }, 60_000);
});
