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
export {
  createOAuthClientRegistry,
  type OAuthClientRegistration,
  type OAuthClientRegistry,
} from "./oauth/client-registry.js";
export {
  createOAuthSigningKeyService,
  type OAuthSigningKeyService,
} from "./oauth/signing-keys.js";
export {
  createExternalIdentityService,
  type ExternalIdentityService,
  type VerifiedExternalIdentity,
} from "./oauth/external-identity.js";
export {
  createOAuthOidcProvider,
  type CreateOAuthOidcProviderOptions,
} from "./oauth/protocol-handler.js";
export {
  createOAuthInteractionController,
  type OAuthInteractionController,
  type OAuthInteractionDescription,
} from "./oauth/interaction-controller.js";
export {
  SUPPORTED_OAUTH_GRANT_TYPES,
  UNSUPPORTED_OAUTH_GRANT_TYPES,
} from "./oauth/grant-policy.js";
export {
  createExchangeCredentialService,
  verifyBearerAccessToken,
  type ExchangeCredentialAuditEvent,
  type ExchangeCredentialAuditSink,
  type ExchangeCredentialRepository,
  type ExchangeCredentialService,
} from "./credentials/token-exchange.js";
export {
  CALDAV_APPLICATION_PASSWORD_SCOPES,
} from "./credentials/caldav-application-password.js";
export {
  createAuthInteractionService,
  type AuthInteractionService,
} from "./interactions/interaction-service.js";
export {
  requireAuthInteractionRenderer,
  type AuthInteractionRenderer,
} from "./interactions/renderer.js";
export {
  createAuthInteractionViewData,
  safeRelativeReturnTo,
  type AuthInteractionKind,
  type AuthInteractionViewData,
  type ExternalProviderView,
} from "./interactions/view-data.js";

export const packageName = "@reserbase/auth" as const;
