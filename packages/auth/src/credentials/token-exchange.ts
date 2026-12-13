import {
  createPublicKey,
  createPrivateKey,
  randomUUID,
  sign,
  verify,
  type JsonWebKey as NodeJsonWebKey,
} from "node:crypto";

import type { JWK, JWKS } from "oidc-provider";
import { IsNull, type DataSource } from "typeorm";

import {
  issueOpaqueApiCredential,
  parseOpaqueApiCredential,
  validateCredentialScopes,
  type ApiCredentialSubjectKind,
} from "./api-credential.js";
import {
  CALDAV_APPLICATION_PASSWORD_SCOPES,
  issueOpaqueApplicationPassword,
  parseOpaqueApplicationPassword,
} from "./caldav-application-password.js";
import {
  createCredentialProtectionContext,
  credentialDigest,
  equalCredentialDigest,
} from "./credential-protection.js";
import { readDatabaseTime } from "../database-time.js";
import {
  createOAuthGrantBindings,
  hasActiveOAuthMembership,
} from "../oauth/grant-binding.js";
import { createOAuthSigningKeyService } from "../oauth/signing-keys.js";
import { requirePermissionVersion } from "../sessions/session-service.js";

const accessTokenLifetimeSeconds = 900;

type ApiCredentialRow = Readonly<{
  credentialId: string;
  organizationId: string;
  principalId: string;
  subjectKind: ApiCredentialSubjectKind;
  label: string;
  secretHash: string;
  scopes: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}>;

type ApplicationPasswordRow = Readonly<{
  applicationPasswordId: string;
  organizationId: string;
  principalId: string;
  label: string;
  secretHash: string;
  scopes: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}>;

