const keyBytes = 32;
const base64Url = /^[A-Za-z0-9_-]+$/u;

export function resolveReferenceCredentialProtectionKey(
  configuredValue: string | undefined,
  generate: () => Uint8Array = () => crypto.getRandomValues(
    new Uint8Array(keyBytes),
  ),
) {
  if (configuredValue === undefined) {
    const generated = generate();
    if (generated.byteLength !== keyBytes) {
      throw new TypeError("Generated credential protection key is invalid.");
    }
    return Uint8Array.from(generated);
  }
  if (!base64Url.test(configuredValue)) {
    throw new TypeError("Credential protection key must be base64url.");
  }
  const decoded = Buffer.from(configuredValue, "base64url");
  if (
    decoded.byteLength !== keyBytes
    || decoded.toString("base64url") !== configuredValue
  ) {
    throw new TypeError("Credential protection key must contain 32 bytes.");
  }
  return Uint8Array.from(decoded);
}
