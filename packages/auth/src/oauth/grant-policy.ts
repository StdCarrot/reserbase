export const SUPPORTED_OAUTH_GRANT_TYPES = Object.freeze([
  "authorization_code",
  "refresh_token",
  "client_credentials",
] as const);

export const UNSUPPORTED_OAUTH_GRANT_TYPES = Object.freeze([
  "implicit",
  "password",
] as const);

export function requirePkceForPublicClient(
  _context: unknown,
  client: Readonly<{ clientAuthMethod?: string }>,
) {
  return client.clientAuthMethod === "none";
}