export type ExchangeCredentialRepository = Readonly<{
  now(): Promise<Date>;
  insertApiCredential(record: ApiCredentialRow): Promise<void>;
  listApiCredentials(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<ApiCredentialRow[]>;
  findApiCredential(input: Readonly<{
    credentialId: string;
    organizationId: string;
  }>): Promise<ApiCredentialRow | null>;
  touchApiCredential(input: Readonly<{
    credentialId: string;
    organizationId: string;
  }>): Promise<Date | undefined>;
  revokeApiCredential(input: Readonly<{
    credentialId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<boolean>;
  insertApplicationPassword(record: ApplicationPasswordRow): Promise<void>;
  listApplicationPasswords(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<ApplicationPasswordRow[]>;
  findApplicationPassword(input: Readonly<{
    applicationPasswordId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<ApplicationPasswordRow | null>;
  touchApplicationPassword(input: Readonly<{
    applicationPasswordId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<Date | undefined>;
  revokeApplicationPassword(input: Readonly<{
    applicationPasswordId: string;
    organizationId: string;
    principalId: string;
  }>): Promise<boolean>;
}>;

export type ExchangeCredentialAuditEvent = Readonly<{
  action: string;
  credentialId?: string;
  applicationPasswordId?: string;
  organizationId: string;
  principalId: string;
  summary: Readonly<Record<string, unknown>>;
}>;

export type ExchangeCredentialAuditSink = Readonly<{
  append(event: ExchangeCredentialAuditEvent): Promise<void>;
}>;

function requiredText(value: string, name: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim() !== value
    || value.length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${name} is invalid.`);
  }
  return value;
}

function optionalExpiry(value: Date | undefined) {
  if (value === undefined) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError("Credential expiry is invalid.");
  }
  return new Date(value);
}

function parseScopes(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) throw new TypeError();
    return validateCredentialScopes(parsed as string[]);
  } catch (error) {
    throw new TypeError("Stored credential scopes are invalid.", {
      cause: error,
    });
  }
}

function publicApiCredential(row: ApiCredentialRow) {
  return Object.freeze({
    credentialId: row.credentialId,
    organizationId: row.organizationId,
    principalId: row.principalId,
    subjectKind: row.subjectKind,
    label: row.label,
    scopes: parseScopes(row.scopes),
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: row.expiresAt === null
      ? null
      : new Date(row.expiresAt).toISOString(),
    lastUsedAt: row.lastUsedAt === null
      ? null
      : new Date(row.lastUsedAt).toISOString(),
    revokedAt: row.revokedAt === null
      ? null
      : new Date(row.revokedAt).toISOString(),
  });
}

function publicApplicationPassword(row: ApplicationPasswordRow) {
  return Object.freeze({
    applicationPasswordId: row.applicationPasswordId,
    organizationId: row.organizationId,
    principalId: row.principalId,
    label: row.label,
    scopes: parseScopes(row.scopes),
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: row.expiresAt === null
      ? null
      : new Date(row.expiresAt).toISOString(),
    lastUsedAt: row.lastUsedAt === null
      ? null
      : new Date(row.lastUsedAt).toISOString(),
    revokedAt: row.revokedAt === null
      ? null
      : new Date(row.revokedAt).toISOString(),
  });
}

function invalidApiCredential(): never {
  throw new TypeError("API credential is invalid.");
}

function base64UrlJson(value: unknown) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function parseJwtPart(value: string, label: string) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new TypeError(`Bearer token ${label} is invalid.`);
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (
      typeof parsed !== "object"
      || parsed === null
      || Array.isArray(parsed)
    ) {
      throw new TypeError();
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new TypeError(`Bearer token ${label} is invalid.`, {
      cause: error,
    });
  }
}

async function requireActiveApiCredential(
  dataSource: DataSource,
  credentialId: string,
  organizationId: string,
  principalId: string,
) {
  const runner = dataSource.createQueryRunner("master");
  const { manager } = runner;
  try {
    const row = await manager.getRepository<ApiCredentialRow>(
      "ReserbaseApiCredential",
    ).findOne({
      select: {
        credentialId: true,
        expiresAt: true,
        organizationId: true,
        principalId: true,
      },
      where: {
        credentialId,
        organizationId,
        principalId,
        revokedAt: IsNull(),
      },
    });
    if (
      row === null
      || row.credentialId !== credentialId
      || row.organizationId !== organizationId
      || row.principalId !== principalId
    ) {
      invalidApiCredential();
    }
    if (row.expiresAt !== null) {
      const now = await readDatabaseTime(manager);
      if (!(row.expiresAt.getTime() > now.getTime())) invalidApiCredential();
    }
  } finally {
    await runner.release();
  }
}

export async function verifyBearerAccessToken(
  token: string,
  options: Readonly<{
    audience: string;
    credentialProtectionKey: Uint8Array;
    dataSource: DataSource;
    issuer: string;
    permissionVersion?(input: Readonly<{
      organizationId?: string;
      principalId: string;
    }>): Promise<number>;
  }>,
) {
  const [encodedHeader, encodedPayload, encodedSignature, extra] =
    token.split(".");
  if (
    encodedHeader === undefined
    || encodedPayload === undefined
    || encodedSignature === undefined
    || extra !== undefined
  ) {
    throw new TypeError("Bearer token is invalid.");
  }
  const header = parseJwtPart(encodedHeader, "header");
  const payload = parseJwtPart(encodedPayload, "payload");
  if (
    header.alg !== "ES256"
    || typeof header.kid !== "string"
    || typeof payload.iss !== "string"
    || payload.iss.replace(/\/$/u, "") !== options.issuer.replace(/\/$/u, "")
    || (
      payload.aud !== options.audience
      && !(
        Array.isArray(payload.aud)
        && payload.aud.includes(options.audience)
      )
    )
    || typeof payload.sub !== "string"
    || payload.sub.length === 0
    || typeof payload.exp !== "number"
    || !Number.isSafeInteger(payload.exp)
    || typeof payload.iat !== "number"
    || !Number.isSafeInteger(payload.iat)
    || (
      payload.active_organization !== undefined
      && (
        typeof payload.active_organization !== "string"
        || payload.active_organization.length === 0
      )
    )
  ) {
    throw new TypeError("Bearer token claims are invalid.");
  }
  const permissionVersion = requirePermissionVersion(payload.permission_version);
  const now = Math.floor(Date.now() / 1_000);
  if (payload.exp <= now || payload.iat > now + 60) {
    throw new TypeError("Bearer token is expired or not active.");
  }
  const jwks = await createOAuthSigningKeyService({
    credentialProtectionKey: options.credentialProtectionKey,
    dataSource: options.dataSource,
  }).loadPublicJwks();
  const jwk = jwks.keys.find((candidate) => (
    candidate.kid === header.kid
    && candidate.kty === "EC"
    && candidate.crv === "P-256"
  ));
  if (
    jwk === undefined
    || !verify(
      "sha256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii"),
      {
        key: createPublicKey({
          format: "jwk",
          key: jwk as unknown as NodeJsonWebKey,
        }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(encodedSignature, "base64url"),
    )
  ) {
    throw new TypeError("Bearer token signature is invalid.");
  }
  const organizationId = payload.active_organization as string | undefined;
  const credentialId = typeof payload.credential_id === "string"
    ? payload.credential_id
    : undefined;
  // Older exchange tokens carry a separate credential ID, while the OAuth
  // provider uses the JWT ID as the credential ID.
  if (
    payload.credential_type === "api_credential"
    || (credentialId !== undefined && credentialId !== payload.jti)
  ) {
    if (credentialId === undefined || organizationId === undefined) {
      invalidApiCredential();
    }
    await requireActiveApiCredential(
      options.dataSource,
      credentialId,
      organizationId,
      payload.sub,
    );
    if (!await hasActiveOAuthMembership(options.dataSource, payload.sub, organizationId)) {
      invalidApiCredential();
    }
  }
  if (payload.credential_type === "oauth_grant") {
    if (organizationId === undefined || typeof payload.oauth_grant_id !== "string"
      || typeof payload.client_id !== "string") {
      throw new TypeError("Bearer resource grant claims are invalid.");
    }
    const binding = await createOAuthGrantBindings(
      options.dataSource,
      options.credentialProtectionKey,
    ).find(
      payload.oauth_grant_id,
      payload.sub,
      payload.client_id,
    );
    if (binding?.organizationId !== organizationId
      || !await hasActiveOAuthMembership(options.dataSource, payload.sub, organizationId)) {
      throw new TypeError("Bearer resource grant is unavailable.");
    }
  }
  if (options.permissionVersion !== undefined) {
    const current = await options.permissionVersion({
      ...(organizationId === undefined ? {} : { organizationId }),
      principalId: payload.sub,
    });
    if (current !== permissionVersion) {
      throw new TypeError("Bearer token permission version is stale.");
    }
  }
  return Object.freeze({
    ...(organizationId === undefined ? {} : { organizationId }),
    permissionVersion,
    principalId: payload.sub,
    scope: typeof payload.scope === "string" ? payload.scope : "",
    sessionOrCredentialId: credentialId
      ?? (typeof payload.jti === "string" ? payload.jti : undefined),
  });
}

type PrivateSigningJwk = JWK & Readonly<{
  crv: "P-256";
  d: string;
  kid: string;
  kty: "EC";
}>;

function selectSigningJwk(jwks: JWKS): PrivateSigningJwk {
  const key = jwks.keys.find((candidate) => (
    candidate.kty === "EC"
    && candidate.crv === "P-256"
    && "d" in candidate
    && typeof candidate.d === "string"
    && typeof candidate.kid === "string"
  ));
  if (key === undefined) {
    throw new TypeError("An active ES256 signing key is required.");
  }
  return key as PrivateSigningJwk;
}

function signAccessToken(
  jwk: PrivateSigningJwk,
  claims: Readonly<Record<string, unknown>>,
) {
  const header = base64UrlJson({
    alg: "ES256",
    kid: jwk.kid,
    typ: "at+jwt",
  });
  const payload = base64UrlJson(claims);
  const signature = sign(
    "sha256",
    Buffer.from(`${header}.${payload}`, "ascii"),
    {
      key: createPrivateKey({
        format: "jwk",
        key: jwk as unknown as NodeJsonWebKey,
      }),
      dsaEncoding: "ieee-p1363",
    },
  ).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

export function createExchangeCredentialService(options: Readonly<{
  audience: string;
  audit?: ExchangeCredentialAuditSink;
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
  issuer: string;
  permissionVersion(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<number>;
  repository: ExchangeCredentialRepository;
}>) {
  const protection = createCredentialProtectionContext(
    options.credentialProtectionKey,
  );
  const issuer = new URL(options.issuer).href.replace(/\/$/u, "");
  const audience = requiredText(options.audience, "Token audience", 2048);
  const audit = options.audit ?? { async append() {} };
  const signingKeys = createOAuthSigningKeyService({
    credentialProtectionKey: options.credentialProtectionKey,
    dataSource: options.dataSource,
  });

  return Object.freeze({
    async createApiCredential(input: Readonly<{
      expiresAt?: Date;
      label: string;
      organizationId: string;
      principalId: string;
      scopes: readonly string[];
      subjectKind: ApiCredentialSubjectKind;
    }>) {
      const principalId = requiredText(
        input.principalId,
        "Principal identifier",
        64,
      );
      const organizationId = requiredText(
        input.organizationId,
        "Organization identifier",
        64,
      );
      const label = requiredText(input.label, "Credential label", 128);
      if (
        input.subjectKind !== "USER"
        && input.subjectKind !== "SERVICE_PRINCIPAL"
      ) {
        throw new TypeError("API credential subject kind is invalid.");
      }
      const scopes = validateCredentialScopes(input.scopes);
      const issued = issueOpaqueApiCredential(protection);
      const now = await options.repository.now();
      const row: ApiCredentialRow = {
        credentialId: issued.credentialId,
        organizationId,
        principalId,
        subjectKind: input.subjectKind,
        label,
        secretHash: issued.secretHash,
        scopes: JSON.stringify(scopes),
        createdAt: now,
        expiresAt: optionalExpiry(input.expiresAt),
        lastUsedAt: null,
        revokedAt: null,
      };
      await options.repository.insertApiCredential(row);
      await audit.append({
        action: "auth.api-credential.created",
        credentialId: row.credentialId,
        organizationId,
        principalId,
        summary: { label, scopes, subjectKind: input.subjectKind },
      });
      return Object.freeze({
        credential: publicApiCredential(row),
        secret: issued.secret,
      });
    },

    async listApiCredentials(input: Readonly<{
      organizationId: string;
      principalId: string;
    }>) {
      const rows = await options.repository.listApiCredentials(input);
      return Object.freeze(rows.map(publicApiCredential));
    },

    async revokeApiCredential(input: Readonly<{
      credentialId: string;
      organizationId: string;
      principalId: string;
    }>) {
      const revoked = await options.repository.revokeApiCredential(input);
      if (revoked) {
        await audit.append({
          action: "auth.api-credential.revoked",
          credentialId: input.credentialId,
          organizationId: input.organizationId,
          principalId: input.principalId,
          summary: {},
        });
      }
      return revoked;
    },

    async exchangeApiCredential(input: Readonly<{
      apiCredential: string;
      organizationId: string;
    }>) {
      const parsed = parseOpaqueApiCredential(input.apiCredential);
      if (parsed === undefined) invalidApiCredential();
      const row = await options.repository.findApiCredential({
        credentialId: parsed.credentialId,
        organizationId: input.organizationId,
      });
      if (
        row === null
        || row.credentialId !== parsed.credentialId
        || row.organizationId !== input.organizationId
        || row.revokedAt !== null
        || !equalCredentialDigest(
          credentialDigest(
            protection,
            "api-credential",
            parsed.secret,
          ),
          row.secretHash,
        )
      ) {
        invalidApiCredential();
      }
      if (!await hasActiveOAuthMembership(options.dataSource, row.principalId, row.organizationId)) {
        invalidApiCredential();
      }
      if (row.expiresAt !== null
        && new Date(row.expiresAt).getTime() <= (await options.repository.now()).getTime()) {
        invalidApiCredential();
      }
      const permissionVersion = requirePermissionVersion(await options.permissionVersion({
        organizationId: row.organizationId,
        principalId: row.principalId,
      }));
      const usedAt = await options.repository.touchApiCredential({
        credentialId: row.credentialId,
        organizationId: row.organizationId,
      });
      if (
        usedAt === undefined
        || (
          row.expiresAt !== null
          && new Date(row.expiresAt).getTime() <= usedAt.getTime()
        )
      ) {
        invalidApiCredential();
      }
      const issuedAt = Math.floor(usedAt.getTime() / 1_000);
      const scopes = parseScopes(row.scopes);
      await signingKeys.ensureProviderSigningKey();
      const jwk = selectSigningJwk(await signingKeys.loadProviderJwks());
      const accessToken = signAccessToken(jwk, {
        active_organization: row.organizationId,
        aud: audience,
        credential_id: row.credentialId,
        credential_type: "api_credential",
        exp: issuedAt + accessTokenLifetimeSeconds,
        iat: issuedAt,
        iss: issuer,
        jti: randomUUID(),
        permission_version: permissionVersion,
        scope: scopes.join(" "),
        sub: row.principalId,
      });
      await audit.append({
        action: "auth.api-credential.exchanged",
        credentialId: row.credentialId,
        organizationId: row.organizationId,
        principalId: row.principalId,
        summary: { scopes },
      });
      return Object.freeze({
        accessToken,
        expiresIn: accessTokenLifetimeSeconds,
        scope: scopes.join(" "),
        tokenType: "Bearer" as const,
      });
    },

    async createApplicationPassword(input: Readonly<{
      expiresAt?: Date;
      label: string;
      organizationId: string;
      principalId: string;
    }>) {
      const principalId = requiredText(
        input.principalId,
        "Principal identifier",
        64,
      );
      const organizationId = requiredText(
        input.organizationId,
        "Organization identifier",
        64,
      );
      const label = requiredText(
        input.label,
        "Application-password label",
        128,
      );
      const issued = issueOpaqueApplicationPassword(protection);
      const now = await options.repository.now();
      const row: ApplicationPasswordRow = {
        applicationPasswordId: issued.applicationPasswordId,
        organizationId,
        principalId,
        label,
        secretHash: issued.secretHash,
        scopes: JSON.stringify(CALDAV_APPLICATION_PASSWORD_SCOPES),
        createdAt: now,
        expiresAt: optionalExpiry(input.expiresAt),
        lastUsedAt: null,
        revokedAt: null,
      };
      await options.repository.insertApplicationPassword(row);
      await audit.append({
        action: "auth.application-password.created",
        applicationPasswordId: row.applicationPasswordId,
        organizationId,
        principalId,
        summary: {
          label,
          scopes: CALDAV_APPLICATION_PASSWORD_SCOPES,
        },
      });
      return Object.freeze({
        credential: publicApplicationPassword(row),
        secret: issued.secret,
      });
    },

    async listApplicationPasswords(input: Readonly<{
      organizationId: string;
      principalId: string;
    }>) {
      const rows = await options.repository.listApplicationPasswords(input);
      return Object.freeze(rows.map(publicApplicationPassword));
    },

    async verifyCalDavBasic(input: Readonly<{
      applicationPassword: string;
      organizationId: string;
      principalId: string;
    }>) {
      const parsed = parseOpaqueApplicationPassword(
        input.applicationPassword,
      );
      if (parsed === undefined) return undefined;
      const row = await options.repository.findApplicationPassword({
        applicationPasswordId: parsed.applicationPasswordId,
        organizationId: input.organizationId,
        principalId: input.principalId,
      });
      if (
        row === null
        || row.applicationPasswordId !== parsed.applicationPasswordId
        || row.organizationId !== input.organizationId
        || row.principalId !== input.principalId
        || row.revokedAt !== null
        || !equalCredentialDigest(
          credentialDigest(
            protection,
            "caldav-application-password",
            parsed.secret,
          ),
          row.secretHash,
        )
      ) {
        return undefined;
      }
      if (!await hasActiveOAuthMembership(options.dataSource, row.principalId, row.organizationId)) {
        return undefined;
      }
      const usedAt = await options.repository.touchApplicationPassword({
        applicationPasswordId: row.applicationPasswordId,
        organizationId: row.organizationId,
        principalId: row.principalId,
      });
      if (
        usedAt === undefined
        || (
          row.expiresAt !== null
          && new Date(row.expiresAt).getTime() <= usedAt.getTime()
        )
      ) {
        return undefined;
      }
      return Object.freeze({
        applicationPasswordId: row.applicationPasswordId,
        organizationId: row.organizationId,
        principalId: row.principalId,
        scopes: parseScopes(row.scopes),
      });
    },

    async revokeApplicationPassword(input: Readonly<{
      applicationPasswordId: string;
      organizationId: string;
      principalId: string;
    }>) {
      const revoked = await options.repository.revokeApplicationPassword(
        input,
      );
      if (revoked) {
        await audit.append({
          action: "auth.application-password.revoked",
          applicationPasswordId: input.applicationPasswordId,
          organizationId: input.organizationId,
          principalId: input.principalId,
          summary: {},
        });
      }
      return revoked;
    },

    async authenticateGeneralCredential(_input: Readonly<{
      credential: string;
      organizationId: string;
    }>) {
      return undefined;
    },
  });
}

export type ExchangeCredentialService = ReturnType<
  typeof createExchangeCredentialService
>;
