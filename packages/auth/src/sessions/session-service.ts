export type DefaultSessionSource =
  | "PASSWORD"
  | "EXTERNAL"
  | "RECOVERY"
  | "SERVICE";

export const recentInteractiveSessionSeconds = 5 * 60;

export type IssuedSession = Readonly<{
  expiresAt: string;
  sessionId: string;
  token: string;
}>;

export type ResolvedDefaultSession = Readonly<{
  expiresAt: string;
  organizationId?: string;
  permissionVersion: number;
  principalId: string;
  sessionId: string;
  source: DefaultSessionSource;
}>;

export function requireSessionSource(
  value: unknown,
): DefaultSessionSource {
  if (
    value !== "PASSWORD"
    && value !== "EXTERNAL"
    && value !== "RECOVERY"
    && value !== "SERVICE"
  ) {
    throw new TypeError("Session source is invalid.");
  }
  return value;
}

export function requirePermissionVersion(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new TypeError("Permission version is invalid.");
  }
  return value;
}

export async function matchesSessionPermissionVersion(
  session: ResolvedDefaultSession,
  resolveVersion: (identity: Readonly<{ organizationId?: string; principalId: string }>) => Promise<number>,
) {
  try {
    return requirePermissionVersion(await resolveVersion({
      ...(session.organizationId === undefined ? {} : { organizationId: session.organizationId }),
      principalId: session.principalId,
    })) === session.permissionVersion;
  } catch {
    return false;
  }
}
