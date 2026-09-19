export {
  createAuthAdapter,
  type CreateAuthAdapterOptions,
  type DefaultAuthAdapter,
  type PublicAuthClient,
} from "./create-auth-adapter.js";
export {
  createDefaultIdentityService,
  type CreateDefaultIdentityServiceOptions,
  type DefaultIdentityService,
  type SecurityAuditEvent,
  type SecurityAuditSink,
} from "./default-identity-service.js";
export {
  PASSWORD_HASH_PARAMETERS,
  hashPassword,
  verifyPassword,
} from "./credentials/password.js";
export type {
  DefaultSessionSource,
  IssuedSession,
  ResolvedDefaultSession,
} from "./sessions/session-service.js";

export const packageName = "@reserbase/auth" as const;
