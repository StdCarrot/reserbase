import type { DataSource } from "typeorm";

import { createTypeormOidcAdapter } from "../typeorm-oidc-adapter.js";

export const oauthGrantLifetimeSeconds = 30 * 24 * 60 * 60;

export type OAuthInteractiveIdentity = Readonly<{
  organizationId?: string;
  principalId: string;
}>;

export type OAuthInteractiveIdentityResolver = (
  cookie: string,
) => Promise<OAuthInteractiveIdentity | undefined>;

export type OAuthPermissionVersionResolver = (
  identity: OAuthInteractiveIdentity,
) => Promise<number>;

function exactComparison(dataSource: DataSource, left: string, right: string) {
  const equality = `${left} = ${right}`;
  if (dataSource.options.type !== "mysql") return equality;
  return `(${equality} AND CAST(CONVERT(${left} USING utf8mb4) AS BINARY)`
    + ` = CAST(CONVERT(${right} USING utf8mb4) AS BINARY))`;
}

export async function hasActiveOAuthMembership(
  dataSource: DataSource,
  principalId: string,
  organizationId: string,
) {
  const runner = dataSource.createQueryRunner("master");
  try {
    return await runner.manager.getRepository("ReserbaseMembership")
      .createQueryBuilder("membership")
      .innerJoin(
        "ReserbaseOrganization",
        "organization",
        exactComparison(dataSource, "organization.organizationId", "membership.organizationId"),
      )
      .innerJoin(
        "ReserbasePrincipal",
        "principal",
        exactComparison(dataSource, "principal.principalId", "membership.principalId"),
      )
      .where(exactComparison(dataSource, "membership.organizationId", ":organizationId"), { organizationId })
      .andWhere(exactComparison(dataSource, "membership.principalId", ":principalId"), { principalId })
      .andWhere(exactComparison(dataSource, "organization.state", ":active"), { active: "ACTIVE" })
      .andWhere(exactComparison(dataSource, "membership.state", ":active"))
      .getExists();
  } finally {
    await runner.release();
  }
}

async function hasActiveClient(dataSource: DataSource, clientId: string) {
  const runner = dataSource.createQueryRunner("master");
  try {
    return await runner.manager.getRepository("ReserbaseOAuthClient")
      .createQueryBuilder("client")
      .where(exactComparison(dataSource, "client.clientId", ":clientId"), { clientId })
      .andWhere("client.revokedAt IS NULL")
      .getExists();
  } finally {
    await runner.release();
  }
}

export function createOAuthGrantBindings(
  dataSource: DataSource,
  credentialProtectionKey: Uint8Array,
) {
  const adapter = createTypeormOidcAdapter(dataSource, credentialProtectionKey, {
    insertOnly: true,
  });
  const bindings = adapter("ReserbaseOAuthGrantBinding");
  const grants = adapter("Grant");
  return {
    async find(grantId: string, principalId: string, clientId: string) {
      const grant = await grants.find(grantId);
      if (grant?.accountId !== principalId || grant.clientId !== clientId
        || !await hasActiveClient(dataSource, clientId)) {
        return undefined;
      }
      const row = await bindings.find(grantId);
      if (row?.grantId !== grantId || row.accountId !== principalId
        || row.clientId !== clientId) return undefined;
      const organizationId = row.extra?.organizationId;
      if (typeof organizationId === "string" && organizationId.length > 0) {
        return { organizationId, principalId };
      }
      return undefined;
    },
    async save(
      grantId: string,
      clientId: string,
      identity: Readonly<{ organizationId: string; principalId: string }>,
    ) {
      await bindings.upsert(grantId, {
        grantId,
        accountId: identity.principalId,
        clientId,
        extra: { organizationId: identity.organizationId },
      }, oauthGrantLifetimeSeconds);
    },
  };
}

export interface OAuthGrantLifecycle {
  readonly bindings: ReturnType<typeof createOAuthGrantBindings>;
  readonly resolveInteractiveIdentity: OAuthInteractiveIdentityResolver;
  readonly permissionVersion: OAuthPermissionVersionResolver;
  hasActiveMembership(principalId: string, organizationId: string): Promise<boolean>;
}
