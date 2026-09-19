export type OAuthAccountClaims = Readonly<Record<string, unknown>> & {
  readonly sub: string;
};

export type OAuthAccountClaimsResolver = (
  principalId: string,
) => Promise<OAuthAccountClaims>;

export function createAccountFinder(
  resolveClaims: OAuthAccountClaimsResolver,
) {
  if (typeof resolveClaims !== "function") {
    throw new TypeError("OAuth account claims resolver is invalid.");
  }
  return async (_context: unknown, principalId: string) => {
    const claims = await resolveClaims(principalId);
    if (
      typeof claims !== "object"
      || claims === null
      || claims.sub !== principalId
    ) {
      throw new TypeError("OAuth account claims are invalid.");
    }
    const snapshot = Object.freeze({ ...claims, sub: principalId });
    return Object.freeze({
      accountId: principalId,
      async claims() {
        return snapshot;
      },
    });
  };
}
