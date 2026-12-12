import type { DavAuthenticationContext } from "./dav-router.js";

export interface DavHeaderAuthenticationVerifier {
  verifyApplicationPassword(input: Readonly<{
    applicationPassword: string;
    organizationId: string;
    principalId: string;
  }>): Promise<DavAuthenticationContext | undefined>;
  verifyBearer(
    bearerToken: string,
  ): Promise<DavAuthenticationContext | undefined>;
}

const pathIdentifier = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/u;
// Opaque OAuth token identifiers can start with either base64url separator.
const credentialIdentifier = /^[A-Za-z0-9_-][A-Za-z0-9._~-]{0,63}$/u;

function matchesIdentifier(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value);
}

function context(value: DavAuthenticationContext | undefined) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object"
    || value === null
    || !matchesIdentifier(value.credentialId, credentialIdentifier)
    || !matchesIdentifier(value.organizationId, pathIdentifier)
    || !matchesIdentifier(value.principalId, pathIdentifier)
    || !Array.isArray(value.scopes)
    || value.scopes.length === 0
    || value.scopes.some((scope) => (
      scope !== "calendar:read" && scope !== "calendar:write"
    ))
    || new Set(value.scopes).size !== value.scopes.length
  ) {
    throw new TypeError(
      "CalDAV credential verifier returned an invalid context.",
    );
  }
  return Object.freeze({
    credentialId: value.credentialId,
    organizationId: value.organizationId,
    principalId: value.principalId,
    scopes: Object.freeze([...value.scopes]),
  });
}

function decodeBasic(value: string) {
  if (
    value.length === 0
    || value.length > 4_096
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
      .test(value)
  ) {
    return undefined;
  }
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (character) => (
      character.charCodeAt(0)
    ));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function basicCredential(value: string) {
  const decoded = decodeBasic(value);
  if (decoded === undefined) return undefined;
  const separator = decoded.indexOf(":");
  if (separator < 0) return undefined;
  const username = decoded.slice(0, separator);
  const applicationPassword = decoded.slice(separator + 1);
  const usernameParts = username.split("/");
  if (
    usernameParts.length !== 2
    || usernameParts[0] === undefined
    || usernameParts[1] === undefined
    || !pathIdentifier.test(usernameParts[0])
    || !pathIdentifier.test(usernameParts[1])
    || applicationPassword.length === 0
    || applicationPassword.length > 512
    || /[\u0000-\u001f\u007f]/u.test(applicationPassword)
  ) {
    return undefined;
  }
  return Object.freeze({
    applicationPassword,
    organizationId: usernameParts[0],
    principalId: usernameParts[1],
  });
}

export function createDavHeaderAuthenticator(
  verifier: DavHeaderAuthenticationVerifier,
) {
  if (
    typeof verifier !== "object"
    || verifier === null
    || typeof verifier.verifyApplicationPassword !== "function"
    || typeof verifier.verifyBearer !== "function"
  ) {
    throw new TypeError("CalDAV credential verifier is invalid.");
  }
  return async function authenticate(request: Request) {
    const authorization = request.headers.get("authorization");
    if (authorization === null || authorization.length > 8_192) {
      return undefined;
    }
    if (authorization.startsWith("Bearer ")) {
      const bearerToken = authorization.slice("Bearer ".length);
      if (
        bearerToken.length === 0
        || bearerToken.length > 8_000
        || /\s/u.test(bearerToken)
      ) {
        return undefined;
      }
      return context(await verifier.verifyBearer(bearerToken));
    }
    if (!authorization.startsWith("Basic ")) return undefined;
    const credential = basicCredential(
      authorization.slice("Basic ".length),
    );
    if (credential === undefined) return undefined;
    const verified = context(
      await verifier.verifyApplicationPassword(credential),
    );
    if (
      verified === undefined
      || verified.organizationId !== credential.organizationId
      || verified.principalId !== credential.principalId
    ) {
      return undefined;
    }
    return verified;
  };
}
