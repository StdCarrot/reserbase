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
        "organization.organizationId = membership.organizationId AND organization.state = :active",
      )
      .where("membership.organizationId = :organizationId", { organizationId })
      .andWhere("membership.principalId = :principalId", { principalId })
      .andWhere("membership.state = :active", { active: "ACTIVE" })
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
      .where("client.clientId = :clientId", { clientId })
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
