import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const protectionVersion = "v1";
const minimumProtectionKeyBytes = 32;

export type CredentialProtectionContext = Readonly<{
  encryptionKey: Buffer;
  lookupKey: Buffer;
  protectionKeyId: string;
}>;

function deriveKey(masterKey: Buffer, purpose: string) {
  return createHmac("sha256", masterKey)
    .update(`reserbase:credential:${protectionVersion}:${purpose}`, "utf8")
    .digest();
}

export function createCredentialProtectionContext(
  suppliedKey: Uint8Array,
): CredentialProtectionContext {
  if (
    !(suppliedKey instanceof Uint8Array)
    || suppliedKey.byteLength < minimumProtectionKeyBytes
  ) {
    throw new TypeError(
      "Credential protection key must contain at least 32 bytes.",
    );
  }
  const masterKey = Buffer.from(suppliedKey);
  const context = Object.freeze({
    encryptionKey: deriveKey(masterKey, "encryption"),
    lookupKey: deriveKey(masterKey, "lookup"),
    protectionKeyId: deriveKey(masterKey, "key-identifier")
      .toString("base64url"),
  });
  masterKey.fill(0);
  return context;
}

function framed(parts: readonly string[]) {
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const value = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.byteLength);
    buffers.push(length, value);
  }
  return Buffer.concat(buffers);
}

export function credentialDigest(
  context: CredentialProtectionContext,
  purpose: string,
  value: string,
) {
  return createHmac("sha256", context.lookupKey)
    .update(framed([protectionVersion, purpose, value]))
    .digest("base64url");
}

export function equalCredentialDigest(left: string, right: string) {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.byteLength === rightBytes.byteLength
    && timingSafeEqual(leftBytes, rightBytes);
}

export function protectCredential(
  context: CredentialProtectionContext,
  purpose: string,
  recordId: string,
  plaintext: Uint8Array,
) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", context.encryptionKey, nonce);
  cipher.setAAD(framed([
    protectionVersion,
    purpose,
    recordId,
    context.protectionKeyId,
  ]));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
  ]);
  return [
    protectionVersion,
    nonce.toString("base64url"),
    ciphertext.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

function decodeBase64Url(value: string, expectedBytes?: number) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new TypeError("Protected credential envelope is invalid.");
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.toString("base64url") !== value
    || (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    throw new TypeError("Protected credential envelope is invalid.");
  }
  return decoded;
}

export function unprotectCredential(
  context: CredentialProtectionContext,
  purpose: string,
  recordId: string,
  storedProtectionKeyId: string,
  envelope: string,
) {
  if (storedProtectionKeyId !== context.protectionKeyId) {
    throw new TypeError(
      "Credential protection key does not match the persisted credential.",
    );
  }
  const [version, nonceValue, ciphertextValue, tagValue, extra] =
    envelope.split(".");
  if (
    version !== protectionVersion
    || nonceValue === undefined
    || ciphertextValue === undefined
    || tagValue === undefined
    || extra !== undefined
  ) {
    throw new TypeError("Protected credential envelope is invalid.");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      context.encryptionKey,
      decodeBase64Url(nonceValue, 12),
    );
    decipher.setAAD(framed([
      protectionVersion,
      purpose,
      recordId,
      context.protectionKeyId,
    ]));
    decipher.setAuthTag(decodeBase64Url(tagValue, 16));
    return Buffer.concat([
      decipher.update(decodeBase64Url(ciphertextValue)),
      decipher.final(),
    ]);
  } catch (error) {
    throw new TypeError("Protected credential envelope is invalid.", {
      cause: error,
    });
  }
}
