import { requireIdentifier } from "@reserbase/core";

const defaultReferencePublicOrigin = "http://localhost:3000";

function requireReferencePublicOrigin(value: string) {
  try {
    const parsed = new URL(value);
    if (
      parsed.origin !== value
      || parsed.username !== ""
      || parsed.password !== ""
      || parsed.pathname !== "/"
      || parsed.search !== ""
      || parsed.hash !== ""
      || (
        parsed.protocol !== "https:"
        && !(
          parsed.protocol === "http:"
          && (
            parsed.hostname === "127.0.0.1"
            || parsed.hostname === "localhost"
          )
        )
      )
    ) {
      throw new TypeError();
    }
    return parsed.origin;
  } catch {
    throw new TypeError(
      "REFERENCE_PUBLIC_ORIGIN_INVALID: The reference public origin is invalid.",
    );
  }
}

export function resolveReferenceIdentityConfiguration(
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const publicOrigin = requireReferencePublicOrigin(
    environment.RESERBASE_PUBLIC_ORIGIN ?? defaultReferencePublicOrigin,
  );
  const issuer = `${publicOrigin}/api/reserbase/auth`;
  const explicitIssuer = environment.RESERBASE_AUTH_ISSUER;
  const configuredOrganizations = environment.RESERBASE_MFA_REQUIRED_ORGANIZATIONS?.trim();
  const mfaRequiredOrganizationIds = configuredOrganizations === undefined || configuredOrganizations === ""
    ? undefined
    : Object.freeze([...new Set(configuredOrganizations.split(",").map((value) => requireIdentifier(value.trim())))]);
  if (explicitIssuer !== undefined && explicitIssuer !== issuer) {
    throw new TypeError(
      "REFERENCE_AUTH_ISSUER_MISMATCH: The reference auth issuer must match the configured public origin.",
    );
  }
  return Object.freeze({
    interactionBasePath: "/api/reserbase/auth/interactions",
    issuer,
    ...(mfaRequiredOrganizationIds === undefined ? {} : { mfaRequiredOrganizationIds }),
    publicClientRedirectUri: `${publicOrigin}/auth/callback`,
    publicOrigin,
    resourceAudience: `${publicOrigin}/api/reserbase/v1`,
  });
}
