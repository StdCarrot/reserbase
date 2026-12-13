import {
  requireIdentifier,
  requireTrustedOrganizationId,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { Brackets, type DataSource, type ObjectLiteral, type SelectQueryBuilder } from "typeorm";

import { membershipEntityName } from "../entities/membership.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import {
  offeringInvitationEntityName,
  type OfferingInvitationRecord,
} from "../entities/offering-invitation.js";
import {
  serviceOfferingEntityName,
} from "../entities/service-offering.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { runInTransaction } from "./transaction.js";

export function applyInviteOnlyOfferingAudience<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>,
  alias: string,
  principalId: string | null,
) {
  const organizationOffers = `${alias}.visibility <> 'INVITE_ONLY'`;
  if (principalId === null) return query.andWhere(organizationOffers);
  const exact = (left: string, right: string) => exactIdentityComparison(query.dataSource, left, right);

  const audience = query.subQuery()
    .select("1")
    .from(membershipEntityName, "audienceMember")
    .innerJoin(principalEntityName, "audiencePrincipal", exact("audiencePrincipal.principalId", "audienceMember.principalId"))
    .leftJoin(offeringInvitationEntityName, "invitation", [
      exact("invitation.organizationId", "audienceMember.organizationId"),
      exact("invitation.membershipId", "audienceMember.membershipId"),
      exact("invitation.serviceOfferingId", `${alias}.serviceOfferingId`),
    ].join(" AND "))
    .where(exact("audienceMember.organizationId", `${alias}.organizationId`))
    .andWhere(exact("audienceMember.principalId", ":offeringAudiencePrincipalId"), {
      offeringAudiencePrincipalId: requireIdentifier(principalId),
    })
    .andWhere("audienceMember.state = 'ACTIVE'")
    .andWhere(new Brackets((condition) => condition
      .where(exact(`${alias}.ownerPrincipalId`, "audienceMember.principalId"))
      .orWhere("invitation.membershipId IS NOT NULL")));
  return query.andWhere(new Brackets((condition) => condition
    .where(organizationOffers)
    .orWhere(`EXISTS ${audience.getQuery()}`)))
    .setParameters(audience.getParameters());
}

export function applyActiveOfferingAudience<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, alias: string, principalId: string | null,
) {
  const exact = (left: string, right: string) => exactIdentityComparison(query.dataSource, left, right);
  const activeOrganization = query.subQuery().select("1").from(organizationEntityName, "offeringOrganization")
    .where(exact("offeringOrganization.organizationId", `${alias}.organizationId`))
    .andWhere("offeringOrganization.state = 'ACTIVE'");
  query.andWhere(`${alias}.state = 'ACTIVE'`).andWhere(`EXISTS ${activeOrganization.getQuery()}`);
  if (principalId === null) return query.andWhere(`${alias}.visibility = 'PUBLIC'`);
  const member = query.subQuery().select("1").from(membershipEntityName, "activeAudienceMember")
    .innerJoin(principalEntityName, "activeAudiencePrincipal", exact("activeAudiencePrincipal.principalId", "activeAudienceMember.principalId"))
    .where(exact("activeAudienceMember.organizationId", `${alias}.organizationId`))
    .andWhere("activeAudienceMember.state = 'ACTIVE'")
    .andWhere(exact("activeAudienceMember.principalId", ":activeAudiencePrincipalId"), {
      activeAudiencePrincipalId: requireIdentifier(principalId),
    });
  query.andWhere(`(${alias}.visibility = 'PUBLIC' OR EXISTS ${member.getQuery()})`)
    .setParameters(member.getParameters());
  return applyInviteOnlyOfferingAudience(query, alias, principalId);
}

export function createTypeOrmOfferingInvitationRepository(dataSource: DataSource) {
  const update = async (
    context: TrustedOrganizationContext,
    serviceOfferingId: string,
    membershipId: string,
    action: "grant" | "revoke",
  ) => {
    const organizationId = requireTrustedOrganizationId(context);
    const principalId = context.principal.kind === "principal" ? context.principal.principalId : null;
    const target = {
      organizationId,
      serviceOfferingId: requireIdentifier(serviceOfferingId),
      membershipId: requireIdentifier(membershipId),
    };
    return runInTransaction(dataSource, async (manager) => {
      const offering = await manager.getRepository(serviceOfferingEntityName)
        .findOneBy({
          organizationId,
          serviceOfferingId: target.serviceOfferingId,
          visibility: "INVITE_ONLY",
          state: "ACTIVE",
        });
      const memberships = manager.getRepository(membershipEntityName);
      const owner = principalId === null ? null : await memberships.findOneBy({
        organizationId, principalId, state: "ACTIVE",
      });
      if (offering === null || offering.ownerPrincipalId !== principalId || owner === null
        || !Array.isArray(owner.permissionIds) || !owner.permissionIds.includes("reserbase.catalog.publish")) {
        throw tenantRecordNotFound();
      }
      const invitations = manager.getRepository<OfferingInvitationRecord>(offeringInvitationEntityName);
      if (action === "grant") {
        const recipient = await memberships.findOneBy({ organizationId, membershipId: target.membershipId, state: "ACTIVE" });
        if (recipient === null) throw tenantRecordNotFound();
        await invitations.createQueryBuilder().insert().values(target).orIgnore().execute();
      } else {
        await invitations.delete(target);
      }
    });
  };

  return Object.freeze({
    grant: (context: TrustedOrganizationContext, serviceOfferingId: string, membershipId: string) => (
      update(context, serviceOfferingId, membershipId, "grant")
    ),
    revoke: (context: TrustedOrganizationContext, serviceOfferingId: string, membershipId: string) => (
      update(context, serviceOfferingId, membershipId, "revoke")
    ),
  });
}
