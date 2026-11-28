import type { CoreFormDefinition } from "./core-forms.js";

export const USER_CREATE_FORM = Object.freeze({
  operationId: "user.create",
  title: "Create user",
  fields: Object.freeze([
    Object.freeze({
      name: "principalId",
      label: "Principal identifier",
    }),
  ]),
} as const satisfies CoreFormDefinition);

export const API_CREDENTIAL_CREATE_FORM = Object.freeze({
  operationId: "apiCredential.create",
  title: "Create API credential",
  fields: Object.freeze([
    Object.freeze({ name: "label", label: "Credential label" }),
    Object.freeze({ name: "scopes", label: "Scopes as JSON", kind: "json" }),
    Object.freeze({ name: "subjectKind", label: "Subject kind" }),
    Object.freeze({
      name: "expiresAt",
      label: "Expiry instant",
      required: false,
    }),
  ]),
} as const satisfies CoreFormDefinition);

export const OAUTH_CLIENT_CREATE_FORM = Object.freeze({
  operationId: "oauthClient.create",
  title: "Register OAuth client",
  fields: Object.freeze([
    Object.freeze({ name: "clientId", label: "OAuth client identifier" }),
    Object.freeze({ name: "clientType", label: "Client type" }),
    Object.freeze({
      name: "redirectUris",
      label: "Redirect URIs as JSON",
      kind: "json",
    }),
    Object.freeze({
      name: "grantTypes",
      label: "Grant types as JSON",
      kind: "json",
    }),
    Object.freeze({ name: "scopes", label: "Scopes as JSON", kind: "json" }),
  ]),
} as const satisfies CoreFormDefinition);

export const SIGNING_KEY_ROTATE_FORM = Object.freeze({
  operationId: "signingKey.rotate",
  title: "Rotate signing key",
  fields: Object.freeze([
    Object.freeze({ name: "overlapSeconds", label: "Overlap seconds", kind: "number" }),
  ]),
} as const satisfies CoreFormDefinition);

export const SESSION_REVOKE_FORM = Object.freeze({
  operationId: "authSession.revoke",
  title: "Revoke session",
  pathFields: Object.freeze([
    Object.freeze({ name: "sessionId", label: "Session identifier" }),
  ]),
  bodyFields: Object.freeze([]),
});

export const API_CREDENTIAL_REVOKE_FORM = Object.freeze({
  operationId: "apiCredential.revoke",
  title: "Revoke API credential",
  pathFields: Object.freeze([
    Object.freeze({ name: "credentialId", label: "Credential identifier" }),
  ]),
  bodyFields: Object.freeze([]),
});

export const OAUTH_CLIENT_REVOKE_FORM = Object.freeze({
  operationId: "oauthClient.revoke",
  title: "Revoke OAuth client",
  pathFields: Object.freeze([
    Object.freeze({ name: "clientId", label: "OAuth client identifier" }),
  ]),
  bodyFields: Object.freeze([]),
});

export const SIGNING_KEY_REVOKE_FORM = Object.freeze({
  operationId: "signingKey.revoke",
  title: "Revoke signing key",
  pathFields: Object.freeze([
    Object.freeze({ name: "keyId", label: "Signing key identifier" }),
  ]),
  bodyFields: Object.freeze([]),
});

export const MULTI_FACTOR_RESET_FORM = Object.freeze({
  operationId: "multiFactor.reset",
  title: "Reset multi-factor authentication",
  pathFields: Object.freeze([
    Object.freeze({ name: "principalId", label: "Principal identifier" }),
  ]),
  bodyFields: Object.freeze([]),
});
