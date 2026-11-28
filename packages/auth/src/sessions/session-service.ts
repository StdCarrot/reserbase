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
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("Permission version is invalid.");
  }
  return value as number;
}
