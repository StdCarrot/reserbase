import {
  StableError,
  requireIdentifier,
  requireTrustedOrganizationId,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type { EntityManager, ObjectLiteral } from "typeorm";

export function tenantRecordNotFound(cause?: unknown): StableError {
  return new StableError(
    "TENANT_RECORD_NOT_FOUND",
    "The requested organization record was not found.",
    cause === undefined ? {} : { cause },
  );
}

export function organizationRecordNotFound(cause?: unknown): StableError {
  return new StableError(
    "ORGANIZATION_NOT_FOUND",
    "The requested organization was not found.",
    cause === undefined ? {} : { cause },
  );
}

export function tenantIdentity<const Property extends string>(
  context: TrustedOrganizationContext,
  recordId: unknown,
  property: Property,
): Readonly<{ organizationId: string } & Record<Property, string>> {
  return Object.freeze({
    organizationId: requireTrustedOrganizationId(context),
    [property]: requireIdentifier(recordId),
  }) as Readonly<{ organizationId: string } & Record<Property, string>>;
}

export function requireDistinctIdentifiers(
  values: readonly string[],
  label: string,
): readonly string[] {
  if (!Array.isArray(values)) {
    throw new TypeError(`${label} must be an array of identifiers.`);
  }
  const copy = values.map((value) => requireIdentifier(value));
  if (new Set(copy).size !== copy.length) {
    throw new TypeError(`${label} must not contain duplicate identifiers.`);
  }
  return Object.freeze(copy);
}

export async function requireTenantRelations(
  manager: EntityManager,
  entityName: string,
  organizationId: string,
  identifierProperty: string,
  identifiers: readonly string[],
): Promise<void> {
  for (const identifier of identifiers) {
    const exists = await manager.getRepository(entityName).exists({
      where: {
        organizationId,
        [identifierProperty]: identifier,
      } as ObjectLiteral,
    });
    if (!exists) {
      throw tenantRecordNotFound();
    }
  }
}

export async function requireGlobalRelation(
  manager: EntityManager,
  entityName: string,
  identifierProperty: string,
  identifier: string,
): Promise<void> {
  const exists = await manager.getRepository(entityName).exists({
    where: { [identifierProperty]: identifier } as ObjectLiteral,
  });
  if (!exists) {
    throw tenantRecordNotFound();
  }
}

export function isForeignKeyFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    driverError?: { code?: unknown; errno?: unknown };
  };
  const code = candidate.code ?? candidate.driverError?.code;
  const errno = candidate.errno ?? candidate.driverError?.errno;
  return code === "23503"
    || code === "SQLITE_CONSTRAINT_FOREIGNKEY"
    || errno === 1452;
}

export function normalizeForeignKeyFailure(error: unknown): never {
  if (isForeignKeyFailure(error)) {
    throw tenantRecordNotFound(error);
  }
  throw error;
}
